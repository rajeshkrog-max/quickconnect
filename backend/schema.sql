-- Run this once against your Postgres database before starting the server.

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id TEXT UNIQUE NOT NULL,
  auth_provider TEXT,              -- 'google' | 'phone'
  auth_identifier TEXT,            -- google sub or phone number, never shown to other users
  username TEXT UNIQUE,
  college_name TEXT,
  verified BOOLEAN DEFAULT FALSE,
  is_banned BOOLEAN DEFAULT FALSE,
  ban_reason TEXT,
  is_online BOOLEAN DEFAULT FALSE,
  last_seen_at TIMESTAMPTZ DEFAULT now(),
  -- DPDP: explicit consent timestamps, not just an implied checkbox tick.
  -- A null value means that consent was never actually recorded — treat
  -- as not consented, never assume.
  age_confirmed_at TIMESTAMPTZ,
  terms_accepted_at TIMESTAMPTZ,
  privacy_accepted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT now(),
  deleted_at TIMESTAMPTZ            -- soft delete: erasure sets this + scrubs PII, see erasure note below
);

-- One user can block another; checked in the matching query so blocked
-- pairs can never be matched again in either direction.
CREATE TABLE IF NOT EXISTS blocks (
  blocker_id UUID NOT NULL REFERENCES users(id),
  blocked_id UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ DEFAULT now(),
  PRIMARY KEY (blocker_id, blocked_id)
);

-- V0 waiting pool: keyword-based matching only. No embeddings column yet —
-- that gets added in V1 per the build order (Section 4 of the product spec).
CREATE TABLE IF NOT EXISTS waiting_pool (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id),
  raw_text TEXT NOT NULL,
  keywords TEXT[] NOT NULL,
  emotion TEXT,
  intent_type TEXT,
  matched BOOLEAN DEFAULT FALSE,
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_waiting_pool_unmatched
  ON waiting_pool (created_at) WHERE matched = FALSE;

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_username ON users (LOWER(username));

CREATE TABLE IF NOT EXISTS sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_a_id UUID NOT NULL REFERENCES users(id),
  user_b_id UUID NOT NULL REFERENCES users(id),
  match_type TEXT NOT NULL,        -- 'tight' | 'cluster'
  match_score NUMERIC,
  icebreaker TEXT,
  started_at TIMESTAMPTZ DEFAULT now(),
  ended_at TIMESTAMPTZ,
  end_reason TEXT                  -- 'timeout' | 'report' | 'left'
);

CREATE TABLE IF NOT EXISTS reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL REFERENCES sessions(id),
  reporter_id UUID NOT NULL REFERENCES users(id),
  reason TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now(),
  resolved_at TIMESTAMPTZ,
  action_taken TEXT
);

-- Message content is NEVER stored in plaintext long-term. Only a hash +
-- moderation flag, so nothing sensitive sits in the database by default.
CREATE TABLE IF NOT EXISTS moderation_flags (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id UUID NOT NULL REFERENCES sessions(id),
  message_hash TEXT NOT NULL,
  flag_type TEXT NOT NULL,
  severity TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now()
);
