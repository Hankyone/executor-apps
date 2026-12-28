// Server-side invitation handling for iCloud, which has none for outside organizers.
//
// 1. syncCalendars: follow every iCloud event calendar with CalDAV sync-collection and
//    keep a UID -> event index.
// 2. ingestInvite: an invitation, update or cancellation emailed to one of my addresses is
//    written straight into iCloud (new invites go to the default calendar as "needs
//    response"), so the Mac and iPhone both show it with Accept / Maybe / Decline.
// 3. handleChange: when I answer on any device, iCloud marks the event
//    X-APPLE-NEEDS-REPLY:TRUE but never emails the organizer. We send the standard
//    iMIP reply (text/calendar; method=REPLY in multipart/alternative), which Google,
//    Microsoft 365, Outlook.com and Exchange all record, then clear the mark.

import {
  address, blocks, calendar, compKey, ended, get, isAttendee, lines, myLine, nameOf,
  partstat, seq, serialize, setParam, standardizeTimezones, stripScheduling, topLines, valueOf,
} from "./caldav.mjs";

const ANSWERED = ["ACCEPTED", "DECLINED", "TENTATIVE"];
const VERB = { ACCEPTED: "Accepted", DECLINED: "Declined", TENTATIVE: "Tentative" };
const SENTENCE = { ACCEPTED: "accepted", DECLINED: "declined", TENTATIVE: "tentatively accepted" };

// My answer per occurrence, plus the sequence it applies to.
const answerKeyOf = (events, addresses) =>
  events.map((e) => `${compKey(e)}=${partstat(myLine(e, addresses) || "")}@${seq(e)}`).join("|");

const uidOf = (events) => valueOf(get(events[0], "UID"));
const summaryOf = (events) => (valueOf(get(events[0], "SUMMARY")) || "Meeting").replace(/\\([,;\\])/g, "$1").replace(/\\n/gi, " ");

