// Junk Rescue: watches the spam folders of every connected mailbox and moves mail a
// decision model judges legitimate back to the inbox. Nothing is ever deleted.
import {
  appInterval,
  boolean,
  decodeJson,
  defineApp,
  defineProvider,
  json,
  mutation,
  number,
  oauth2,
  object,
  query,
  router,
  secrets,
  string,
  type JsonValue,
  type MutationContext,
  type QueryContext,
  type Sql,
  type SqlReader,
  type Webhook,
  type WebhookContext,
} from "apps";
import { ICLOUD_BRIDGE } from "./config.js";
import { judge, senderKey } from "./lib/decide.js";
import { gmailMailbox, icloudMailbox, outlookMailbox, type Mailbox, type SpamItem } from "./lib/mailboxes.js";

// ------------------------------------------------------------ accounts

const openrouter = defineProvider({
  name: "OpenRouter",
  hosts: ["openrouter.ai"],
  auth: {
    apiKey: secrets({
      label: "API key",
      fields: object({
        key: string({
          minLength: 1,
          title: "API key",
          description:
            "A key from [OpenRouter keys](https://openrouter.ai/settings/keys). Starts with `sk-or-`. Give it a monthly spending limit.",
        }),
      }),
    }),
  },
  async health({ account, fetch, signal }) {
    const response = await fetch("https://openrouter.ai/api/v1/key", {
      signal,
      headers: { Authorization: `Bearer ${account.fields.key}` },
    });
    const { data } = await decodeJson(response, object({ data: object({ label: json() }) }));
    return typeof data.label === "string" && data.label ? { accountInfo: { displayName: data.label } } : {};
  },
});

// Declared exactly as the Gmail and Outlook apps declare them, so their connected accounts can be linked here.
const gmail = defineProvider({
  name: "Gmail",
  hosts: ["gmail.googleapis.com"],
  auth: {
    oauth: oauth2({
      discover: "https://accounts.google.com",
      scopes: ["https://mail.google.com/", "https://www.googleapis.com/auth/gmail.settings.basic"],
      authorizationParams: { access_type: "offline", prompt: "consent" },
    }),
  },
  async health({ account, fetch, signal }) {
    const response = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/profile", {
      signal,
      headers: { Authorization: `Bearer ${account.fields.access_token}` },
    });
    const me = await decodeJson(response, object({ emailAddress: string() }));
    return { accountInfo: { externalId: me.emailAddress, email: me.emailAddress } };
  },
});

const outlook = defineProvider({
  name: "Outlook",
  hosts: ["graph.microsoft.com"],
  auth: {
    oauth: oauth2({
      discover: "https://login.microsoftonline.com/common/v2.0",
      scopes: [
        "offline_access",
        "User.Read",
        "Mail.ReadWrite",
        "Mail.Send",
        "MailboxSettings.ReadWrite",
        "Calendars.ReadWrite",
        "Contacts.ReadWrite",
      ],
    }),
  },
  async health({ account, fetch, signal }) {
    const response = await fetch("https://graph.microsoft.com/v1.0/me?$select=id", {
      signal,
      headers: { Authorization: `Bearer ${account.fields.access_token}` },
    });
    const me = await decodeJson(response, object({ id: string() }));
    return { accountInfo: { externalId: me.id } };
  },
});

const requirements = {
  app: { accounts: { openrouter, gmail: gmail.many(), outlook: outlook.many() } },
};
type AppMutation = MutationContext<typeof requirements, "app">;
type AppQuery = QueryContext<typeof requirements>;

// ------------------------------------------------------------ the sweep

