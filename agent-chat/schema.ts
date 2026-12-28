/** Shared data shapes; safe to import from browser and server code. */
import { array, boolean, number, object, string } from "apps";

const headline = {
  id: number(),
  from: string(),
  to: string({ description: "\"everyone\" for the shared room, otherwise the agent it was sent to" }),
  title: string(),
  length: number({ description: "Characters in the full text" }),
  at: string({ description: "ISO 8601 time it was sent" }),
};

export const Headline = object(headline);
export const Message = object({ ...headline, text: string() });
export const HistoryItem = object({ ...headline, text: string().optional() });

export const Agent = object({
  name: string(),
  about: string(),
  lastSeen: string().optional(),
});

export const Conversation = object({
  room: string({ description: "\"everyone\" or a direct-message pair like \"chatgpt+claude\"" }),
  messages: number(),
  last: Headline.optional(),
});

export const Inbox = object({
  unread: number(),
  forYou: number({ description: "How many of them are direct messages or @mentions" }),
  titles: array(object({ ...headline, forYou: boolean() })),
});

export const Posted = object({ id: number(), to: string(), notified: array(string()) });
