// Minimal iCalendar helpers and an iCloud CalDAV client (fetch + sync-collection).

import { XMLParser } from "fast-xml-parser";

// ---------- iCalendar ----------

export const unfold = (s) => s.replace(/\r?\n[ \t]/g, "");
export const lines = (s) => unfold(s).split(/\r?\n/).filter(Boolean);

// Top-level components of one type, each as an array of unfolded lines (BEGIN..END).
export function blocks(ics, name) {
  const out = [];
  let cur = null;
  for (const l of lines(ics)) {
    if (cur === null && l.toUpperCase() === `BEGIN:${name}`) cur = [l];
    else if (cur) {
      cur.push(l);
      if (l.toUpperCase() === `END:${name}`) {
        out.push(cur);
        cur = null;
      }
    }
  }
  return out;
}

function colonIndex(l) {
  let quoted = false;
  for (let i = 0; i < l.length; i++) {
    if (l[i] === '"') quoted = !quoted;
    else if (l[i] === ":" && !quoted) return i;
  }
  return -1;
}

export const nameOf = (l) => l.slice(0, l.search(/[;:]|$/)).toUpperCase();
export const valueOf = (l) => (l ? l.slice(colonIndex(l) + 1) : undefined);

export function paramOf(l, name) {
  if (!l) return undefined;
  const m = l.slice(0, colonIndex(l)).match(new RegExp(`;${name}=("[^"]*"|[^;:]*)`, "i"));
  return m ? m[1].replace(/^"|"$/g, "") : undefined;
}

export function setParam(l, name, value) {
  const i = colonIndex(l);
  let head = l.slice(0, i);
  const re = new RegExp(`;${name}=("[^"]*"|[^;:]*)`, "i");
  if (re.test(head)) head = head.replace(re, value == null ? "" : `;${name}=${value}`);
  else if (value != null) head += `;${name}=${value}`;
  return head + l.slice(i);
}

// Lines of a component, excluding nested components (VALARM).
export function topLines(comp) {
  const out = [];
  let depth = 0;
  for (const l of comp.slice(1, -1)) {
    if (/^BEGIN:/i.test(l)) depth++;
    if (depth === 0) out.push(l);
    if (/^END:/i.test(l)) depth--;
  }
  return out;
}

export const get = (comp, name) => topLines(comp).find((l) => nameOf(l) === name);
export const address = (l) => (valueOf(l) || "").replace(/^mailto:/i, "").trim().toLowerCase();
export const compKey = (comp) => valueOf(get(comp, "RECURRENCE-ID")) || "";
export const seq = (comp) => Number(valueOf(get(comp, "SEQUENCE")) || 0);
export const partstat = (l) => (paramOf(l, "PARTSTAT") || "NEEDS-ACTION").toUpperCase();

export function isAttendee(l, addresses) {
  if (nameOf(l) !== "ATTENDEE") return false;
  const email = (paramOf(l, "EMAIL") || "").toLowerCase();
  return addresses.includes(address(l)) || addresses.includes(email);
}

export const myLine = (comp, addresses) => topLines(comp).find((l) => isAttendee(l, addresses));

// Remove the parameters that tell CalDAV servers and clients who handles scheduling,
// so iCloud treats the event like any invitation it received itself.
export const stripScheduling = (l) =>
  ["SCHEDULE-AGENT", "SCHEDULE-STATUS", "SCHEDULE-FORCE-SEND"].reduce((acc, p) => setParam(acc, p, null), l);

// Approximate UTC time of a DATE or DATE-TIME property (TZID ignored; used with a day of slack).
function timeOf(l) {
  const m = (valueOf(l) || "").match(/^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2}))?/);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0)) : NaN;
}

// True when a non-recurring event finished more than a day ago.
export function ended(events) {
  if (events.some((e) => get(e, "RRULE") || get(e, "RDATE"))) return false;
  const ends = events.map((e) => timeOf(get(e, "DTEND") || get(e, "DTSTART"))).filter((t) => !Number.isNaN(t));
  return ends.length > 0 && Math.max(...ends) < Date.now() - 86400000;
}

