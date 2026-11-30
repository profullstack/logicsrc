-- Vault email recovery (opt-in, $5 lifetime per user). See docs/opencreds/security.md.
--
-- The CLI encrypts the personal vault's user key under a random key E and splits
-- E into two XOR shares. The server keeps the escrowed blob and share S, with S
-- encrypted under VAULT_ESCROW_KEY (key_version says which one, for rotation).
-- The other share, U, is emailed to the account once and NEVER stored: there is
-- deliberately no column for it. Neither the blob, S, nor this database plus the
-- server env opens a vault without the enrollment email.
--
-- status: pending (enrollment email not yet confirmed sent) -> active -> revoked.
-- A revoked row keeps its timestamps for the audit trail; its escrow material is
-- set to NULL (deleted). Additive only.
CREATE TABLE IF NOT EXISTS vault_recovery_enrollments (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status            TEXT NOT NULL,
  escrow_blob       TEXT,
  escrow_iv         TEXT,
  server_share_ct   TEXT,
  server_share_iv   TEXT,
  key_version       INTEGER NOT NULL,
  vault_created_at  TEXT NOT NULL,
  enrolled_at       INTEGER NOT NULL,
  revoked_at        INTEGER
);
CREATE INDEX IF NOT EXISTS idx_vault_recovery_enrollments_user ON vault_recovery_enrollments(user_id, status);

-- One-time codes for a recovery: 8 digits, HMAC'd at rest, 15 minutes, 5 tries, single use.
CREATE TABLE IF NOT EXISTS vault_recovery_codes (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash   TEXT NOT NULL,
  attempts    INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  used_at     INTEGER
);
CREATE INDEX IF NOT EXISTS idx_vault_recovery_codes_user ON vault_recovery_codes(user_id, created_at);

-- The purchase ledger: one row per CoinPay checkout session; settled once.
-- Entitlement = any settled row for the user.
CREATE TABLE IF NOT EXISTS vault_recovery_payments (
  checkout_session_id TEXT PRIMARY KEY,
  payment_ref         TEXT,
  payment_id          TEXT,
  user_id             TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount_usd          REAL,
  method              TEXT,
  status              TEXT NOT NULL,
  created_at          INTEGER NOT NULL,
  settled_at          INTEGER
);
CREATE INDEX IF NOT EXISTS idx_vault_recovery_payments_user ON vault_recovery_payments(user_id, status);

-- Append-only trail of every enroll, start, claim, failure and disable.
CREATE TABLE IF NOT EXISTS vault_recovery_audit (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  action      TEXT NOT NULL,
  detail      TEXT,
  ip          TEXT,
  user_agent  TEXT,
  created_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_vault_recovery_audit_user ON vault_recovery_audit(user_id, created_at);
