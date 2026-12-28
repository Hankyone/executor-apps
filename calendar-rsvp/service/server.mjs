// Calendar RSVP fixer.
//
// Apple Calendar sends meeting replies (accept/decline/maybe) as an email with
// the calendar reply attached as a file (multipart/mixed). Exchange, Outlook.com
// and Teams treat that as an ordinary attachment, so the organizer's meeting
// keeps showing "Not Responded". This service finds those replies in the iCloud
// Sent folder and resends the same reply, unchanged, as the calendar part of a
// multipart/alternative message, which Outlook does process.
//
// It also does what iCloud's server does for invitations from other iCloud users but
// never for outside organizers (see invites.mjs): invitations, updates and cancellations
// emailed to your addresses go straight into iCloud Calendar, and answers given on any
// device (Mac, iPhone) are emailed to the organizer as standard replies.
//
// HTTP API (compose network only, used by the "Calendar RSVP" Executor app):
//   GET  /healthz
//   GET  /status          recent results
//   POST /scan            {days?, dryRun?, allOrganizers?}

import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { ImapFlow } from "imapflow";
import nodemailer from "nodemailer";
import { makeCalDav } from "./caldav.mjs";
import { createInvites } from "./invites.mjs";

const env = (name, fallback) => {
  const value = process.env[name] ?? fallback;
  if (value === undefined) throw new Error(`Missing ${name}`);
  return value;
};

const IMAP_USER = env("ICLOUD_USER");
const IMAP_PASSWORD = env("ICLOUD_APP_PASSWORD");
const ALLOWED_FROM = env("ALLOWED_FROM").split(",").map((a) => a.trim().toLowerCase()).filter(Boolean);
const STATE_FILE = env("STATE_FILE", "/data/state.json");
const PORT = Number(env("PORT", "8000"));
const MARKER = "X-Calendar-Rsvp-Fixer";
// iCloud CalDAV calendar home, e.g. https://p195-caldav.icloud.com/<dsid>/calendars/
const CALDAV_URL = env("CALDAV_URL");
// Calendar that new invitations go to (a collection under CALDAV_URL).
const DEFAULT_CALENDAR = new URL(env("DEFAULT_CALENDAR", "home") + "/", CALDAV_URL).pathname;

// ---------- state ----------

