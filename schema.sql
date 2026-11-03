CREATE TABLE IF NOT EXISTS sarki_users (
    id CHAR(36) PRIMARY KEY,
    phone_e164 VARCHAR(16) NOT NULL UNIQUE,
    password_salt BYTEA NOT NULL CHECK (octet_length(password_salt) = 16),
    password_hash BYTEA NOT NULL CHECK (octet_length(password_hash) = 64),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS sarki_wallets (
    user_id CHAR(36) PRIMARY KEY REFERENCES sarki_users (id) ON DELETE CASCADE,
    balance_kobo NUMERIC(20, 0) NOT NULL DEFAULT 0 CHECK (balance_kobo >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS sarki_sessions (
    token_hash CHAR(64) PRIMARY KEY,
    user_id CHAR(36) NOT NULL REFERENCES sarki_users (id) ON DELETE CASCADE,
    expires_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_sarki_sessions_user_id
    ON sarki_sessions (user_id);

CREATE TABLE IF NOT EXISTS sarki_passkeys (
    credential_id TEXT PRIMARY KEY,
    user_id CHAR(36) NOT NULL REFERENCES sarki_users (id) ON DELETE CASCADE,
    public_key BYTEA NOT NULL,
    counter BIGINT NOT NULL DEFAULT 0 CHECK (counter >= 0),
    transports JSONB NOT NULL DEFAULT '[]'::jsonb
        CHECK (jsonb_typeof(transports) = 'array'),
    device_type VARCHAR(16) NOT NULL
        CHECK (device_type IN ('singleDevice', 'multiDevice')),
    backed_up BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    last_used_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_sarki_passkeys_user_id
    ON sarki_passkeys (user_id);

CREATE TABLE IF NOT EXISTS sarki_webauthn_challenges (
    id CHAR(36) PRIMARY KEY,
    challenge TEXT NOT NULL,
    user_id CHAR(36) REFERENCES sarki_users (id) ON DELETE CASCADE,
    purpose VARCHAR(20) NOT NULL
        CHECK (purpose IN ('registration', 'authentication')),
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_sarki_webauthn_challenges_expires_at
    ON sarki_webauthn_challenges (expires_at);

CREATE TABLE IF NOT EXISTS sarki_data_orders (
    id CHAR(36) PRIMARY KEY,
    user_id CHAR(36) NOT NULL REFERENCES sarki_users (id) ON DELETE CASCADE,
    idempotency_key CHAR(36) NOT NULL,
    recipient_phone_e164 VARCHAR(16) NOT NULL,
    network_id INTEGER NOT NULL,
    plan_id INTEGER NOT NULL,
    amount_kobo NUMERIC(20, 0) NOT NULL CHECK (amount_kobo >= 0),
    ported_number BOOLEAN NOT NULL,
    status TEXT NOT NULL DEFAULT 'processing'
        CHECK (status IN ('processing', 'pending', 'submitted', 'successful', 'failed')),
    provider_reference VARCHAR(128),
    provider_message VARCHAR(500),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (user_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_sarki_data_orders_user_created_at
    ON sarki_data_orders (user_id, created_at);

CREATE INDEX IF NOT EXISTS idx_sarki_data_orders_status_created_at
    ON sarki_data_orders (status, created_at);

CREATE OR REPLACE FUNCTION sarki_touch_data_order_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    NEW.updated_at = CURRENT_TIMESTAMP;
    RETURN NEW;
END;
$$;

CREATE TRIGGER trg_sarki_data_orders_updated_at
    BEFORE UPDATE ON sarki_data_orders
    FOR EACH ROW
    EXECUTE FUNCTION sarki_touch_data_order_updated_at();

CREATE TABLE IF NOT EXISTS sarki_virtual_accounts (
    id CHAR(36) PRIMARY KEY,
    user_id CHAR(36) NOT NULL REFERENCES sarki_users (id) ON DELETE CASCADE,
    bank_code VARCHAR(16) NOT NULL,
    bank_name VARCHAR(64) NOT NULL,
    account_number VARCHAR(20) NOT NULL,
    account_name VARCHAR(128) NOT NULL,
    reserved_account_id VARCHAR(128),
    provider_customer_id VARCHAR(128),
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (user_id, bank_code)
);

CREATE INDEX IF NOT EXISTS idx_sarki_va_user
    ON sarki_virtual_accounts (user_id);

CREATE TABLE IF NOT EXISTS sarki_payvessel_deposits (
    id CHAR(36) PRIMARY KEY,
    provider_reference VARCHAR(191) NOT NULL UNIQUE,
    user_id CHAR(36) NOT NULL REFERENCES sarki_users (id) ON DELETE CASCADE,
    account_number VARCHAR(20) NOT NULL,
    amount_received_kobo NUMERIC(20, 0) NOT NULL CHECK (amount_received_kobo >= 0),
    amount_credited_kobo NUMERIC(20, 0) NOT NULL CHECK (amount_credited_kobo >= 0),
    event_type VARCHAR(64) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS idx_sarki_payvessel_user_created
    ON sarki_payvessel_deposits (user_id, created_at);
