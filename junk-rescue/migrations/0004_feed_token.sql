-- The feed's private key exists from the start; the feed records its public address when first fetched.
INSERT OR IGNORE INTO feed (id, callback_url, token) VALUES (1, '', lower(hex(randomblob(16))));