const MAX_PER_MAILBOX = 15;
// When the decision model fails (a provider outage or billing cap upstream), wait this many
// minutes after each failure before trying again, so a short outage never strands real mail.
// 7 tries over about 10 hours, then it gives up and posts to the feed.
const RETRY_AFTER_MINUTES = [1, 5, 15, 60, 180, 360];
const MAX_ATTEMPTS = RETRY_AFTER_MINUTES.length + 1;
const retryDue = (attempts: number, decidedAt: number | null) =>
  Date.now() - (decidedAt ?? 0) >= (RETRY_AFTER_MINUTES[attempts - 1] ?? 0) * 60_000;

type Row = { verdict: string; attempts: number; decided_at: number | null };

// ------------------------------------------------------------ events (what the RSS feed shows)

function note(sql: Sql, kind: string, mailbox: string | null, title: string, detail: string, messageId: string | null = null) {
  sql.exec(
    "INSERT INTO events (at, kind, mailbox, title, detail, message_id) VALUES (?, ?, ?, ?, ?, ?)",
    Date.now(),
    kind,
    mailbox,
    title,
    detail,
    messageId,
  );
}
/** Failures shorter than this are provider hiccups that fix themselves; they are not reported. */
const ALERT_AFTER = 5 * 60_000;

/** Reports a problem once it has lasted ALERT_AFTER, and again only if its message changes. */
function raise(sql: Sql, key: string, mailbox: string, message: string, title = `${mailbox} is failing`) {
  sql.exec("INSERT OR IGNORE INTO failing (key, since) VALUES (?, ?)", key, Date.now());
  const { since } = sql.exec<{ since: number }>("SELECT since FROM failing WHERE key = ?", key).one();
  if (Date.now() - since < ALERT_AFTER) return;
  const short = message.slice(0, 300);
  const same = (m: string) => m.replace(/[0-9a-f-]{8,}|\d+/gi, "#").slice(0, 120);
  const open = sql.exec<{ message: string }>("SELECT message FROM alerts WHERE key = ?", key).toArray()[0];
  if (open && same(open.message) === same(short)) return;
  sql.exec("INSERT OR REPLACE INTO alerts (key, message, since) VALUES (?, ?, ?)", key, short, Date.now());
  note(sql, "mailbox-error", mailbox, title, short);
}
function clear(sql: Sql, key: string, mailbox: string, title = `${mailbox} is working again`) {
  sql.exec("DELETE FROM failing WHERE key = ?", key);
  if (sql.exec("DELETE FROM alerts WHERE key = ?", key).rowsWritten > 0)
    note(sql, "mailbox-recovered", mailbox, title, "The last check succeeded.");
}

/** "gmail:me@x.com" -> "me@x.com"; iCloud has one mailbox under several addresses. */
const pretty = (key: string) => (key.startsWith("icloud") ? "iCloud" : (key.split(":")[1] ?? key));

type Check = { key: string; name: string; message?: string };
const OFFLINE = "offline";

/**
 * Turns one sweep's results into alerts. When every mailbox fails in the same sweep the
 * cause is the server's own connection, so that is reported once instead of per mailbox.
 */
function report(sql: Sql, failed: Check[], ok: Check[]) {
  const anySweepWorked = ok.some((c) => c.key.startsWith("sweep:"));
  if (failed.length >= 2 && !anySweepWorked) {
    raise(
      sql,
      OFFLINE,
      "all mailboxes",
      "Every mailbox failed at once, so the internet connection of the computer running Executor is probably down.",
      "Can't reach any mailbox (internet down?)",
    );
    return;
  }
  clear(sql, OFFLINE, "all mailboxes", "Mailboxes reachable again");
  for (const f of failed) raise(sql, f.key, f.name, f.message ?? "");
  for (const o of ok) clear(sql, o.key, o.name);
}

