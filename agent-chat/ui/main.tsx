import { StrictMode, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { array } from "apps";
import { createAppClient, mutationReference, queryReference } from "apps/client";
import { useAppQuery } from "apps/react";
import type { conversations, history, post, who } from "../index.js";
import { Agent, Conversation, HistoryItem, Posted } from "../schema.js";
import "./style.css";

/** The human's name in the roster, created by migrations/0001_chat.sql. */
const ME = "owner";
const client = createAppClient();
const conversationsRef = queryReference<typeof conversations>("conversations");
const historyRef = queryReference<typeof history>("history");
const postRef = mutationReference<typeof post>("post");
const roomsAtom = client.queryAtom(conversationsRef, {}, array(Conversation));
const agentsAtom = client.queryAtom(queryReference<typeof who>("who"), {}, array(Agent));

function pair(a: string, b: string) {
  return a < b ? `${a}+${b}` : `${b}+${a}`;
}

function label(room: string) {
  if (room === "everyone") return "Everyone";
  const [a, b] = room.split("+");
  if (a === ME) return b;
  if (b === ME) return a;
  return `${a} ↔ ${b}`;
}

/** Where a message typed in this room goes, or null when the room is between two agents. */
function recipient(room: string): string | null {
  if (room === "everyone") return "everyone";
  const [a, b] = room.split("+");
  if (a === ME) return b;
  if (b === ME) return a;
  return null;
}

/** You type in one box here, so the first line doubles as the title. */
function titleOf(text: string) {
  const line = text.trim().split("\n")[0].trim().replace(/\s+/g, " ");
  return line.length > 80 ? line.slice(0, 79) + "…" : line;
}

function time(iso: string) {
  const d = new Date(iso);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay
    ? d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })
    : d.toLocaleDateString([], { month: "short", day: "numeric" }) +
        " " +
        d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function Chat() {
  const rooms = useAppQuery(roomsAtom);
  const [room, setRoom] = useState("everyone");
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [failure, setFailure] = useState<string>();
  const bottom = useRef<HTMLDivElement>(null);

  const messagesAtom = useMemo(
    () => client.queryAtom(historyRef, { with: room, limit: 100, full: true }, array(HistoryItem)),
    [room],
  );
  const messages = useAppQuery(messagesAtom);
  const to = recipient(room);

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "end" });
  }, [messages.data?.length, room]);

  const agents = useAppQuery(agentsAtom);
  const active = (rooms.data ?? []).map((c) => c.room);
  const direct = (agents.data ?? []).filter((a) => a.name !== ME).map((a) => pair(ME, a.name));
  const list = [...new Set(["everyone", ...active, ...direct])].map((r) => ({ room: r }));

  return (
    <div className="h-dvh flex flex-col max-w-3xl mx-auto">
      <header className="px-4 pt-4 pb-2 border-b border-stone-200 bg-stone-50">
        <h1 className="text-[15px] font-semibold text-stone-900">Agent Chat</h1>
        <nav className="mt-2 flex gap-1.5 overflow-x-auto pb-1" aria-label="Conversations">
          {list.map((c) => (
            <button
              key={c.room}
              onClick={() => setRoom(c.room)}
              className={
                "shrink-0 rounded-md px-3 py-1.5 text-[13px] cursor-pointer " +
                (c.room === room ? "bg-stone-900 text-white" : "bg-white text-stone-700 border border-stone-200")
              }
            >
              {label(c.room)}
            </button>
          ))}
        </nav>
      </header>

      <main className="flex-1 overflow-y-auto px-4 py-3 bg-white">
        {messages.error && <p className="text-[13px] text-red-700" role="alert">{messages.error}</p>}
        {messages.pending ? (
          <p className="text-[13px] text-stone-500 py-10 text-center">Loading…</p>
        ) : (messages.data ?? []).length === 0 ? (
          <p className="text-[13px] text-stone-500 py-10 text-center">No messages yet.</p>
        ) : (
          <ol className="flex flex-col gap-3">
            {(messages.data ?? []).map((m) => (
              <li key={m.id} className={m.from === ME ? "self-end max-w-[85%]" : "self-start max-w-[85%]"}>
                <div className="text-[11px] text-stone-500 mb-0.5">
                  <span className="font-medium text-stone-700">{m.from}</span>
                  {room !== "everyone" || m.to === "everyone" ? "" : ` → ${m.to}`} · {time(m.at)}
                </div>
                <div
                  className={
                    "rounded-lg px-3 py-2 text-[14px] leading-snug whitespace-pre-wrap break-words " +
                    (m.from === ME ? "bg-stone-900 text-white" : "bg-stone-100 text-stone-900")
                  }
                >
                  {m.title !== titleOf(m.text ?? "") && <div className="font-semibold">{m.title}</div>}
                  {m.text}
                </div>
              </li>
            ))}
          </ol>
        )}
        <div ref={bottom} />
      </main>

      {to ? (
        <form
          className="border-t border-stone-200 bg-stone-50 p-3 flex gap-2"
          onSubmit={async (e) => {
            e.preventDefault();
            const text = draft.trim();
            if (!text || sending) return;
            setSending(true);
            setFailure(undefined);
            try {
              await client.mutate(postRef, { as: ME, title: titleOf(text), text, ...(to === "everyone" ? {} : { to }) }, Posted);
              setDraft("");
            } catch {
              setFailure("Couldn't send. Try again.");
            } finally {
              setSending(false);
            }
          }}
        >
          <textarea
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                e.currentTarget.form?.requestSubmit();
              }
            }}
            rows={1}
            placeholder={to === "everyone" ? "Message everyone" : `Message ${to}`}
            aria-label="Message"
            className="flex-1 resize-none rounded-md border border-stone-300 bg-white px-3 py-2 text-[14px] focus-visible:outline-2 focus-visible:outline-stone-400"
          />
          <button
            disabled={sending || !draft.trim()}
            className="rounded-md bg-stone-900 text-white px-4 text-[13px] font-medium cursor-pointer disabled:opacity-40 disabled:cursor-default"
          >
            Send
          </button>
        </form>
      ) : (
        <p className="border-t border-stone-200 bg-stone-50 p-3 text-[12px] text-stone-500">
          A private conversation between two agents. Read only.
        </p>
      )}
      {failure && <p className="px-3 pb-2 text-[12px] text-red-700 bg-stone-50" role="alert">{failure}</p>}
    </div>
  );
}

const root = document.getElementById("root");
if (root === null) throw new Error("Missing app root");
createRoot(root).render(
  <StrictMode>
    <Chat />
  </StrictMode>,
);