async function loadState() {
  try {
    return JSON.parse(await fs.readFile(STATE_FILE, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

async function saveState(state) {
  const ids = Object.keys(state.messages);
  // Keep the file bounded: drop the oldest entries beyond 2,000.
  if (ids.length > 2000) {
    ids
      .sort((a, b) => (state.messages[a].at < state.messages[b].at ? -1 : 1))
      .slice(0, ids.length - 2000)
      .forEach((id) => delete state.messages[id]);
  }
  await fs.mkdir(path.dirname(STATE_FILE), { recursive: true });
  const tmp = STATE_FILE + ".tmp";
  await fs.writeFile(tmp, JSON.stringify(state, null, 2));
  await fs.rename(tmp, STATE_FILE);
}

// ---------- iCalendar helpers ----------

const unfold = (ics) => ics.replace(/\r?\n[ \t]/g, "");

function property(ics, name) {
  const line = unfold(ics)
    .split(/\r?\n/)
    .find((l) => l.toUpperCase().startsWith(name + ":") || l.toUpperCase().startsWith(name + ";"));
  if (!line) return null;
  // Params can contain quoted colons (e.g. CN="a:b"), so find the first colon outside quotes.
  let inQuotes = false;
  let split = -1;
  for (let i = 0; i < line.length; i++) {
    if (line[i] === '"') inQuotes = !inQuotes;
    else if (line[i] === ":" && !inQuotes) {
      split = i;
      break;
    }
  }
  return { params: line.slice(0, split), value: line.slice(split + 1) };
}

const mailto = (value) => (value || "").replace(/^mailto:/i, "").trim().toLowerCase();
const unescapeText = (value) =>
  (value || "").replace(/\\n/gi, " ").replace(/\\([,;\\])/g, "$1").trim();

function parseReply(ics) {
  const method = property(ics, "METHOD")?.value?.trim().toUpperCase();
  const organizer = mailto(property(ics, "ORGANIZER")?.value);
  const attendeeProp = property(ics, "ATTENDEE");
  const attendee = mailto(attendeeProp?.value);
  const partstat = (attendeeProp?.params.match(/PARTSTAT=([A-Z-]+)/i)?.[1] || "").toUpperCase();
  const summary = unescapeText(property(ics, "SUMMARY")?.value);
  // Exchange/Outlook UIDs are hex GlobalObjectIds with this class-ID prefix. Google invites
  // also carry X-MICROSOFT-CDO-OWNERAPPTID, so that property alone doesn't mean Microsoft.
  const uid = property(ics, "UID")?.value || "";
  const microsoft = /^040000008200E00074C5B7101A82E008/i.test(uid)
    || /^X-MICROSOFT-(?!CDO-OWNERAPPTID)/im.test(ics);
  return { method, organizer, attendee, partstat, summary, microsoft };
}

const VERB = { ACCEPTED: "Accepted", DECLINED: "Declined", TENTATIVE: "Tentative" };
const SENTENCE = { ACCEPTED: "accepted", DECLINED: "declined", TENTATIVE: "tentatively accepted" };

// ---------- MIME structure ----------

// Finds calendar parts sent the Apple way: a text/calendar (or application/ics)
// node that is not inside a multipart/alternative.
function appleCalendarParts(node, parentType = null, found = []) {
  if (!node) return found;
  const type = (node.type || "").toLowerCase();
  if (node.childNodes?.length) {
    for (const child of node.childNodes) appleCalendarParts(child, type, found);
    return found;
  }
  if ((type === "text/calendar" || type === "application/ics") && parentType !== "multipart/alternative") {
    found.push(node.part || "1");
  }
  return found;
}

// Any calendar part (invitations come as alternatives, attachments or both).
function calendarParts(node, found = []) {
  if (!node) return found;
  const type = (node.type || "").toLowerCase();
  if (node.childNodes?.length) for (const child of node.childNodes) calendarParts(child, found);
  else if (type === "text/calendar" || type === "application/ics") found.push(node.part || "1");
  return found;
}

async function readPart(client, uid, part) {
  const { content } = await client.download(String(uid), part, { uid: true, maxBytes: 512 * 1024 });
  if (!content) return null;
  const chunks = [];
  for await (const chunk of content) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

// ---------- logging ----------
// One JSON line per event on stdout (docker logs executor-calendar-rsvp). Quiet scans
// are not logged; an hourly heartbeat says the scheduler is still calling in.

const log = (event, fields = {}) =>
  console.log(JSON.stringify({ ts: new Date().toISOString(), event, ...fields }));

const hour = { scans: 0, failures: 0, since: Date.now() };
function heartbeat() {
  if (Date.now() - hour.since < 3600000) return;
  log("heartbeat", { scansLastHour: hour.scans, failuresLastHour: hour.failures });
  Object.assign(hour, { scans: 0, failures: 0, since: Date.now() });
}

function bumpStats(state, results) {
  const stats = (state.stats ??= { since: new Date().toISOString(), scans: 0 });
  stats.scans += 1;
  const plural = { error: "errors", sent: "sent", skipped: "skipped" };
  for (const r of results) {
    if (r.result === "baseline") continue;
    const key = plural[r.result] ?? r.result;
    stats[key] = (stats[key] ?? 0) + 1;
  }
}

// ---------- scan ----------

let running = null;

async function scan(input = {}) {
  if (running) return { ok: false, error: "A scan is already running." };
  hour.scans += 1;
  try {
    return await scanOnce(input);
  } catch (error) {
    hour.failures += 1;
    log("scan-failed", { error: error.message });
    const state = (await loadState()) ?? { messages: {} };
    state.lastError = { at: new Date().toISOString(), error: error.message };
    await saveState(state).catch(() => {});
    throw error;
  } finally {
    heartbeat();
  }
}

async function scanOnce({ days = 3, dryRun = false, allOrganizers = false } = {}) {
  running = (async () => {
    const state = (await loadState()) ?? { createdAt: new Date().toISOString(), messages: {} };
    const firstRun = Object.keys(state.messages).length === 0 && !state.seeded;
    const results = [];
    // Calendar changes since the last scan (answers given on any device).
    const changes = dryRun ? [] : await invites.syncCalendars(state);
    for (const href of state.dav?.retry ?? []) {
      const item = await dav.getEvent(href).catch(() => null);
      if (item) changes.push({ ...item, baseline: false });
    }
    if (state.dav) state.dav.retry = [];
    const client = new ImapFlow({
      host: "imap.mail.me.com",
      port: 993,
      secure: true,
      auth: { user: IMAP_USER, pass: IMAP_PASSWORD },
      logger: false,
    });
    await client.connect();
    try {
      const mailboxes = await client.list();
      const sent = mailboxes.find((m) => m.specialUse === "\\Sent")?.path ?? "Sent Messages";
      const lock = await client.getMailboxLock(sent, { readOnly: true });
      try {
        const since = new Date(Date.now() - days * 86400000);
        const uids = (await client.search({ since }, { uid: true })) || [];
        const candidates = [];
        if (uids.length) for await (const msg of client.fetch(
          uids.join(","),
          { uid: true, envelope: true, bodyStructure: true, internalDate: true, headers: [MARKER] },
          { uid: true },
        )) {
          const messageId = msg.envelope?.messageId;
          if (!messageId || state.messages[messageId]) continue;
          if (msg.headers && msg.headers.toString().toLowerCase().includes(MARKER.toLowerCase())) continue;
          const parts = appleCalendarParts(msg.bodyStructure);
          if (parts.length)
            candidates.push({ uid: msg.uid, messageId, envelope: msg.envelope, savedAt: msg.internalDate, part: parts[0] });
        }

        for (const c of candidates) {
          const entry = {
            at: new Date().toISOString(),
            subject: c.envelope.subject,
            // When Apple's reply landed in Sent (Apple's copy has no Date header).
            sentAt: c.savedAt ? new Date(c.savedAt).toISOString() : null,
          };
          const ics = await readPart(client, c.uid, c.part);
          const reply = ics ? parseReply(ics) : null;
          if (!reply || reply.method !== "REPLY") {
            Object.assign(entry, { result: "skipped", reason: "not a calendar reply" });
          } else {
            Object.assign(entry, {
              organizer: reply.organizer,
              attendee: reply.attendee,
              response: reply.partstat,
              meeting: reply.summary,
            });
            const from = ALLOWED_FROM.includes(reply.attendee)
              ? reply.attendee
              : (c.envelope.from?.[0]?.address || "").toLowerCase();
            if (firstRun) {
              Object.assign(entry, { result: "baseline", reason: "already in Sent before the fixer started" });
            } else if (!reply.organizer || !reply.attendee) {
              Object.assign(entry, { result: "skipped", reason: "reply has no organizer or attendee" });
            } else if (!reply.microsoft && !allOrganizers) {
              Object.assign(entry, { result: "skipped", reason: "organizer is not on Outlook/Exchange" });
            } else if (!ALLOWED_FROM.includes(from)) {
              Object.assign(entry, { result: "skipped", reason: `sender ${from} is not allowed` });
            } else if (dryRun) {
              Object.assign(entry, { result: "would-send" });
            } else {
              try {
                const info = await sendReply({ ics, reply, from, original: c.envelope });
                Object.assign(entry, { result: "sent", resentMessageId: info.messageId });
              } catch (error) {
                Object.assign(entry, { result: "error", reason: error.message });
              }
            }
          }
          // Seconds from Apple's reply landing in Sent to this decision (the organizer-side delay).
          if (entry.sentAt) entry.delaySeconds = Math.round((Date.parse(entry.at) - Date.parse(entry.sentAt)) / 1000);
          results.push({ messageId: c.messageId, ...entry });
          if (entry.result !== "baseline")
            log(dryRun ? "dry-run" : entry.result, {
              meeting: entry.meeting ?? entry.subject,
              organizer: entry.organizer,
              attendee: entry.attendee,
              response: entry.response,
              reason: entry.reason,
              delaySeconds: entry.delaySeconds,
            });
          // Errors and dry runs are retried on the next scan; everything else is final.
          if (!dryRun && entry.result !== "error") state.messages[c.messageId] = entry;
        }
      } finally {
        lock.release();
      }
      if (!dryRun) await processInbox(client, state, results);
    } finally {
      await client.logout().catch(() => {});
    }
    for (const item of changes) {
      const entry = { at: new Date().toISOString(), kind: "answer" };
      try {
        const outcome = await invites.handleChange(state, item);
        if (!outcome) continue;
        Object.assign(entry, outcome);
      } catch (error) {
        Object.assign(entry, { result: "error", reason: error.message, href: item.href });
        if (!state.dav.retry.includes(item.href)) state.dav.retry.push(item.href);
      }
      record(state, results, `answer:${item.href}:${entry.at}`, entry);
    }
    if (!dryRun) {
      state.seeded = true;
      state.lastScan = new Date().toISOString();
      bumpStats(state, results);
      await saveState(state);
    }
    return { ok: true, firstRun, sent: results.filter((r) => r.result === "sent").length, results };
  })();
  try {
    return await running;
  } finally {
    running = null;
  }
}

function record(state, results, id, entry) {
  results.push({ messageId: id, ...entry });
  log(entry.result, {
    kind: entry.kind,
    meeting: entry.meeting ?? entry.subject,
    organizer: entry.organizer,
    response: entry.response,
    reason: entry.reason,
    delaySeconds: entry.delaySeconds,
  });
  if (entry.result !== "error") state.messages[id] = entry;
}

// New mail in INBOX since the last scan: invitations, updates and cancellations go
// into iCloud Calendar. The first scan only records where INBOX ends.
async function processInbox(client, state, results) {
  const lock = await client.getMailboxLock("INBOX", { readOnly: true });
  try {
    const box = client.mailbox;
    const validity = String(box.uidValidity);
    const inbox = state.inbox;
    if (!inbox || inbox.uidValidity !== validity) {
      state.inbox = { uidValidity: validity, lastUid: box.uidNext - 1 };
      log("inbox-baseline", { lastUid: state.inbox.lastUid });
      return;
    }
    if (box.uidNext - 1 <= inbox.lastUid) return;
    const msgs = [];
    for await (const msg of client.fetch(
      `${inbox.lastUid + 1}:*`,
      { uid: true, envelope: true, bodyStructure: true, internalDate: true },
      { uid: true },
    ))
      if (msg.uid > inbox.lastUid) msgs.push(msg);
    msgs.sort((a, b) => a.uid - b.uid);
    for (const msg of msgs) {
      const parts = calendarParts(msg.bodyStructure);
      if (parts.length) {
        const entry = {
          at: new Date().toISOString(),
          kind: "invite",
          subject: msg.envelope?.subject,
          receivedAt: msg.internalDate ? new Date(msg.internalDate).toISOString() : null,
        };
        try {
          const ics = await readPart(client, msg.uid, parts[0]);
          Object.assign(entry, await invites.ingestInvite(state, ics || ""));
        } catch (error) {
          const failures = inbox.failures?.uid === msg.uid ? inbox.failures.count + 1 : 1;
          inbox.failures = { uid: msg.uid, count: failures };
          Object.assign(entry, { result: "error", reason: error.message });
          if (failures < 5) {
            record(state, results, `invite:${msg.uid}`, entry);
            break; // retry this message on the next scan
          }
        }
        if (entry.receivedAt)
          entry.delaySeconds = Math.round((Date.parse(entry.at) - Date.parse(entry.receivedAt)) / 1000);
        record(state, results, `invite:${msg.envelope?.messageId || msg.uid}`, entry);
      }
      inbox.lastUid = msg.uid;
    }
  } finally {
    lock.release();
  }
}

const transport = nodemailer.createTransport({
  host: "smtp.mail.me.com",
  port: 587,
  secure: false,
  requireTLS: true,
  auth: { user: IMAP_USER, pass: IMAP_PASSWORD },
});

async function sendReply({ ics, reply, from, original }) {
  const verb = VERB[reply.partstat] || "Response";
  const sentence = SENTENCE[reply.partstat] || "responded to";
  return transport.sendMail({
    from,
    to: reply.organizer,
    subject: `${verb}: ${reply.summary || original.subject || "Meeting"}`,
    inReplyTo: original.inReplyTo || undefined,
    headers: { [MARKER]: "1" },
    text: `${from} has ${sentence} this invitation.`,
    // An alternative, not an attachment: Exchange only processes a text/calendar
    // part with method=REPLY that sits in multipart/alternative.
    alternatives: [{ contentType: "text/calendar; charset=utf-8; method=REPLY", content: ics }],
  });
}

const dav = makeCalDav({ base: CALDAV_URL, user: IMAP_USER, pass: IMAP_PASSWORD });
const invites = createInvites({
  dav,
  myAddresses: ALLOWED_FROM,
  defaultCalendar: DEFAULT_CALENDAR,
  log,
  sendCalendarMail: ({ from, to, subject, text, ics }) =>
    transport.sendMail({
      from,
      to,
      subject,
      headers: { [MARKER]: "1" },
      text,
      alternatives: [{ contentType: "text/calendar; charset=utf-8; method=REPLY", content: ics }],
    }),
});

// ---------- HTTP ----------

const json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

http
  .createServer(async (req, res) => {
    try {
      if (req.method === "GET" && req.url === "/healthz") return json(res, 200, { ok: true });
      if (req.method === "GET" && req.url.startsWith("/status")) {
        const state = (await loadState()) ?? { messages: {} };
        const recent = Object.entries(state.messages)
          .map(([messageId, e]) => ({ messageId, ...e }))
          .filter((e) => e.result !== "baseline")
          .sort((a, b) => (a.at < b.at ? 1 : -1))
          .slice(0, 25);
        const delays = recent.filter((e) => e.result === "sent" && e.delaySeconds != null).map((e) => e.delaySeconds);
        return json(res, 200, {
          lastScan: state.lastScan ?? null,
          lastError: state.lastError ?? null,
          totals: state.stats ?? null,
          recentSentDelaySeconds: delays.length
            ? { count: delays.length, median: delays.sort((a, b) => a - b)[Math.floor(delays.length / 2)], max: Math.max(...delays) }
            : null,
          recent,
        });
      }
      if (req.method === "POST" && req.url === "/scan") {
        let body = "";
        for await (const chunk of req) body += chunk;
        const input = body ? JSON.parse(body) : {};
        return json(res, 200, await scan(input));
      }
      json(res, 404, { error: "not found" });
    } catch (error) {
      console.error(error);
      json(res, 500, { ok: false, error: error.message });
    }
  })
  .listen(PORT, () => console.log(`calendar-rsvp listening on ${PORT}`));