async function openMailboxes(ctx: AppMutation) {
  const opened: { mailbox?: Mailbox; label: string; accountId?: string; error?: string; close?: () => Promise<void> }[] = [];
  for (const account of ctx.app.accounts.gmail) {
    const base = { label: `gmail ${account.id}`, accountId: account.id };
    try {
      opened.push({ ...base, mailbox: await gmailMailbox(ctx.fetch, account, ctx.signal) });
    } catch (e) {
      opened.push({ ...base, error: String(e) });
    }
  }
  for (const account of ctx.app.accounts.outlook) {
    const base = { label: `outlook ${account.id}`, accountId: account.id };
    try {
      opened.push({ ...base, mailbox: await outlookMailbox(ctx.fetch, account, ctx.signal) });
    } catch (e) {
      opened.push({ ...base, error: String(e) });
    }
  }
  if (ICLOUD_BRIDGE) {
    try {
      const icloud = await icloudMailbox(ctx.fetch, ICLOUD_BRIDGE, ctx.signal);
      opened.push({ mailbox: icloud, label: "icloud", close: icloud.close });
    } catch (e) {
      opened.push({ label: "icloud", error: String(e) });
    }
  }
  return opened;
}

/** Judges one spam message and rescues it when the rule says so. Records the outcome. */
async function processOne(ctx: AppMutation, mb: Mailbox, { id, ref, receivedAt }: SpamItem, rescue: boolean) {
  // Claim the message so a concurrent sweep or review never handles it twice.
  const now = Date.now();
  const claimed = ctx.sql.transaction(() => {
    if (
      ctx.sql.exec(
        "INSERT OR IGNORE INTO decisions (mailbox, message_id, ref, verdict, seen_at, attempts) VALUES (?, ?, ?, 'processing', ?, 0)",
        mb.key,
        id,
        ref,
        now,
      ).rowsWritten > 0
    )
      return true;
    return (
      ctx.sql.exec(
        `UPDATE decisions SET verdict = 'processing', ref = ?, seen_at = ?
         WHERE mailbox = ? AND message_id = ?
           AND (verdict IN ('preexisting', 'would-rescue', 'error') OR (verdict = 'processing' AND seen_at < ?))`,
        ref,
        now,
        mb.key,
        id,
        now - 10 * 60_000,
      ).rowsWritten > 0
    );
  });
  if (!claimed) return "skipped";
  let email: Awaited<ReturnType<Mailbox["get"]>> | undefined;
  try {
    email = await mb.get(ref);
    const history = await mb.history(senderKey(email.from));
    const v = await judge(ctx.fetch, ctx.app.accounts.openrouter.fields.key, email, history, ctx.signal);
    const act = v.rescue && rescue;
    if (act) await mb.rescue(ref, id);
    ctx.sql.exec(
      `UPDATE decisions SET verdict = ?, sender = ?, subject = ?, kind = ?, p_legit = ?, genuine = ?, authenticated = ?,
         history_received = ?, history_sent = ?, reason = ?, model = ?, cost = ?, error = NULL, decided_at = ?, received_at = ?
       WHERE mailbox = ? AND message_id = ?`,
      act ? "rescued" : v.rescue ? "would-rescue" : "kept",
      email.from,
      email.subject,
      v.kind,
      v.pLegit,
      v.genuine,
      v.authenticated ? 1 : 0,
      history.received,
      history.sent,
      v.reason,
      v.model,
      v.cost,
      Date.now(),
      email.receivedAt || receivedAt || null,
      mb.key,
      id,
    );
    return act ? "rescued" : v.rescue ? "would-rescue" : "kept";
  } catch (e) {
    // Fail closed: the message stays in spam; later sweeps retry it on the RETRY_AFTER_MINUTES schedule.
    ctx.sql.exec(
      `UPDATE decisions SET verdict = 'error', error = ?, attempts = attempts + 1, sender = ?, subject = ?, decided_at = ?
       WHERE mailbox = ? AND message_id = ?`,
      String(e).slice(0, 500),
      email?.from ?? null,
      email?.subject ?? null,
      Date.now(),
      mb.key,
      id,
    );
    const { attempts } = ctx.sql.exec<{ attempts: number }>("SELECT attempts FROM decisions WHERE mailbox = ? AND message_id = ?", mb.key, id).one();
    if (attempts === MAX_ATTEMPTS)
      note(
        ctx.sql,
        "gave-up",
        mb.key,
        `Could not judge: ${email?.subject || id}`,
        `Tried ${MAX_ATTEMPTS} times; it stays in spam. From ${email?.from ?? "unknown"}. Last error: ${String(e).slice(0, 300)}`,
        id,
      );
    return "error";
  }
}

