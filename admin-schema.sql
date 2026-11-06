CREATE TABLE IF NOT EXISTS sarki_admin_sessions (
    token_hash CHAR(64) PRIMARY KEY,
    user_id CHAR(36) NOT NULL REFERENCES sarki_users (id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_sarki_admin_sessions_user
    ON sarki_admin_sessions (user_id);

CREATE TABLE IF NOT EXISTS sarki_admin_balance_adjustments (
    id CHAR(36) PRIMARY KEY,
    admin_user_id CHAR(36) NOT NULL REFERENCES sarki_users (id),
    target_user_id CHAR(36) NOT NULL REFERENCES sarki_users (id),
    amount_kobo NUMERIC(20, 0) NOT NULL CHECK (amount_kobo <> 0),
    balance_before_kobo NUMERIC(20, 0) NOT NULL CHECK (balance_before_kobo >= 0),
    balance_after_kobo NUMERIC(20, 0) NOT NULL CHECK (balance_after_kobo >= 0),
    reason VARCHAR(200) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_sarki_admin_adjustments_target_created
    ON sarki_admin_balance_adjustments (target_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS sarki_influencer_invites (
    id CHAR(36) PRIMARY KEY,
    code_hash CHAR(64) NOT NULL UNIQUE,
    created_by_admin_id CHAR(36) NOT NULL REFERENCES sarki_users (id),
    used_by_user_id CHAR(36) UNIQUE REFERENCES sarki_users (id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    used_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS sarki_influencers (
    user_id CHAR(36) PRIMARY KEY REFERENCES sarki_users (id) ON DELETE CASCADE,
    invite_id CHAR(36) NOT NULL UNIQUE REFERENCES sarki_influencer_invites (id),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    revoked_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS sarki_influencer_referral_codes (
    influencer_user_id CHAR(36) PRIMARY KEY REFERENCES sarki_influencers (user_id) ON DELETE CASCADE,
    referral_code CHAR(16) NOT NULL UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS sarki_referrals (
    referred_user_id CHAR(36) PRIMARY KEY REFERENCES sarki_users (id) ON DELETE CASCADE,
    influencer_user_id CHAR(36) NOT NULL REFERENCES sarki_influencers (user_id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CHECK (referred_user_id <> influencer_user_id)
);

CREATE INDEX IF NOT EXISTS idx_sarki_referrals_influencer
    ON sarki_referrals (influencer_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS sarki_influencer_earnings (
    order_id CHAR(36) PRIMARY KEY REFERENCES sarki_data_orders (id) ON DELETE CASCADE,
    influencer_user_id CHAR(36) NOT NULL REFERENCES sarki_influencers (user_id) ON DELETE CASCADE,
    amount_kobo NUMERIC(20, 0) NOT NULL CHECK (amount_kobo > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_sarki_influencer_earnings_user
    ON sarki_influencer_earnings (influencer_user_id, created_at DESC);

ALTER TABLE sarki_admin_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE sarki_admin_balance_adjustments ENABLE ROW LEVEL SECURITY;
ALTER TABLE sarki_influencer_invites ENABLE ROW LEVEL SECURITY;
ALTER TABLE sarki_influencers ENABLE ROW LEVEL SECURITY;
ALTER TABLE sarki_influencer_referral_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE sarki_referrals ENABLE ROW LEVEL SECURITY;
ALTER TABLE sarki_influencer_earnings ENABLE ROW LEVEL SECURITY;

REVOKE ALL PRIVILEGES ON TABLE
    sarki_admin_sessions,
    sarki_admin_balance_adjustments,
    sarki_influencer_invites,
    sarki_influencers,
    sarki_influencer_referral_codes,
    sarki_referrals,
    sarki_influencer_earnings
FROM PUBLIC, anon, authenticated;
