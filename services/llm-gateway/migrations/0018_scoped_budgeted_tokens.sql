-- Scoped, budgeted tokens.
--
-- `api_key_cache` rows so far carry no scope and no spend limit. The new columns are all
-- additive: a row that leaves them unset (`scope` NULL, `budget` NULL) behaves exactly as it did.
--
--   scope       NULL = an unscoped key, as before. Any other value is a scoped token and is
--               admitted only on a route that names that exact scope (`middleware/auth.ts`);
--               an unknown or empty value matches no route.
--   session_id  The session a scoped token was minted for; the revoker can name it.
--   budget      Microdollars the token may spend. NULL = no limit.
--   spent       Microdollars spent, plus what unsettled holds have reserved. Never read on its
--               own to decide a call: the reserve statement checks it in the same transaction
--               that raises it (`usage/key-budget.ts`).
--
-- `key_reservations` holds the part of `spent` that a call has reserved and not yet settled.
-- A settle or a sweep deletes the hold and adjusts `spent` in one batch, so whichever deletes
-- the row first makes the adjustment. `expires_at` is `datetime('now')` text, UTC.
ALTER TABLE api_key_cache ADD COLUMN scope TEXT;
ALTER TABLE api_key_cache ADD COLUMN session_id TEXT;
ALTER TABLE api_key_cache ADD COLUMN budget INTEGER;
ALTER TABLE api_key_cache ADD COLUMN spent INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_api_key_cache_user ON api_key_cache (user_id);
CREATE INDEX IF NOT EXISTS idx_api_key_cache_session ON api_key_cache (session_id);

CREATE TABLE IF NOT EXISTS key_reservations (
    request_id TEXT PRIMARY KEY,
    key_hash TEXT NOT NULL,
    amount INTEGER NOT NULL,
    expires_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_key_reservations_expires_at ON key_reservations (expires_at);
CREATE INDEX IF NOT EXISTS idx_key_reservations_key_hash ON key_reservations (key_hash);
