// Outlook tools shaped for agents: short results, plain-text bodies, and drafts from plain fields.
import { array, boolean, decodeJson, json, mutation, number, object, query, string, type MutationContext, type QueryContext } from "apps";
import { always } from "apps/operations/approval";

const base = "https://graph.microsoft.com/v1.0/me";
const summaryFields = "id,subject,from,toRecipients,receivedDateTime,isRead,isDraft,hasAttachments,bodyPreview";
/** Used when a call gives no timeZone. Change it to your own, such as "Europe/Paris". */
const defaultZone = "UTC";

type Base = Pick<QueryContext, "fetch" | "signal">;
export interface Account {
  readonly id: string;
  readonly fields: { readonly access_token: string };
}
interface Person {
  readonly emailAddress?: { readonly name?: string; readonly address?: string };
}
interface Message {
  readonly id: string;
  readonly subject?: string;
  readonly from?: Person;
  readonly toRecipients?: readonly Person[];
  readonly ccRecipients?: readonly Person[];
  readonly receivedDateTime?: string;
  readonly isRead?: boolean;
  readonly isDraft?: boolean;
  readonly hasAttachments?: boolean;
  readonly bodyPreview?: string;
  readonly conversationId?: string;
  readonly body?: { readonly contentType?: string; readonly content?: string };
  readonly uniqueBody?: { readonly content?: string };
}

