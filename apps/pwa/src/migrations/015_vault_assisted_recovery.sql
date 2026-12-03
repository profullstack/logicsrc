-- Assisted vault recovery (opt-in on top of email recovery): the account holder asks the
-- server to keep the user share U as well, sealed under VAULT_ESCROW_KEY, and to release it
-- only after the emailed one-time code AND a fresh passkey or CoinPay sign-in (a step-up).
-- This is custodial: with U and S the server can open the vault. Accounts that do not opt in
-- have no row here and keep the split-key scheme of 014. Additive only.
CREATE TABLE IF NOT EXISTS vault_recovery_assisted (
  enrollment_id   TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  user_share_ct   TEXT NOT NULL,
  user_share_iv   TEXT NOT NULL,
  key_version     INTEGER NOT NULL,
  created_at      INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_vault_recovery_assisted_user ON vault_recovery_assisted(user_id);
CREATE TABLE IF NOT EXISTS vault_recovery_stepups (
  id           TEXT PRIMARY KEY,
  user_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status       TEXT NOT NULL,
  method       TEXT,
  created_at   INTEGER NOT NULL,
  expires_at   INTEGER NOT NULL,
  approved_at  INTEGER,
  used_at      INTEGER
);
CREATE INDEX IF NOT EXISTS idx_vault_recovery_stepups_user ON vault_recovery_stepups(user_id, created_at);
