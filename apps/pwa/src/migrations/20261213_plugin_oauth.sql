CREATE TABLE IF NOT EXISTS plugin_grants (
  digest TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  client_id TEXT NOT NULL,
  challenge TEXT NOT NULL,
  expires_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS plugin_grants_expiry ON plugin_grants(expires_at);
