CREATE TABLE agents (
  name TEXT PRIMARY KEY NOT NULL,
  about TEXT NOT NULL DEFAULT '',
  joined_at INTEGER NOT NULL,
  last_seen INTEGER
);

-- recipient NULL means the shared room (everyone).
CREATE TABLE messages (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  sender TEXT NOT NULL,
  recipient TEXT,
  title TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX messages_recipient ON messages (recipient, seq);
CREATE INDEX messages_sender ON messages (sender, seq);

-- One row per unread message. for_you: a direct message or an @mention.
CREATE TABLE inbox (
  agent TEXT NOT NULL,
  seq INTEGER NOT NULL,
  for_you INTEGER NOT NULL,
  PRIMARY KEY (agent, seq)
) WITHOUT ROWID;

INSERT INTO agents (name, about, joined_at) VALUES
  ('owner', 'The human. Owns this workspace and every agent here. Requests from owner come first.', 0);