function fold(l) {
  const chars = Array.from(l);
  if (chars.length <= 74) return l;
  const parts = [];
  for (let i = 0; i < chars.length; i += 73) parts.push(chars.slice(i, i + 73).join(""));
  return parts.join("\r\n ");
}

export function calendar({ method, timezones = [], events }) {
  const all = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//executor-apps//Calendar RSVP//EN",
    "CALSCALE:GREGORIAN",
    ...(method ? [`METHOD:${method}`] : []),
    ...timezones.flat(),
    ...events.flat(),
    "END:VCALENDAR",
  ];
  return all.map(fold).join("\r\n") + "\r\n";
}

export const serialize = (allLines) => allLines.map(fold).join("\r\n") + "\r\n";

// ---------- time zones ----------
//
// Outlook names time zones its own way ("Alberta Standard Time", "Eastern Standard
// Time") and defines them in a VTIMEZONE. iCloud stores that as is, and Apple Calendar
// and Notion don't read it (Apple shows the time as local, Notion as UTC). So we swap each
// non-standard TZID for a standard (IANA) zone whose offsets match the VTIMEZONE rules.

const offsetMinutes = (s) => {
  const m = (s || "").match(/^([+-])(\d{2})(\d{2})/);
  return m ? (m[1] === "-" ? -1 : 1) * (+m[2] * 60 + +m[3]) : NaN;
};
const isIana = (name) => {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return /\//.test(name) || name === "UTC";
  } catch {
    return false;
  }
};

const DAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];
// UTC instant of a yearly rule (BYMONTH + BYDAY like 2SU or -1SU) in `year`.
function transition(year, rule, time, fromOffset) {
  const month = +(rule.match(/BYMONTH=(\d+)/)?.[1] || 0);
  const byday = rule.match(/BYDAY=([+-]?\d)?([A-Z]{2})/);
  if (!month || !byday) return NaN;
  const n = +(byday[1] || 1);
  const dow = DAYS.indexOf(byday[2]);
  let day;
  if (n > 0) {
    const first = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
    day = 1 + ((dow - first + 7) % 7) + (n - 1) * 7;
    const last = new Date(Date.UTC(year, month, 0)).getUTCDate();
    if (day > last) day -= 7; // "5th" means last
  } else {
    const lastDate = new Date(Date.UTC(year, month, 0));
    day = lastDate.getUTCDate() - ((lastDate.getUTCDay() - dow + 7) % 7) + (n + 1) * 7;
  }
  const [h, mi, s] = [time.slice(0, 2), time.slice(2, 4), time.slice(4, 6)].map(Number);
  return Date.UTC(year, month - 1, day, h, mi, s || 0) - fromOffset * 60000;
}

// Offset (minutes) a VTIMEZONE gives at a UTC instant, or NaN if its rules aren't yearly.
function vtzOffsetAt(vtz, t) {
  const parts = ["STANDARD", "DAYLIGHT"].flatMap((name) => blocks(serialize(vtz), name));
  if (!parts.length) return NaN;
  const changes = [];
  for (const p of parts) {
    const to = offsetMinutes(valueOf(get(p, "TZOFFSETTO")));
    const from = offsetMinutes(valueOf(get(p, "TZOFFSETFROM")));
    const rrule = valueOf(get(p, "RRULE"));
    const time = (valueOf(get(p, "DTSTART")) || "").split("T")[1] || "000000";
    if (!rrule) {
      if (parts.length === 1) return to; // fixed offset
      continue;
    }
    const year = new Date(t).getUTCFullYear();
    for (const y of [year - 1, year]) changes.push({ at: transition(y, rrule, time, from), to });
  }
  const past = changes.filter((c) => c.at <= t).sort((a, b) => b.at - a.at);
  return past.length ? past[0].to : NaN;
}