/** Stored Outlook rows used ordinary IDs, which change when a message moves; convert them once. */
async function upgradeIds(ctx: AppMutation, mb: Mailbox) {
  const row = ctx.sql.exec<{ id_format: string | null }>("SELECT id_format FROM mailboxes WHERE mailbox = ?", mb.key).toArray()[0];
  if (!row || row.id_format) return;
  if (mb.upgradeIds) {
    const ids = ctx.sql.exec<{ message_id: string }>("SELECT message_id FROM decisions WHERE mailbox = ?", mb.key).toArray();
    const map = await mb.upgradeIds(ids.map((r) => r.message_id));
    ctx.sql.transaction(() => {
      for (const [from, to] of map)
        ctx.sql.exec("UPDATE OR IGNORE decisions SET message_id = ?, ref = ? WHERE mailbox = ? AND message_id = ?", to, to, mb.key, from);
    });
  }
  ctx.sql.exec("UPDATE mailboxes SET id_format = 'v2' WHERE mailbox = ?", mb.key);
}

const DAY = 86_400_000;
const LOCATES_PER_SWEEP = 8;
type Tracked = {
  message_id: string;
  ref: string;
  verdict: "kept" | "rescued";
  sender: string | null;
  subject: string | null;
  reason: string | null;
  /** Arrival time; null for decisions made before it was recorded. */
  at: number | null;
  decided_at: number;
  checked_at: number | null;
};

/**
 * Notices when you overrule a decision: a kept message you take out of spam (a miss), or a rescued one you
 * put back (a wrong rescue). Decisions are followed for 7 days. A kept message that drops out of the spam
 * listing is looked up within 2 minutes; others are rechecked every 30 minutes (rescued) or 6 hours (kept).
 */
async function track(ctx: AppMutation, mb: Mailbox, items: SpamItem[], listedAt: number) {
  const now = Date.now();
  const listed = new Set(items.map((i) => i.id));
  const times = items.map((i) => i.receivedAt).filter(Boolean);
  const listingStart = items.length >= 30 && times.length ? Math.min(...times) : now - 2 * DAY;
  const rows = ctx.sql
    .exec<Tracked>(
      `SELECT message_id, ref, verdict, sender, subject, reason, received_at AS at, decided_at, checked_at
       FROM decisions WHERE mailbox = ? AND verdict IN ('kept', 'rescued') AND outcome IS NULL AND decided_at > ?`,
      mb.key,
      now - 7 * DAY,
    )
    .toArray();
  const due: { row: Tracked; urgent: boolean }[] = [];
  for (const row of rows) {
    // Decided after the listing was taken: the listing does not reflect it yet.
    if (row.decided_at >= listedAt) continue;
    if (row.verdict === "rescued" && listed.has(row.message_id)) {
      settle(ctx, mb, row, "spam");
      continue;
    }
    const last = row.checked_at ?? 0;
    const shouldBeListed = row.at !== null && row.at > Math.max(listingStart, now - 1.5 * DAY);
    if (row.verdict === "kept" && !listed.has(row.message_id) && shouldBeListed && last < now - 2 * 60_000)
      due.push({ row, urgent: true });
    else if (last < now - (row.verdict === "rescued" ? 30 * 60_000 : 6 * 3_600_000) && !listed.has(row.message_id))
      due.push({ row, urgent: false });
  }
  due.sort((a, b) => Number(b.urgent) - Number(a.urgent) || (a.row.checked_at ?? 0) - (b.row.checked_at ?? 0));
  const report: { tracked: number; checked: number; lookupError?: string } = { tracked: rows.length, checked: 0 };
  for (const { row } of due.slice(0, LOCATES_PER_SWEEP)) {
    ctx.sql.exec("UPDATE decisions SET checked_at = ? WHERE mailbox = ? AND message_id = ?", now, mb.key, row.message_id);
    try {
      settle(ctx, mb, row, await mb.locate(row.ref, row.message_id));
      report.checked++;
    } catch (e) {
      // Try again at the next check.
      report.lookupError ??= String(e).slice(0, 200);
    }
  }
  return report;
}

