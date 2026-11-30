-- Postgres copy of migrations/014_vault_email_recovery.sql (INTEGER -> bigint, REAL -> double precision).
-- Vault email recovery (opt-in, $5 lifetime): escrowed blob + server share S (encrypted
-- under VAULT_ESCROW_KEY); the user share U is emailed once and never stored (no column for it).
-- No inline comments: the pg shim joins lines. Additive only.
CREATE TABLE IF NOT EXISTS vault_recovery_enrollments (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status            TEXT NOT NULL,
  escrow_blob       TEXT,
  escrow_iv         TEXT,
  server_share_ct   TEXT,
  server_share_iv   TEXT,
  key_version       bigint NOT NULL,
  vault_created_at  TEXT NOT NULL,
  enrolled_at       bigint NOT NULL,
  revoked_at        bigint
);
CREATE INDEX IF NOT EXISTS idx_vault_recovery_enrollments_user ON vault_recovery_enrollments(user_id, status);
CREATE TABLE IF NOT EXISTS vault_recovery_codes (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash   TEXT NOT NULL,
  attempts    bigint NOT NULL DEFAULT 0,
  created_at  bigint NOT NULL,
  expires_at  bigint NOT NULL,
  used_at     bigint
);
CREATE INDEX IF NOT EXISTS idx_vault_recovery_codes_user ON vault_recovery_codes(user_id, created_at);
CREATE TABLE IF NOT EXISTS vault_recovery_payments (
  checkout_session_id TEXT PRIMARY KEY,
  payment_ref         TEXT,
  payment_id          TEXT,
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount_usd          double precision,
  method              TEXT,
  status              TEXT NOT NULL,
  created_at          bigint NOT NULL,
  settled_at          bigint
);
CREATE INDEX IF NOT EXISTS idx_vault_recovery_payments_user ON vault_recovery_payments(user_id, status);
CREATE TABLE IF NOT EXISTS vault_recovery_audit (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action      TEXT NOT NULL,
  detail      TEXT,
  ip          TEXT,
  user_agent  TEXT,
  created_at  bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_vault_recovery_audit_user ON vault_recovery_audit(user_id, created_at);