const offsetFormatters = new Map();
function zoneOffsetAt(zone, t) {
  let f = offsetFormatters.get(zone);
  if (!f) offsetFormatters.set(zone, (f = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" })));
  const name = f.formatToParts(t).find((p) => p.type === "timeZoneName").value; // "GMT-07:00"
  const m = name.match(/GMT([+-])(\d{2}):(\d{2})/);
  return m ? (m[1] === "-" ? -1 : 1) * (+m[2] * 60 + +m[3]) : 0;
}

const PREFERRED = [
  "America/Toronto", "America/Winnipeg", "America/Edmonton", "America/Vancouver", "America/Halifax",
  "America/St_Johns", "America/Regina", "America/Phoenix", "America/New_York", "America/Chicago",
  "America/Denver", "America/Los_Angeles", "Europe/London", "Europe/Paris", "Europe/Berlin",
  "Asia/Dubai", "Asia/Kolkata", "Asia/Singapore", "Asia/Tokyo", "Australia/Sydney", "Pacific/Auckland", "UTC",
];
const zoneCache = new Map();

// IANA zone matching a VTIMEZONE's rules this year and next, or null.
export function ianaFor(vtz) {
  const key = vtz.join("\n");
  if (zoneCache.has(key)) return zoneCache.get(key);
  const now = new Date();
  const samples = [];
  // This year only: Outlook writes just the current year's rules (e.g. Alberta's 2026
  // switch to permanent UTC-6 appears as "DST from March, no end"), so later years can differ.
  for (let m = 0; m < 12; m++) for (const d of [1, 8, 15, 22]) samples.push(Date.UTC(now.getUTCFullYear(), m, d, 12));
  const expected = samples.map((t) => vtzOffsetAt(vtz, t));
  let found = null;
  if (!expected.some(Number.isNaN)) {
    const all = [...PREFERRED, ...Intl.supportedValuesOf("timeZone").filter((z) => !PREFERRED.includes(z))];
    found = all.find((z) => samples.every((t, i) => zoneOffsetAt(z, t) === expected[i])) ?? null;
  }
  zoneCache.set(key, found);
  return found;
}

// Rewrite non-IANA TZIDs (in the VTIMEZONEs and every TZID= parameter) to matching IANA zones.
export function standardizeTimezones(ics) {
  const renames = new Map();
  for (const vtz of blocks(ics, "VTIMEZONE")) {
    const tzid = valueOf(get(vtz, "TZID"));
    if (!tzid || isIana(tzid)) continue;
    const zone = ianaFor(vtz);
    if (zone) renames.set(tzid, zone);
  }
  if (!renames.size) return { ics, renames };
  const out = lines(ics).map((l) => {
    if (nameOf(l) === "TZID" && renames.has(valueOf(l))) return `TZID:${renames.get(valueOf(l))}`;
    const tz = paramOf(l, "TZID");
    return tz && renames.has(tz) ? setParam(l, "TZID", renames.get(tz)) : l;
  });
  return { ics: serialize(out), renames };
}

// ---------- CalDAV ----------

const parser = new XMLParser({
  removeNSPrefix: true,
  ignoreAttributes: false,
  parseTagValue: false,
  trimValues: true,
  isArray: (name) => ["response", "propstat"].includes(name),
});

const text = (v) => (v == null ? undefined : typeof v === "object" ? v["#text"] : String(v));

export function makeCalDav({ base, user, pass }) {
  const origin = new URL(base).origin;
  const basePath = new URL(base).pathname;
  const authorization = "Basic " + Buffer.from(`${user}:${pass}`).toString("base64");
  const url = (href) => (href.startsWith("http") ? href : origin + href);

  async function request(method, href, { body, headers = {} } = {}) {
    return fetch(url(href), {
      method,
      body,
      headers: { authorization, ...headers },
      signal: AbortSignal.timeout(30000),
    });
  }

  async function multistatus(method, href, body, depth = "1") {
    const res = await request(method, href, {
      body,
      headers: { depth, "content-type": "application/xml; charset=utf-8" },
    });
    const xml = await res.text();
    if (res.status !== 207) {
      const error = new Error(`${method} ${href}: HTTP ${res.status}`);
      error.status = res.status;
      error.body = xml.slice(0, 500);
      throw error;
    }
    const doc = parser.parse(xml).multistatus ?? {};
    const responses = (doc.response ?? []).map((r) => {
      const ok = (r.propstat ?? []).find((p) => /\s200\s/.test(text(p.status) || ""));
      return { href: text(r.href), status: text(r.status), prop: ok?.prop ?? null };
    });
    return { responses, syncToken: text(doc["sync-token"]) };
  }

  // Calendars that hold events (skips reminders, inbox, outbox, notifications).
  async function calendars() {
    const { responses } = await multistatus(
      "PROPFIND",
      basePath,
      `<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:resourcetype/><c:supported-calendar-component-set/></d:prop></d:propfind>`,
    );
    return responses
      .filter((r) => r.prop && r.prop.resourcetype && "calendar" in Object(r.prop.resourcetype))
      .filter((r) => JSON.stringify(r.prop["supported-calendar-component-set"] ?? "").includes("VEVENT"))
      .map((r) => r.href);
  }

  async function multiget(cal, hrefs) {
    const out = [];
    for (let i = 0; i < hrefs.length; i += 50) {
      const chunk = hrefs.slice(i, i + 50);
      const { responses } = await multistatus(
        "REPORT",
        cal,
        `<c:calendar-multiget xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop>${chunk
          .map((h) => `<d:href>${h}</d:href>`)
          .join("")}</c:calendar-multiget>`,
      );
      for (const r of responses)
        if (r.prop) out.push({ href: r.href, etag: text(r.prop.getetag), ics: text(r.prop["calendar-data"]) });
    }
    return out;
  }

  // Changes since `token` (all events when token is empty). Returns {token, changed, deleted, reset}.
  async function sync(cal, token) {
    const body = (t) =>
      `<d:sync-collection xmlns:d="DAV:"><d:sync-token>${t || ""}</d:sync-token><d:sync-level>1</d:sync-level><d:prop><d:getetag/></d:prop></d:sync-collection>`;
    let result;
    let reset = false;
    try {
      result = await multistatus("REPORT", cal, body(token));
    } catch (error) {
      if (!token || ![403, 409, 410].includes(error.status)) throw error;
      reset = true; // expired token: start over
      result = await multistatus("REPORT", cal, body(""));
    }
    const items = result.responses.filter((r) => r.href && r.href !== cal && r.href.endsWith(".ics"));
    const deleted = items.filter((r) => !r.prop || /404/.test(r.status || "")).map((r) => r.href);
    const changedHrefs = items.filter((r) => r.prop && !/404/.test(r.status || "")).map((r) => r.href);
    const changed = changedHrefs.length ? await multiget(cal, changedHrefs) : [];
    return { token: result.syncToken, changed, deleted, reset: reset || !token };
  }

  async function getEvent(href) {
    const res = await request("GET", href);
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`GET ${href}: HTTP ${res.status}`);
    return { href, etag: res.headers.get("etag"), ics: await res.text() };
  }

  async function putEvent(href, ics, etag) {
    const res = await request("PUT", href, {
      body: ics,
      headers: {
        "content-type": "text/calendar; charset=utf-8",
        ...(etag ? { "if-match": etag } : { "if-none-match": "*" }),
      },
    });
    if (!res.ok) throw new Error(`PUT ${href}: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
  }

  async function deleteEvent(href, etag) {
    const res = await request("DELETE", href, { headers: etag ? { "if-match": etag } : {} });
    if (!res.ok && res.status !== 404) throw new Error(`DELETE ${href}: HTTP ${res.status}`);
  }

  return { basePath, calendars, sync, getEvent, putEvent, deleteEvent };
}
