ALTER TABLE credshare_keys ADD COLUMN IF NOT EXISTS pq_public_key text;
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS pq_public_key text;
