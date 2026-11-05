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
SET search_path = pg_catalog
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

ALTER TABLE sarki_users ENABLE ROW LEVEL SECURITY;
ALTER TABLE sarki_wallets ENABLE ROW LEVEL SECURITY;
ALTER TABLE sarki_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE sarki_data_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE sarki_virtual_accounts ENABLE ROW LEVEL SECURITY;
ALTER TABLE sarki_payvessel_deposits ENABLE ROW LEVEL SECURITY;

REVOKE ALL PRIVILEGES ON TABLE
    sarki_users,
    sarki_wallets,
    sarki_sessions,
    sarki_data_orders,
    sarki_virtual_accounts,
    sarki_payvessel_deposits
FROM PUBLIC, anon, authenticated;

ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
    REVOKE ALL PRIVILEGES ON TABLES FROM PUBLIC, anon, authenticated;
