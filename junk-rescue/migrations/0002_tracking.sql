-- When the message arrived, and what you did with it afterwards.
-- outcome: user-rescued (you took a kept message out of spam: a miss),
-- user-spammed (you put a rescued message back in spam: a wrong rescue), deleted.
ALTER TABLE decisions ADD COLUMN received_at INTEGER;
ALTER TABLE decisions ADD COLUMN outcome TEXT;
ALTER TABLE decisions ADD COLUMN outcome_at INTEGER;
ALTER TABLE decisions ADD COLUMN checked_at INTEGER;

-- Set once a mailbox's stored message IDs are in their current format (Outlook moved to immutable IDs).
ALTER TABLE mailboxes ADD COLUMN id_format TEXT;

-- Things worth telling you about: mistakes, messages it gave up on, mailboxes failing or recovering.
CREATE TABLE events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  at INTEGER NOT NULL,
  kind TEXT NOT NULL,
  mailbox TEXT,
  title TEXT NOT NULL,
  detail TEXT
);
CREATE INDEX events_at ON events (at);

-- Problems currently open, so a repeating failure is reported once and its recovery once.
CREATE TABLE alerts (
  key TEXT PRIMARY KEY NOT NULL,
  message TEXT NOT NULL,
  since INTEGER NOT NULL
);

-- The private RSS feed address.
CREATE TABLE feed (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  callback_url TEXT NOT NULL,
  token TEXT NOT NULL
);
