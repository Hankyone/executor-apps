// One adapter per mail provider: list spam, read a message, look up sender history, rescue.
import type { Email, History } from "./decide.js";

type Fetch = typeof globalThis.fetch;
export type OAuthAccount = { readonly id: string; readonly fields: { readonly access_token: string } };
export type SpamItem = { id: string; ref: string; receivedAt: number };

export interface Mailbox {
  readonly key: string;
  /** Spam from the last 2 days, or the last 30 with wide. */
  listSpam(wide?: boolean): Promise<SpamItem[]>;
  get(ref: string): Promise<Email>;
  history(senderKey: string): Promise<History>;
  /** Move to the inbox as unread. id is the stable message id from listSpam. */
  rescue(ref: string, id: string): Promise<void>;
  /** Where the message is now. Used to notice when you overrule a decision. */
  locate(ref: string, id: string): Promise<Place>;
  /** Outlook only: maps IDs stored before the switch to immutable IDs onto their immutable form. */
  upgradeIds?(ids: string[]): Promise<Map<string, string>>;
}
export type Place = "spam" | "inbox" | "trash" | "other" | "gone" | "unknown";

const strip = (html: string) =>
  String(html || "")
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<a [^>]*href="([^"]+)"[^>]*>/gi, " [$1] ")
    .replace(/<br\s*\/?>|<\/p>|<\/div>|<\/tr>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&#39;|&rsquo;/g, "'").replace(/&quot;/g, '"')
    .replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim();

const fail = async (what: string, r: Response) => {
  throw new Error(`${what} HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
};

// ---------------------------------------------------------------- Gmail

const b64url = (d: string) =>
  new TextDecoder().decode(Uint8Array.from(atob(d.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)));

type GmailPart = {
  mimeType?: string;
  filename?: string;
  body?: { data?: string };
  headers?: { name: string; value: string }[];
  parts?: GmailPart[];
};

export async function gmailMailbox(fetch: Fetch, account: OAuthAccount, signal?: AbortSignal): Promise<Mailbox> {
  const base = "https://gmail.googleapis.com/gmail/v1/users/me";
  const call = async (path: string, init?: { method: string; body: unknown }) => {
    const r = await fetch(base + path, {
      method: init?.method ?? "GET",
      headers: {
        Authorization: `Bearer ${account.fields.access_token}`,
        ...(init ? { "Content-Type": "application/json" } : {}),
      },
      body: init ? JSON.stringify(init.body) : undefined,
      signal,
    });
    if (!r.ok) await fail(`Gmail ${path.split("?")[0]}`, r);
    return r.json() as Promise<any>;
  };
  const profile = await call("/profile");
  const count = async (q: string) =>
    ((await call(`/messages?maxResults=20&q=${encodeURIComponent(q)}`)).messages ?? []).length;

  return {
    key: `gmail:${profile.emailAddress}`,
    async listSpam(wide) {
      const r = await call(
        `/messages?labelIds=SPAM&includeSpamTrash=true&maxResults=${wide ? 200 : 30}&q=${encodeURIComponent(wide ? "newer_than:30d" : "newer_than:2d")}`,
      );
      return (r.messages ?? []).map((m: { id: string }) => ({ id: m.id, ref: m.id, receivedAt: 0 }));
    },
    async get(ref) {
      const m = await call(`/messages/${ref}?format=full`);
      const headers: Record<string, string[]> = {};
      for (const h of m.payload?.headers ?? []) (headers[h.name.toLowerCase()] ??= []).push(h.value);
      let text = "";
      let html = "";
      const attachments: string[] = [];
      const walk = (p?: GmailPart) => {
        if (!p) return;
        if (p.filename) attachments.push(p.filename);
        else if (p.mimeType === "text/plain" && p.body?.data && !text) text = b64url(p.body.data);
        else if (p.mimeType === "text/html" && p.body?.data && !html) html = b64url(p.body.data);
        for (const c of p.parts ?? []) walk(c);
      };
      walk(m.payload);
      const plain = text.replace(/&nbsp;/g, " ").trim();
      return {
        receivedAt: Number(m.internalDate ?? 0),
        from: headers.from?.[0] ?? "",
        replyTo: headers["reply-to"]?.[0] ?? "",
        to: headers.to?.[0] ?? "",
        subject: headers.subject?.[0] ?? "",
        attachments,
        body: (plain.length >= 40 ? plain : strip(html)).slice(0, 3000),
        auth: (headers["authentication-results"] ?? []).concat(headers["arc-authentication-results"] ?? []).slice(0, 2),
      };
    },
    async history(key) {
      const who = key.includes("@") ? key : `@${key}`;
      return {
        received: await count(`in:anywhere -in:spam from:(${who})`),
        sent: await count(`in:sent to:(${who})`),
      };
    },
    async rescue(ref) {
      await call(`/messages/${ref}/modify`, {
        method: "POST",
        body: { addLabelIds: ["INBOX", "UNREAD"], removeLabelIds: ["SPAM"] },
      });
    },
    async locate(ref) {
      const r = await fetch(`${base}/messages/${ref}?format=minimal`, {
        headers: { Authorization: `Bearer ${account.fields.access_token}` },
        signal,
      });
      if (r.status === 404) return "gone";
      if (!r.ok) await fail("Gmail locate", r);
      const labels: string[] = ((await r.json()) as { labelIds?: string[] }).labelIds ?? [];
      if (labels.includes("SPAM")) return "spam";
      if (labels.includes("TRASH")) return "trash";
      if (labels.includes("INBOX")) return "inbox";
      return "other";
    },
  };
}

// ---------------------------------------------------------------- Outlook

export async function outlookMailbox(fetch: Fetch, account: OAuthAccount, signal?: AbortSignal): Promise<Mailbox> {
  const base = "https://graph.microsoft.com/v1.0/me";
  const call = async (path: string, init?: { method: string; body: unknown }, extra?: Record<string, string>) => {
    const r = await fetch(base + path, {
      method: init?.method ?? "GET",
      headers: {
        Authorization: `Bearer ${account.fields.access_token}`,
        // Immutable IDs stay the same when a message moves between folders.
        Prefer: ['IdType="ImmutableId"', extra?.Prefer].filter(Boolean).join(", "),
        ...(init ? { "Content-Type": "application/json" } : {}),
      },
      body: init ? JSON.stringify(init.body) : undefined,
      signal,
    });
    if (!r.ok) await fail(`Outlook ${path.split("?")[0]}`, r);
    return r.json() as Promise<any>;
  };
  const me = await call("?$select=mail,userPrincipalName");
  let folderCache: Record<string, string> | undefined;
  const folderIds = async () => {
    if (!folderCache) {
      folderCache = {};
      for (const name of ["inbox", "junkemail", "deleteditems"])
        folderCache[name] = (await call(`/mailFolders/${name}?$select=id`)).id;
      // Hidden Recoverable Items folders: Exchange moves junk there when its 30-day retention
      // purges it, and deleted items when Deleted Items is emptied. Those are deletions, not rescues.
      for (const name of ["recoverableitemsroot", "recoverableitemsdeletions", "recoverableitemspurges", "recoverableitemsversions"])
        try {
          folderCache[name] = (await call(`/mailFolders/${name}?$select=id`)).id;
        } catch {
          // Not exposed for this mailbox; such messages then count as "other".
        }
    }
    return folderCache;
  };
  const count = async (folder: string, q: string) => {
    try {
      const r = await call(`/mailFolders/${folder}/messages?$top=20&$select=id&$search=${encodeURIComponent(`"${q}"`)}`);
      return (r.value ?? []).length;
    } catch {
      return 0;
    }
  };

  return {
    key: `outlook:${(me.mail ?? me.userPrincipalName ?? "").toLowerCase()}`,
    async listSpam(wide) {
      const r = await call(
        `/mailFolders/junkemail/messages?$top=${wide ? 100 : 30}&$select=id,receivedDateTime&$orderby=receivedDateTime%20desc`,
      );
      return (r.value ?? []).map((m: { id: string; receivedDateTime: string }) => ({
        id: m.id,
        ref: m.id,
        receivedAt: Date.parse(m.receivedDateTime),
      }));
    },
    async get(ref) {
      const m = await call(
        `/messages/${ref}?$select=from,replyTo,toRecipients,subject,body,hasAttachments,internetMessageHeaders,receivedDateTime`,
        undefined,
        { Prefer: 'outlook.body-content-type="text"' },
      );
      const headers: Record<string, string[]> = {};
      for (const h of m.internetMessageHeaders ?? []) (headers[String(h.name).toLowerCase()] ??= []).push(h.value);
      const fa = m.from?.emailAddress ?? {};
      return {
        receivedAt: Date.parse(m.receivedDateTime ?? "") || 0,
        from: fa.name ? `"${fa.name}" <${fa.address}>` : (fa.address ?? ""),
        replyTo: (m.replyTo ?? []).map((x: any) => x.emailAddress?.address).join(", "),
        to: (m.toRecipients ?? []).map((x: any) => x.emailAddress?.address).join(", "),
        subject: m.subject ?? "",
        attachments: m.hasAttachments ? ["(has attachments)"] : [],
        body: String(m.body?.content ?? "").replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n").trim().slice(0, 3000),
        auth: (headers["authentication-results"] ?? []).slice(0, 2),
      };
    },
    async history(key) {
      return {
        received:
          (await count("inbox", `from:${key}`)) +
          (await count("archive", `from:${key}`)) +
          (await count("deleteditems", `from:${key}`)),
        sent: await count("sentitems", `to:${key}`),
      };
    },
    async rescue(ref) {
      await call(`/messages/${ref}/move`, { method: "POST", body: { destinationId: "inbox" } });
    },
    async locate(ref) {
      const folders = await folderIds();
      try {
        const m = await call(`/messages/${ref}?$select=parentFolderId`);
        if (m.parentFolderId === folders.junkemail) return "spam";
        if (m.parentFolderId === folders.deleteditems) return "trash";
        if (
          ["recoverableitemsroot", "recoverableitemsdeletions", "recoverableitemspurges", "recoverableitemsversions"].some(
            (name) => folders[name] && m.parentFolderId === folders[name],
          )
        )
          return "trash";
        if (m.parentFolderId === folders.inbox) return "inbox";
        return "other";
      } catch (e) {
        if (String(e).includes("HTTP 404")) return "gone";
        throw e;
      }
    },
    async upgradeIds(ids) {
      const out = new Map<string, string>();
      for (let i = 0; i < ids.length; i += 100) {
        const r = await call("/translateExchangeIds", {
          method: "POST",
          body: { inputIds: ids.slice(i, i + 100), sourceIdType: "restId", targetIdType: "restImmutableEntryId" },
        });
        for (const t of r.value ?? []) if (t.sourceId && t.targetId) out.set(t.sourceId, t.targetId);
      }
      return out;
    },
  };
}

// ---------------------------------------------------------------- iCloud (through the IMAP bridge's MCP server)

/** Minimal MCP Streamable HTTP client: initialize, then tools/call; reads JSON or SSE replies. */
async function mcpSession(fetch: Fetch, url: string, signal?: AbortSignal) {
  let session = "";
  let nextId = 1;
  const post = async (message: object) => {
    const r = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        ...(session ? { "mcp-session-id": session } : {}),
      },
      body: JSON.stringify(message),
      signal,
    });
    if (!r.ok) await fail("iCloud bridge", r);
    session = r.headers.get("mcp-session-id") ?? session;
    const text = await r.text();
    if (!text.trim()) return undefined;
    if ((r.headers.get("content-type") ?? "").includes("text/event-stream")) {
      const datas = text
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => JSON.parse(l.slice(5)));
      return datas.find((d) => "result" in d || "error" in d);
    }
    return JSON.parse(text);
  };
  await post({
    jsonrpc: "2.0",
    id: nextId++,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "junk-rescue", version: "1.0.0" } },
  });
  await post({ jsonrpc: "2.0", method: "notifications/initialized" });
  return {
    async tool(name: string, args: object): Promise<any> {
      const res = await post({ jsonrpc: "2.0", id: nextId++, method: "tools/call", params: { name, arguments: args } });
      if (res?.error) throw new Error(`iCloud ${name}: ${JSON.stringify(res.error).slice(0, 200)}`);
      const text = res?.result?.content?.find((c: { type: string }) => c.type === "text")?.text ?? "";
      if (res?.result?.isError) throw new Error(`iCloud ${name}: ${text.slice(0, 200)}`);
      try {
        return JSON.parse(text);
      } catch {
        return text;
      }
    },
    async close() {
      if (session)
        await fetch(url, { method: "DELETE", headers: { "mcp-session-id": session }, signal }).catch(() => undefined);
    },
  };
}

export async function icloudMailbox(
  fetch: Fetch,
  bridge: string,
  signal?: AbortSignal,
): Promise<Mailbox & { close(): Promise<void> }> {
  const mcp = await mcpSession(fetch, bridge, signal);
  const JUNK = "Junk";
  return {
    key: "icloud",
    close: () => mcp.close(),
    async listSpam(wide) {
      const { messages = [] } = await mcp.tool("imap_get_latest_emails", { folder: JUNK, count: wide ? 100 : 30 });
      return messages.map((m: { uid: number; messageId?: string; date?: string }) => ({
        id: m.messageId || `uid:${m.uid}`,
        ref: String(m.uid),
        receivedAt: m.date ? Date.parse(m.date) : 0,
      }));
    },
    async get(ref) {
      const { email: e } = await mcp.tool("imap_get_email", {
        folder: JUNK,
        uid: Number(ref),
        maxContentLength: 4000,
        includeHeaders: true,
      });
      return {
        receivedAt: e.date ? Date.parse(e.date) : 0,
        from: e.from ?? "",
        replyTo: (e.replyTo ?? []).join(", "),
        to: (e.to ?? []).join(", "),
        subject: e.subject ?? "",
        attachments: (e.attachments ?? []).map((a: { filename: string }) => a.filename),
        body: String(e.markdownContent || e.textContent || "").slice(0, 3000),
        auth: [].concat(e.headers?.["authentication-results"] ?? []),
      };
    },
    async history(key) {
      const r = await mcp.tool("imap_search_emails", { searchAllFolders: true, includeTrash: true, from: key, limit: 20 });
      const s = await mcp.tool("imap_search_emails", { folder: "Sent Messages", to: key, limit: 20 });
      return {
        received: (r.messages ?? []).filter((m: { folder?: string }) => m.folder !== JUNK).length,
        sent: (s.messages ?? []).length,
      };
    },
    async rescue(ref, id) {
      const uid = Number(ref);
      await mcp.tool("imap_add_keyword", { folder: JUNK, uid, keyword: "$NotJunk" });
      await mcp.tool("imap_add_keyword", { folder: JUNK, uid, keyword: "NotJunk" });
      await mcp.tool("imap_move_email", { folder: JUNK, uid, targetFolder: "INBOX" });
      // Reading the message through the bridge marked it read; mark it unread in the inbox so the phone notifies.
      if (!id.startsWith("uid:")) {
        const found = await mcp.tool("imap_search_emails", { folder: "INBOX", messageId: id, limit: 1 });
        const moved = (found.messages ?? [])[0];
        if (moved) await mcp.tool("imap_mark_as_unread", { folder: "INBOX", uid: moved.uid });
      }
    },
    async locate(_ref, id) {
      if (id.startsWith("uid:")) return "unknown";
      const found = await mcp.tool("imap_search_emails", {
        searchAllFolders: true,
        includeSpam: true,
        includeTrash: true,
        messageId: id,
        limit: 1,
      });
      const folder: string | undefined = (found.messages ?? [])[0]?.folder;
      if (!folder) return "gone";
      if (folder === JUNK) return "spam";
      if (folder === "Deleted Messages") return "trash";
      if (folder === "INBOX") return "inbox";
      return "other";
    },
  };
}
