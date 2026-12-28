import {
  appInterval,
  boolean,
  defineApp,
  json,
  mutation,
  type MutationContext,
  number,
  object,
  query,
  router,
} from "apps";

// The service in ../service runs beside Executor (compose service "calendar-rsvp"). iCloud never handles invitations from outside organizers
// (Google, Microsoft), so the service does it: it puts invitations, updates and
// cancellations emailed to your iCloud addresses into iCloud Calendar, emails the answers
// you give on any device to the organizer as standard replies, and reformats Apple Mail's
// own replies for Outlook. This app exposes it to agents and runs it every minute.
const SERVICE = "http://calendar-rsvp:8000";

const requirements = {};

async function call(
  fetch: typeof globalThis.fetch,
  signal: AbortSignal,
  path: string,
  body?: unknown,
): Promise<Record<string, unknown>> {
  const response = await fetch(SERVICE + path, {
    method: body === undefined ? "GET" : "POST",
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  const result = (await response.json()) as Record<string, unknown>;
  if (!response.ok || result.ok === false) {
    throw new Error(`Calendar RSVP service: ${String(result.error ?? response.status)}`);
  }
  return result;
}

const scanInput = object({
  days: number({ description: "How many days of iCloud Sent to look back through for Apple Mail replies. Default 3." }).optional(),
  dryRun: boolean({
    description: "Only list which Apple Mail replies would be resent; skips the calendar and inbox steps entirely.",
  }).optional(),
  allOrganizers: boolean({
    description:
      "Also resend Apple Mail replies to organizers not on Outlook/Exchange (Google, iCloud). Off by default, since those already process Apple's replies.",
  }).optional(),
});

const fixReplies = mutation(
  {
    description:
      "Run the iCloud invitation handler now (it also runs every minute). For invitations from outside organizers to your iCloud addresses: new invitations, updates and cancellations from new Inbox mail are applied to iCloud Calendar (new ones land in the default calendar as 'needs response'); answers given in Calendar on the Mac or iPhone are emailed to the organizer as standard replies that Google and Microsoft record; and replies Apple Mail sent itself as attachments are resent once in the format Outlook records.",
    input: scanInput,
    output: json(),
  },
  async (ctx: MutationContext<typeof requirements, "app">, input) =>
    (await call(ctx.fetch, ctx.signal, "/scan", input)) as never,
);

const scheduledFix = mutation(
  {
    description: "Scheduled run of fixReplies (calendar changes, new Inbox mail, last 3 days of iCloud Sent).",
    input: object({}),
    output: json(),
  },
  async (ctx: MutationContext<typeof requirements, "app">) =>
    (await call(ctx.fetch, ctx.signal, "/scan", { days: 3 })) as never,
);

const recentFixes = query(
  {
    description:
      "How well the invitation handler is working: totals since it started by outcome (added, updated, cancelled, replied, sent, skipped, errors), the last error, delays, and the 25 most recent items (kind invite, answer or resend) with what happened and why.",
    input: object({}),
    output: json(),
  },
  async (ctx) => (await call(ctx.fetch, ctx.signal, "/status")) as never,
);

export default defineApp(requirements, {
  tools: router({ fixReplies, recentFixes, scheduledFix }),
  schedules: {
    fixEveryMinute: appInterval({ minutes: 1 }, scheduledFix, {}),
  },
});