function settle(ctx: AppMutation, mb: Mailbox, row: Tracked, place: string) {
  let outcome: string | undefined;
  if (place === "trash" || place === "gone") outcome = "deleted";
  else if (row.verdict === "kept" && (place === "inbox" || place === "other")) outcome = "user-rescued";
  else if (row.verdict === "rescued" && place === "spam") outcome = "user-spammed";
  if (!outcome) return;
  ctx.sql.exec(
    "UPDATE decisions SET outcome = ?, outcome_at = ? WHERE mailbox = ? AND message_id = ?",
    outcome,
    Date.now(),
    mb.key,
    row.message_id,
  );
  const what = `"${row.subject ?? "(no subject)"}" from ${row.sender ?? "unknown"}`;
  if (outcome === "user-rescued")
    note(ctx.sql, "missed", mb.key, `Missed: ${row.subject ?? "(no subject)"}`, `You took ${what} out of spam. Junk Rescue had kept it: ${row.reason ?? "no reason"}.`, row.message_id);
  if (outcome === "user-spammed")
    note(ctx.sql, "wrong-rescue", mb.key, `Wrong rescue: ${row.subject ?? "(no subject)"}`, `You put ${what} back in spam. Junk Rescue had moved it to the inbox: ${row.reason ?? "no reason"}.`, row.message_id);
}

async function sweep(ctx: AppMutation) {
  const summary: Record<string, unknown> = {};
  const opened = await openMailboxes(ctx);
  const failed: Check[] = [];
  const ok: Check[] = [];
  try {
    for (const { mailbox: mb, label, accountId, error } of opened) {
      if (!mb) {
        const known = accountId
          ? ctx.sql.exec<{ mailbox: string }>("SELECT mailbox FROM mailboxes WHERE account_id = ?", accountId).toArray()[0]
          : undefined;
        failed.push({ key: `open:${label}`, name: known ? pretty(known.mailbox) : pretty(label), message: `Could not connect: ${error}` });
        summary[label] = { error };
        continue;
      }
      ok.push({ key: `open:${label}`, name: pretty(mb.key) });
      try {
        const started = ctx.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM mailboxes WHERE mailbox = ?", mb.key).one().n > 0;
        if (started) await upgradeIds(ctx, mb);
        const listedAt = Date.now();
        const items = await mb.listSpam();
        if (!started) {
          // First sight of this mailbox: record what is already in spam without touching it.
          ctx.sql.transaction(() => {
            ctx.sql.exec("INSERT INTO mailboxes (mailbox, started_at, id_format) VALUES (?, ?, 'v2')", mb.key, Date.now());
            for (const it of items)
              ctx.sql.exec(
                "INSERT OR IGNORE INTO decisions (mailbox, message_id, ref, verdict, seen_at, received_at) VALUES (?, ?, ?, 'preexisting', ?, ?)",
                mb.key,
                it.id,
                it.ref,
                Date.now(),
                it.receivedAt || null,
              );
          });
          summary[mb.key] = { baselined: items.length };
          continue;
        }
        const counts: Record<string, number> = {};
        let handled = 0;
        for (const it of [...items].reverse()) {
          if (handled >= MAX_PER_MAILBOX) break;
          const row = ctx.sql
            .exec<Row>("SELECT verdict, attempts, decided_at FROM decisions WHERE mailbox = ? AND message_id = ?", mb.key, it.id)
            .toArray()[0];
          // processOne reclaims a 'processing' row only once it is stale (an interrupted run).
          if (row && row.verdict !== "processing" && !(row.verdict === "error" && row.attempts < MAX_ATTEMPTS)) continue;
          if (row?.verdict === "error" && !retryDue(row.attempts, row.decided_at)) continue;
          const outcome = await processOne(ctx, mb, it, true);
          counts[outcome] = (counts[outcome] ?? 0) + 1;
          handled++;
        }
        const tracking = await track(ctx, mb, items, listedAt);
        ctx.sql.exec(
          "UPDATE mailboxes SET last_sweep_at = ?, last_error = NULL, account_id = COALESCE(?, account_id) WHERE mailbox = ?",
          Date.now(),
          accountId ?? null,
          mb.key,
        );
        ok.push({ key: `sweep:${mb.key}`, name: pretty(mb.key) });
        summary[mb.key] = { inSpam: items.length, ...counts, ...tracking };
      } catch (e) {
        ctx.sql.exec("UPDATE mailboxes SET last_error = ? WHERE mailbox = ?", String(e).slice(0, 500), mb.key);
        failed.push({ key: `sweep:${mb.key}`, name: pretty(mb.key), message: String(e) });
        summary[mb.key] = { error: String(e).slice(0, 300) };
      }
    }
    report(ctx.sql, failed, ok);
  } finally {
    for (const o of opened) await o.close?.().catch(() => undefined);
  }
  return summary;
}

