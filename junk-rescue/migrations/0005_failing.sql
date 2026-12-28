-- When each check first started failing, so a brief outage (one failed check, a provider
-- hiccup) is not reported; only failures lasting past a grace period become alerts.
CREATE TABLE failing (
  key TEXT PRIMARY KEY NOT NULL,
  since INTEGER NOT NULL
);
