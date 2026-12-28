-- Which connected account a mailbox belongs to, so a mailbox that cannot even be opened
-- is reported by its address instead of its account ID.
ALTER TABLE mailboxes ADD COLUMN account_id TEXT;