const graph = async (
  ctx: Base,
  account: Account,
  path: string,
  init: {
    readonly method?: string;
    readonly body?: unknown;
    readonly search?: Readonly<Record<string, string | number | undefined>>;
    readonly prefer?: string;
  } = {},
): Promise<any> => {
  const url = new URL(base + path);
  for (const [key, value] of Object.entries(init.search ?? {})) if (value !== undefined) url.searchParams.set(key, String(value));
  const response = await ctx.fetch(url.toString(), {
    method: init.method ?? "GET",
    signal: ctx.signal,
    headers: {
      Authorization: `Bearer ${account.fields.access_token}`,
      ...(init.prefer ? { Prefer: init.prefer } : {}),
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });
  return decodeJson(response, json());
};

const person = (value: Person | undefined) => {
  const { name = "", address = "" } = value?.emailAddress ?? {};
  return name && name !== address ? `${name} <${address}>` : address;
};
const people = (values: readonly Person[] | undefined) => (values ?? []).map(person).join(", ");
const recipients = (values: readonly string[] | undefined) =>
  (values ?? []).map((value) => {
    const named = /^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/.exec(value);
    return { emailAddress: named ? { name: named[1], address: named[2] } : { address: value.trim() } };
  });

const summary = (message: Message) => ({
  messageId: message.id,
  from: person(message.from),
  to: people(message.toRecipients),
  subject: message.subject ?? "",
  date: message.receivedDateTime ?? "",
  snippet: (message.bodyPreview ?? "").replace(/\s+/g, " ").trim().slice(0, 160),
  unread: message.isRead === false,
  ...(message.isDraft ? { draft: true } : {}),
  ...(message.hasAttachments ? { attachments: true } : {}),
});

const clip = (text: string, max: number) => {
  const tidy = text.replace(/\r\n/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
  return tidy.length > max ? `${tidy.slice(0, max)}\n[${tidy.length - max} more characters; raise maxChars to read them]` : tidy;
};

const escapeHtml = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
const asHtml = (text: string) => `<div>${escapeHtml(text).replace(/\r?\n/g, "<br>")}</div>`;

const id = (value: string) => encodeURIComponent(value);

/** The curated tools for the linked mailboxes. */
export const outlook = (accounts: readonly Account[]) => {
  const pick = (wanted: string | undefined): Account => {
    const found = wanted === undefined ? accounts : accounts.filter((account) => account.id === wanted);
    if (found.length === 1) return found[0]!;
    throw new Error(
      accounts.length === 0
        ? "No Outlook account is linked to this app. Connect one first."
        : `Pass account as one of: ${accounts.map((account) => account.id).join(", ")}.`,
    );
  };
  const account = string().optional();

  return {
    search: query(
      {
        description:
          "Search Outlook messages (mail, email) with keywords or KQL (from:, to:, subject:, body:, isread:false, received>=2026-12-01, hasattachments:true), or omit query for the newest. Covers every folder unless folder is given: inbox, sentitems, drafts, archive, junkemail, deleteditems or a folder ID. Returns sender, subject, date and a short snippet. Read one with read.",
        input: object({ query: string().optional(), folder: string({ minLength: 1 }).optional(), account, max: number().optional() }),
      },
      async (ctx: QueryContext, input) => {
        const wanted = input.query?.trim();
        const { value = [] } = await graph(ctx, pick(input.account), input.folder ? `/mailFolders/${id(input.folder)}/messages` : "/messages", {
          search: {
            $select: summaryFields,
            $top: Math.min(Math.max(input.max ?? 15, 1), 100),
            ...(wanted ? { $search: `"${wanted.replaceAll('"', '\\"')}"` } : { $orderby: "receivedDateTime desc" }),
          },
        });
        return { messages: (value as Message[]).map(summary) };
      },
    ),
    read: query(
      {
        description:
          "Read an Outlook message as plain text, with its attachment list. With thread: true, reads its whole conversation instead, oldest first, each message without the quoted history.",
        input: object({ messageId: string({ minLength: 1 }), thread: boolean().optional(), maxChars: number().optional(), account }),
      },
      async (ctx: QueryContext, input) => {
        const target = pick(input.account);
        const max = Math.max(input.maxChars ?? 12000, 200);
        const prefer = 'outlook.body-content-type="text"';
        const fields = `${summaryFields},ccRecipients,conversationId`;
        const message: Message = await graph(ctx, target, `/messages/${id(input.messageId)}`, {
          search: { $select: input.thread ? "conversationId" : `${fields},body` },
          prefer,
        });
        const shape = ({ snippet: _snippet, attachments: _attachments, ...head }: ReturnType<typeof summary>, item: Message, text: string) => ({
          ...head,
          cc: people(item.ccRecipients),
          body: clip(text, max),
        });
        const files = async (item: Message) => {
          if (!item.hasAttachments) return {};
          const { value = [] } = await graph(ctx, target, `/messages/${id(item.id)}/attachments`, { search: { $select: "id,name,contentType,size" } });
          return {
            attachments: (value as { id: string; name?: string; contentType?: string; size?: number }[]).map((file) => ({
              attachmentId: file.id,
              filename: file.name ?? "",
              mimeType: file.contentType ?? "",
              size: file.size ?? 0,
            })),
          };
        };
        if (!input.thread) return { ...shape(summary(message), message, message.body?.content ?? ""), ...(await files(message)) };
        const { value = [] } = await graph(ctx, target, "/messages", {
          search: {
            $filter: `conversationId eq '${(message.conversationId ?? "").replaceAll("'", "''")}'`,
            $select: `${fields},uniqueBody`,
            $top: 50,
          },
          prefer,
        });
        const messages = (value as Message[]).sort((a, b) => (a.receivedDateTime ?? "").localeCompare(b.receivedDateTime ?? ""));
        return {
          messages: await Promise.all(
            messages.map(async (item) => ({ ...shape(summary(item), item, item.uniqueBody?.content ?? ""), ...(await files(item)) })),
          ),
        };
      },
    ),
    draft: mutation(
      {
        description:
          "Save an Outlook draft without sending it. For a reply, pass replyToMessageId: it keeps the thread, subject and quoted history and goes to the sender, or to everyone with replyAll. body is plain text unless html is true.",
        input: object({
          to: array(string()).optional(),
          cc: array(string()).optional(),
          bcc: array(string()).optional(),
          subject: string().optional(),
          body: string(),
          html: boolean().optional(),
          replyToMessageId: string().optional(),
          replyAll: boolean().optional(),
          account,
        }),
        approval: always(),
      },
      async (ctx: MutationContext, input) => {
        const target = pick(input.account);
        const written = input.html ? input.body : asHtml(input.body);
        const fields = {
          ...(input.subject === undefined ? {} : { subject: input.subject }),
          ...(input.to ? { toRecipients: recipients(input.to) } : {}),
          ...(input.cc ? { ccRecipients: recipients(input.cc) } : {}),
          ...(input.bcc ? { bccRecipients: recipients(input.bcc) } : {}),
        };
        let draft: Message;
        if (input.replyToMessageId) {
          const reply: Message = await graph(ctx, target, `/messages/${id(input.replyToMessageId)}/${input.replyAll ? "createReplyAll" : "createReply"}`, {
            method: "POST",
            body: {},
          });
          const quoted = reply.body?.content ?? "";
          const start = /<body[^>]*>/i.exec(quoted);
          const at = start ? start.index + start[0].length : 0;
          draft = await graph(ctx, target, `/messages/${id(reply.id)}`, {
            method: "PATCH",
            body: { ...fields, body: { contentType: "HTML", content: quoted.slice(0, at) + written + quoted.slice(at) } },
          });
        } else {
          draft = await graph(ctx, target, "/messages", {
            method: "POST",
            body: { ...fields, body: { contentType: "HTML", content: written } },
          });
        }
        return { draftId: draft.id, to: people(draft.toRecipients), cc: people(draft.ccRecipients), subject: draft.subject ?? "" };
      },
    ),
    agenda: query(
      {
        description:
          `List Outlook calendar events, repeats included, sorted by start. from is a date such as 2026-12-24 (default today); days defaults to 7. Times are in timeZone, ${defaultZone} by default.`,
        input: object({ from: string().optional(), days: number().optional(), timeZone: string().optional(), account }),
      },
      async (ctx: QueryContext, input) => {
        const zone = input.timeZone ?? defaultZone;
        const day = input.from ?? new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
        if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error(`Could not read from "${day}". Use a date such as 2026-12-24.`);
        const midnight = (date: string) => {
          const guess = Date.parse(`${date}T00:00:00Z`);
          const local = new Intl.DateTimeFormat("sv-SE", { timeZone: zone, dateStyle: "short", timeStyle: "medium" }).format(new Date(guess));
          return new Date(guess - (Date.parse(`${local.replace(" ", "T")}Z`) - guess)).toISOString();
        };
        const last = new Date(Date.parse(`${day}T00:00:00Z`) + Math.min(Math.max(input.days ?? 7, 1), 60) * 86_400_000).toISOString().slice(0, 10);
        const { value = [] } = await graph(ctx, pick(input.account), "/calendarView", {
          search: {
            startDateTime: midnight(day),
            endDateTime: midnight(last),
            $select: "id,subject,start,end,isAllDay,isCancelled,location,organizer,attendees,responseStatus,onlineMeeting",
            $orderby: "start/dateTime",
            $top: 100,
          },
          prefer: `outlook.timezone="${zone}"`,
        });
        return {
          timeZone: zone,
          events: (value as any[]).map((event) => ({
            eventId: event.id,
            title: event.subject ?? "",
            start: String(event.start?.dateTime ?? "").slice(0, event.isAllDay ? 10 : 16),
            end: String(event.end?.dateTime ?? "").slice(0, event.isAllDay ? 10 : 16),
            ...(event.isAllDay ? { allDay: true } : {}),
            ...(event.isCancelled ? { cancelled: true } : {}),
            ...(event.location?.displayName ? { location: event.location.displayName } : {}),
            organizer: person(event.organizer),
            attendees: people((event.attendees ?? []).slice(0, 12)),
            response: event.responseStatus?.response ?? "",
            ...(event.onlineMeeting?.joinUrl ? { join: event.onlineMeeting.joinUrl } : {}),
          })),
        };
      },
    ),
  };
};
