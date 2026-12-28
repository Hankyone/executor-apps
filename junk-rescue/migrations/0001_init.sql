-- One row per spam message seen. verdict: preexisting (was in spam before the app started),
-- processing, rescued, kept, error.
CREATE TABLE decisions (
  mailbox TEXT NOT NULL,
  message_id TEXT NOT NULL,
  ref TEXT NOT NULL,
  verdict TEXT NOT NULL,
  sender TEXT,
  subject TEXT,
  kind TEXT,
  p_legit REAL,
  genuine REAL,
  authenticated INTEGER,
  history_received INTEGER,
  history_sent INTEGER,
  reason TEXT,
  model TEXT,
  cost REAL,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  seen_at INTEGER NOT NULL,
  decided_at INTEGER,
  PRIMARY KEY (mailbox, message_id)
);
CREATE INDEX decisions_decided ON decisions (decided_at);
CREATE INDEX decisions_verdict ON decisions (verdict);

-- Mailboxes the app has baselined, so spam already present at start is not touched automatically.
CREATE TABLE mailboxes (
  mailbox TEXT PRIMARY KEY NOT NULL,
  started_at INTEGER NOT NULL,
  last_sweep_at INTEGER,
  last_error TEXT
);
