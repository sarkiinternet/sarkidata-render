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

CREATE TABLE IF NOT EXISTS sarki_influencer_earnings (
    order_id CHAR(36) PRIMARY KEY REFERENCES sarki_data_orders (id) ON DELETE CASCADE,
    influencer_user_id CHAR(36) NOT NULL REFERENCES sarki_influencers (user_id) ON DELETE CASCADE,
    amount_kobo NUMERIC(20, 0) NOT NULL CHECK (amount_kobo > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_sarki_influencer_earnings_user
    ON sarki_influencer_earnings (influencer_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS sarki_partner_earnings (
    order_id CHAR(36) NOT NULL REFERENCES sarki_data_orders (id) ON DELETE CASCADE,
    influencer_user_id CHAR(36) NOT NULL REFERENCES sarki_influencers (user_id) ON DELETE CASCADE,
    amount_kobo NUMERIC(20, 0) NOT NULL CHECK (amount_kobo > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (order_id, influencer_user_id)
);

CREATE INDEX IF NOT EXISTS idx_sarki_partner_earnings_user
    ON sarki_partner_earnings (influencer_user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS sarki_telegram_accounts (
    telegram_user_id VARCHAR(32) PRIMARY KEY CHECK (telegram_user_id ~ '^[0-9]+$'),
    user_id CHAR(36) NOT NULL UNIQUE REFERENCES sarki_users (id) ON DELETE CASCADE,
    full_name VARCHAR(128) NOT NULL,
    email VARCHAR(254) NOT NULL UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS sarki_telegram_sessions (
    telegram_user_id VARCHAR(32) PRIMARY KEY
        REFERENCES sarki_telegram_accounts (telegram_user_id) ON DELETE CASCADE,
    state TEXT NOT NULL DEFAULT 'idle'
        CHECK (state IN ('idle', 'awaiting_recipient', 'awaiting_confirmation')),
    offer_id VARCHAR(64),
    recipient_phone_e164 VARCHAR(16),
    idempotency_key CHAR(36),
    last_order_id CHAR(36) REFERENCES sarki_data_orders (id) ON DELETE SET NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS sarki_telegram_updates (
    update_id BIGINT PRIMARY KEY CHECK (update_id >= 0),
    status TEXT NOT NULL CHECK (status IN ('processing', 'processed', 'failed')),
    lease_until TIMESTAMPTZ,
    processed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_sarki_telegram_updates_processed
    ON sarki_telegram_updates (processed_at)
    WHERE status = 'processed';

ALTER TABLE sarki_admin_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE sarki_admin_balance_adjustments ENABLE ROW LEVEL SECURITY;
ALTER TABLE sarki_influencer_invites ENABLE ROW LEVEL SECURITY;
ALTER TABLE sarki_influencers ENABLE ROW LEVEL SECURITY;
ALTER TABLE sarki_influencer_earnings ENABLE ROW LEVEL SECURITY;
ALTER TABLE sarki_partner_earnings ENABLE ROW LEVEL SECURITY;
ALTER TABLE sarki_telegram_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE sarki_telegram_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE sarki_telegram_updates ENABLE ROW LEVEL SECURITY;

REVOKE ALL PRIVILEGES ON TABLE
    sarki_admin_sessions,
    sarki_admin_balance_adjustments,
    sarki_influencer_invites,
    sarki_influencers,
    sarki_influencer_earnings,
    sarki_partner_earnings,
    sarki_telegram_accounts,
    sarki_telegram_sessions,
    sarki_telegram_updates
FROM PUBLIC, anon, authenticated;
