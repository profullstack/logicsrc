-- Postgres copy of migrations/015_vault_assisted_recovery.sql (INTEGER -> bigint).
-- No inline comments: the pg shim joins lines. Additive only.
CREATE TABLE IF NOT EXISTS vault_recovery_assisted (
  enrollment_id   TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_share_ct   TEXT NOT NULL,
  user_share_iv   TEXT NOT NULL,
  key_version     bigint NOT NULL,
  created_at      bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_vault_recovery_assisted_user ON vault_recovery_assisted(user_id);
CREATE TABLE IF NOT EXISTS vault_recovery_stepups (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status       TEXT NOT NULL,
  method       TEXT,
  created_at   bigint NOT NULL,
  expires_at   bigint NOT NULL,
  approved_at  bigint,
  used_at      bigint
);
CREATE INDEX IF NOT EXISTS idx_vault_recovery_stepups_user ON vault_recovery_stepups(user_id, created_at);