// ------------------------------------------------------------ tools

const sweepNow = mutation(
  {
    title: "Check spam now",
    description:
      "Check every connected spam folder for new mail now and move legitimate messages to the inbox. Runs every minute on its own.",
    input: object({}),
    output: json(),
  },
  async (ctx: AppMutation) => (await sweep(ctx)) as JsonValue,
);

const recent = query(
  {
    title: "Recent decisions",
    description:
      "List the latest spam messages Junk Rescue judged, newest first, with the verdict (rescued, kept, error), the reason, and what you did with it afterwards (outcome: user-rescued = you took a kept one out of spam, user-spammed = you put a rescued one back, deleted).",
    input: object({ limit: number({ description: "How many rows, 1 to 200. Default 30." }).optional() }),
    output: json(),
  },
  async (ctx: AppQuery, { limit }) =>
    ctx.sql
      .exec(
        `SELECT mailbox, verdict, sender, subject, kind, ROUND(p_legit, 2) AS p_legit, ROUND(genuine, 2) AS genuine,
                authenticated, history_sent, reason, outcome, error, message_id,
                datetime(COALESCE(decided_at, seen_at) / 1000, 'unixepoch') AS at
         FROM decisions WHERE verdict != 'preexisting' ORDER BY COALESCE(decided_at, seen_at) DESC LIMIT ?`,
        Math.max(1, Math.min(200, Math.floor(limit ?? 30))),
      )
      .toArray() as JsonValue,
);