export function createInvites({ dav, myAddresses, defaultCalendar, sendCalendarMail, log }) {
  const mine = (l) => isAttendee(l, myAddresses);
  const answerKey = (events) => answerKeyOf(events, myAddresses);
  const external = (events) => {
    const organizer = address(get(events[0], "ORGANIZER"));
    return organizer && !myAddresses.includes(organizer) ? organizer : null;
  };

  // Organizer/attendee lines without scheduling params; my line always has a PARTSTAT.
  const clean = (comp) =>
    comp.map((l) => {
      const n = nameOf(l);
      if (n === "ORGANIZER") return stripScheduling(l);
      if (n !== "ATTENDEE") return l;
      let out = stripScheduling(l);
      if (mine(out) && !/;PARTSTAT=/i.test(out.slice(0, out.indexOf(":")))) out = setParam(out, "PARTSTAT", "NEEDS-ACTION");
      return out;
    });

  // ---------- 1. sync ----------

  async function syncCalendars(state) {
    const dstate = (state.dav ??= { tokens: {}, index: {}, replied: {} });
    dstate.seen ??= {};
    const changes = [];
    for (const cal of await dav.calendars()) {
      const { token, changed, deleted, reset } = await dav.sync(cal, dstate.tokens[cal]);
      dstate.tokens[cal] = token;
      for (const href of deleted)
        for (const [uid, h] of Object.entries(dstate.index)) if (h === href) delete dstate.index[uid];
      for (const item of changed) {
        if (!item.ics) continue;
        const events = blocks(item.ics, "VEVENT");
        if (!events.length || !get(events[0], "ORGANIZER")) continue;
        const uid = uidOf(events);
        if (uid) dstate.index[uid] = item.href;
        changes.push({ ...item, baseline: reset });
      }
    }
    return changes;
  }

  // ---------- 2. invitations from email ----------

  async function ingestInvite(state, ics, { dryRun = false } = {}) {
    // Outlook's own zone names ("Alberta Standard Time") -> IANA, or Apple and Notion show wrong times.
    ics = standardizeTimezones(ics).ics;
    const method = (valueOf(lines(ics).find((l) => nameOf(l) === "METHOD")) || "").toUpperCase();
    const events = blocks(ics, "VEVENT");
    const timezones = blocks(ics, "VTIMEZONE");
    if (!["REQUEST", "CANCEL"].includes(method) || !events.length) return { result: "skipped", reason: `not an invitation (${method || "no method"})` };
    const uid = uidOf(events);
    const organizer = external(events);
    const base = { meeting: summaryOf(events), organizer, method };
    if (!uid) return { ...base, result: "skipped", reason: "no UID" };
    if (!organizer) return { ...base, result: "skipped", reason: "my own meeting" };
    if (!events.some((e) => myLine(e, myAddresses))) return { ...base, result: "skipped", reason: "not addressed to my iCloud addresses" };

    const index = state.dav.index;
    let current = index[uid] ? await dav.getEvent(index[uid]) : null;
    if (index[uid] && !current) delete index[uid];
    if (!current) {
      // Not indexed yet (or filed under its UID by another client): try the usual file name.
      const guess = `${defaultCalendar}${encodeURIComponent(uid)}.ics`;
      current = await dav.getEvent(guess);
    }

    if (method === "CANCEL") {
      if (!current) return { ...base, result: "skipped", reason: "not on my calendar" };
      const whole = events.some((e) => !compKey(e));
      if (dryRun) return { ...base, result: whole ? "would-delete" : "would-cancel-occurrence" };
      if (whole) {
        await dav.deleteEvent(current.href, current.etag);
        delete index[uid];
        return { ...base, result: "cancelled", href: current.href };
      }
      const curEvents = blocks(current.ics, "VEVENT");
      const drop = new Set(events.map(compKey));
      const kept = curEvents.filter((e) => !drop.has(compKey(e)));
      const master = kept.find((e) => !compKey(e));
      if (master)
        for (const e of events) {
          const rid = get(e, "RECURRENCE-ID");
          master.splice(1, 0, setParam(rid, "RANGE", null).replace(/^RECURRENCE-ID/i, "EXDATE"));
        }
      await dav.putEvent(current.href, calendar({ timezones: blocks(current.ics, "VTIMEZONE"), events: kept }), current.etag);
      return { ...base, result: "cancelled-occurrence", href: current.href };
    }

    // REQUEST
    if (!current) {
      if (ended(events)) return { ...base, result: "skipped", reason: "meeting is already over" };
      const href = `${defaultCalendar}${encodeURIComponent(uid)}.ics`;
      if (dryRun) return { ...base, result: "would-add", href };
      const written = events.map(clean);
      await dav.putEvent(href, calendar({ timezones, events: written }), null);
      index[uid] = href;
      state.dav.seen[href] = answerKey(written);
      return { ...base, result: "added", href };
    }

    const curEvents = blocks(current.ics, "VEVENT");
    const byKey = new Map(curEvents.map((e) => [compKey(e), e]));
    let changed = false;
    for (const incoming of events) {
      const key = compKey(incoming);
      const old = byKey.get(key);
      if (old && seq(incoming) < seq(old)) continue; // stale update
      let next = clean(incoming);
      if (old) {
        // Same sequence = minor change (notes, location): keep my answer.
        // Higher sequence = the organizer asked everyone to answer again.
        const oldMine = myLine(old, myAddresses);
        if (seq(incoming) === seq(old) && oldMine)
          next = next.map((l) => (mine(l) ? setParam(l, "PARTSTAT", partstat(oldMine)) : l));
        // Keep my own alerts.
        const alarms = blocks(serialize(old), "VALARM");
        if (alarms.length) next = [next[0], ...topLines(next), ...alarms.flat(), next.at(-1)];
      }
      if (!old || next.join("\n") !== old.join("\n")) {
        byKey.set(key, next);
        changed = true;
      }
    }
    if (!changed) return { ...base, result: "skipped", reason: "already up to date" };
    if (dryRun) return { ...base, result: "would-update", href: current.href };
    const tz = new Map(blocks(current.ics, "VTIMEZONE").map((t) => [valueOf(get(t, "TZID")), t]));
    for (const t of timezones) tz.set(valueOf(get(t, "TZID")), t);
    await dav.putEvent(current.href, calendar({ timezones: [...tz.values()], events: [...byKey.values()] }), current.etag);
    state.dav.seen[current.href] = answerKey([...byKey.values()]);
    return { ...base, result: "updated", href: current.href };
  }

  // ---------- 3. replies ----------

  function buildReply(events, timezones) {
    const out = [];
    for (const e of events) {
      const me = myLine(e, myAddresses);
      if (!me) continue;
      const keep = ["UID", "RECURRENCE-ID", "SEQUENCE", "DTSTART", "DTEND", "DURATION", "SUMMARY", "ORGANIZER"];
      const props = topLines(e).filter((l) => keep.includes(nameOf(l))).map((l) => (nameOf(l) === "ORGANIZER" ? stripScheduling(l) : l));
      const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
      out.push(["BEGIN:VEVENT", ...props, `DTSTAMP:${stamp}`, setParam(stripScheduling(me), "RSVP", null), "END:VEVENT"]);
    }
    return calendar({ method: "REPLY", timezones, events: out });
  }

  async function handleChange(state, item) {
    const events = blocks(item.ics, "VEVENT");
    const organizer = external(events);
    if (!organizer) return null;
    const mineLines = events.map((e) => myLine(e, myAddresses)).filter(Boolean);
    if (!mineLines.length) return null;
    const flagged = events.some((e) => /^TRUE$/i.test(valueOf(get(e, "X-APPLE-NEEDS-REPLY")) || ""));
    const agent = (/SCHEDULE-AGENT=([A-Z]+)/i.exec(mineLines[0])?.[1] || "").toUpperCase();
    const answered = mineLines.some((l) => ANSWERED.includes(partstat(l)));
    const key = answerKey(events);
    const seen = state.dav.seen[item.href];
    state.dav.seen[item.href] = key;
    if (ended(events)) return null;

    // Who should email the organizer? iCloud never does for outside organizers.
    //  - SCHEDULE-AGENT=CLIENT: Mac imported it from Mail and emails its own replies
    //    (the Sent-folder fixer reformats those). Switch it to iCloud handling so
    //    later answers come through here.
    //  - otherwise us, whenever my answer changed: the iPhone marks it
    //    X-APPLE-NEEDS-REPLY, the Mac just changes PARTSTAT, and after the Mac applies
    //    an update itself it sets SCHEDULE-AGENT=NONE and never replies.
    const changed = flagged || (!item.baseline && key !== seen);
    const send = answered && agent !== "CLIENT" && changed && state.dav.replied[item.href] !== key;
    const normalize = send || flagged || (!item.baseline && agent);
    if (!send && !normalize) return null;

    const entry = { meeting: summaryOf(events), organizer, href: item.href };
    if (send) {
      const me = mineLines.find((l) => ANSWERED.includes(partstat(l)));
      const from = address(me) && myAddresses.includes(address(me)) ? address(me) : myAddresses[0];
      const response = partstat(me);
      const info = await sendCalendarMail({
        from,
        to: organizer,
        subject: `${VERB[response]}: ${entry.meeting}`,
        text: `${from} has ${SENTENCE[response]} this invitation.`,
        ics: buildReply(events, blocks(item.ics, "VTIMEZONE")),
      });
      state.dav.replied[item.href] = key;
      Object.assign(entry, { result: "replied", attendee: from, response, messageId: info.messageId, why: flagged ? "answered on a device" : "Mac skipped the reply" });
    }
    if (normalize) {
      const rewritten = serialize(
        lines(item.ics)
          .filter((l) => nameOf(l) !== "X-APPLE-NEEDS-REPLY")
          .map((l) => (["ORGANIZER", "ATTENDEE"].includes(nameOf(l)) ? stripScheduling(l) : l)),
      );
      try {
        await dav.putEvent(item.href, rewritten, item.etag);
      } catch (error) {
        // Changed again in the meantime; the next sync brings it back.
        log("normalize-failed", { meeting: entry.meeting, error: error.message });
      }
      if (!send) entry.result = "normalized";
    }
    return entry;
  }

  return { syncCalendars, ingestInvite, handleChange };
}