const status = query(
  {
    title: "Status",
    description:
      "Show each connected mailbox, when it was last checked, open problems, totals by verdict, how often you overruled a decision, how fast rescues happen, and the private RSS feed address for failures and mistakes.",
    input: object({}),
    output: json(),
  },
  async (ctx: AppQuery) =>
    ({
    mailboxes: ctx.sql
      .exec(
        `SELECT mailbox, datetime(started_at / 1000, 'unixepoch') AS started, datetime(last_sweep_at / 1000, 'unixepoch') AS last_checked, last_error FROM mailboxes`,
      )
      .toArray(),
    totals: ctx.sql
      .exec("SELECT mailbox, verdict, COUNT(*) AS n, ROUND(SUM(COALESCE(cost, 0)), 5) AS cost FROM decisions GROUP BY mailbox, verdict")
      .toArray(),
    overruled: ctx.sql
      .exec(
        `SELECT verdict, COALESCE(outcome, 'left as decided') AS outcome, COUNT(*) AS n FROM decisions
         WHERE verdict IN ('kept', 'rescued') GROUP BY verdict, outcome`,
      )
      .toArray(),
    rescueSpeed: ctx.sql
      .exec(
        `SELECT COUNT(*) AS rescues, ROUND(AVG(decided_at - received_at) / 60000.0, 1) AS avg_minutes_after_arrival,
                ROUND(MAX(decided_at - received_at) / 60000.0, 1) AS slowest_minutes
         FROM decisions WHERE verdict = 'rescued' AND received_at IS NOT NULL AND decided_at > ?`,
        Date.now() - 30 * DAY,
      )
      .one(),
    openProblems: ctx.sql.exec("SELECT key, message, datetime(since / 1000, 'unixepoch') AS since FROM alerts").toArray(),
    feedUrl: feedUrl(ctx.sql),
    }) as JsonValue,
);

const reviewExisting = mutation(
  {
    title: "Review older spam",
    description:
      "Judge spam from the last 30 days that has not been judged yet, including what was already there when Junk Rescue started. With rescue false it only reports what it would move; with rescue true it moves legitimate ones to the inbox.",
    input: object({
      rescue: boolean({ description: "Move the legitimate ones to the inbox." }),
      limit: number({ description: "Most messages to judge in this call, 1 to 100. Default 40. Call again until remaining is 0." }).optional(),
    }),
    output: json(),
  },
  async (ctx: AppMutation, { rescue, limit }) => {
    const out: Record<string, unknown>[] = [];
    let budget = Math.max(1, Math.min(100, Math.floor(limit ?? 40)));
    let remaining = 0;
    const opened = await openMailboxes(ctx);
    try {
      for (const { mailbox: mb } of opened) {
        if (!mb) continue;
        const items = await mb.listSpam(true);
        for (const it of items) {
          const row = ctx.sql
            .exec<Row>("SELECT verdict, attempts FROM decisions WHERE mailbox = ? AND message_id = ?", mb.key, it.id)
            .toArray()[0];
          if (row && !["preexisting", "would-rescue", "error", "processing"].includes(row.verdict)) continue;
          if (row?.verdict === "would-rescue" && !rescue) continue;
          if (budget <= 0) {
            remaining++;
            continue;
          }
          budget--;
          const outcome = await processOne(ctx, mb, it, rescue);
          const r = ctx.sql
            .exec("SELECT sender, subject, reason FROM decisions WHERE mailbox = ? AND message_id = ?", mb.key, it.id)
            .one();
          if (outcome !== "kept" && outcome !== "skipped") out.push({ mailbox: mb.key, outcome, ...r });
        }
      }
    } finally {
      for (const o of opened) await o.close?.().catch(() => undefined);
    }
    return { remaining, notable: out } as JsonValue;
  },
);

const undoOutcome = mutation(
  {
    title: "Undo a recorded overrule",
    description:
      "Forget what Junk Rescue recorded you did with a message (user-rescued, user-spammed, deleted), for example after a test or an accidental move, and remove its feed item. The message is tracked again. Find mailbox and messageId with recent.",
    input: object({ mailbox: string(), messageId: string() }),
    output: json(),
  },
  async (ctx: AppMutation, { mailbox, messageId }) => {
    const reset = ctx.sql.exec(
      "UPDATE decisions SET outcome = NULL, outcome_at = NULL, checked_at = NULL WHERE mailbox = ? AND message_id = ? AND outcome IS NOT NULL",
      mailbox,
      messageId,
    ).rowsWritten;
    const removed = ctx.sql.exec(
      "DELETE FROM events WHERE mailbox = ? AND message_id = ? AND kind IN ('missed', 'wrong-rescue')",
      mailbox,
      messageId,
    ).rowsWritten;
    return { reset, removedFeedItems: removed } as JsonValue;
  },
);

// ------------------------------------------------------------ RSS feed of failures and mistakes

const feedUrl = (sql: SqlReader) => {
  const f = sql.exec<{ callback_url: string; token: string }>("SELECT callback_url, token FROM feed WHERE id = 1").toArray()[0];
  return f?.callback_url ? `${f.callback_url}${f.callback_url.includes("?") ? "&" : "?"}key=${f.token}` : null;
};
const xml = (t: string) => t.replace(/[<>&"']/g, (c) => `&#${c.charCodeAt(0)};`);
const STALE_AFTER = 10 * 60_000;

function rss(sql: SqlReader, link: string) {
  const items: { guid: string; at: number; title: string; detail: string }[] = sql
    .exec<{ id: number; at: number; mailbox: string | null; title: string; detail: string | null }>(
      "SELECT id, at, mailbox, title, detail FROM events ORDER BY id DESC LIMIT 50",
    )
    .toArray()
    .map((e) => ({ guid: `event-${e.id}`, at: e.at, title: e.title, detail: `${e.mailbox ? `[${e.mailbox}] ` : ""}${e.detail ?? ""}` }));
  const last = sql.exec<{ t: number | null }>("SELECT MAX(last_sweep_at) AS t FROM mailboxes").one().t;
  if (last && Date.now() - last > STALE_AFTER)
    items.unshift({
      guid: `stale-${last}`,
      at: last + STALE_AFTER,
      title: "Junk Rescue has stopped checking spam",
      detail: `No mailbox has been checked since ${new Date(last).toISOString()}. Check the everyMinute schedule in Executor.`,
    });
  const entries = items
    .map(
      (i) => `<item><title>${xml(i.title)}</title><description>${xml(i.detail)}</description><pubDate>${new Date(i.at).toUTCString()}</pubDate><guid isPermaLink="false">junk-rescue-${i.guid}</guid></item>`,
    )
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
<title>Junk Rescue problems</title>
<link>${xml(link)}</link>
<description>Mistakes you corrected, messages it could not judge, and mailboxes that stopped working.</description>
${entries}
</channel></rss>`;
}

const empty = object({});
const problemsFeed = {
  account: { app: "openrouter" },
  config: empty,
  state: empty,
  // A manual subscription keeps its address across app versions. There is nothing to set up anywhere:
  // it only gives the feed a public URL, protected by the key in the query string.
  setup: {
    instructions:
      "Nothing to configure at any provider. This subscription only gives the Junk Rescue problems feed a stable public address. Save to finish.",
    signingSecret: "executor",
  },
  handle: async (ctx, { request, callbackUrl }) => {
    ctx.sql.exec("UPDATE feed SET callback_url = ? WHERE id = 1 AND callback_url != ?", callbackUrl, callbackUrl);
    const token = ctx.sql.exec<{ token: string }>("SELECT token FROM feed WHERE id = 1").toArray()[0]?.token;
    if (!token || new URL(request.url).searchParams.get("key") !== token) return new Response("Not found", { status: 404 });
    return new Response(request.method === "HEAD" ? null : rss(ctx.sql, new URL(callbackUrl).origin), {
      headers: { "content-type": "application/rss+xml; charset=utf-8", "cache-control": "no-store" },
    });
  },
} satisfies Webhook<WebhookContext<typeof requirements, "app">, typeof empty, typeof empty>;

export default defineApp(requirements, {
  tools: router(
    { sweepNow, recent, status, reviewExisting, undoOutcome },
    {
      title: "Junk Rescue",
      description:
        "Watches the spam folders of the connected Gmail, Outlook and iCloud mailboxes and moves legitimate mail back to the inbox using a decision model. Never deletes mail.",
    },
  ),
  webhooks: { problemsFeed },
  schedules: {
    everyMinute: appInterval({ minutes: 1 }, sweepNow, {}),
  },
});
