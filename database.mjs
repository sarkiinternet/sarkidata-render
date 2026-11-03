import pg from "pg";

const { Pool } = pg;
const DATABASE_CONFIGURATION_ERROR =
    "Account services require the Replit PostgreSQL database. Ensure DATABASE_URL is configured.";
const connectionString = process.env.DATABASE_URL?.trim();

const postgresPool = connectionString
    ? new Pool({
        connectionString,
        max: 10,
        min: 0,
        idleTimeoutMillis: 5_000,
        allowExitOnIdle: true,
    })
    : null;

export const databaseConfigurationError = postgresPool
    ? null
    : DATABASE_CONFIGURATION_ERROR;

function toPostgresSql(sql) {
    let statement = sql.replace(
        /DATE_ADD\(\s*CURRENT_TIMESTAMP\s*,\s*INTERVAL\s+(\d+)\s+MINUTE\s*\)/gi,
        "(CURRENT_TIMESTAMP + INTERVAL '$1 minutes')",
    );

    if (
        /INSERT\s+INTO\s+sarki_virtual_accounts\b/i.test(statement)
        && /ON DUPLICATE KEY UPDATE/i.test(statement)
    ) {
        statement = statement.replace(
            /ON DUPLICATE KEY UPDATE[\s\S]*$/i,
            `ON CONFLICT (user_id, bank_code) DO UPDATE SET
                bank_name = EXCLUDED.bank_name,
                account_number = EXCLUDED.account_number,
                account_name = EXCLUDED.account_name,
                reserved_account_id = EXCLUDED.reserved_account_id`,
        );
    }

    statement = statement.replace(
        /^(\s*UPDATE\s+sarki_data_orders\s+SET\s+)/i,
        "$1updated_at = CURRENT_TIMESTAMP, ",
    );

    let parameterIndex = 0;
    return statement.replace(/\?/g, () => `$${++parameterIndex}`);
}

function normalizeDatabaseError(error) {
    if (error?.code === "23505") {
        error.code = "ER_DUP_ENTRY";
    }
    return error;
}

async function execute(client, sql, values = []) {
    try {
        const result = await client.query(toPostgresSql(sql), values);
        return [result.rows];
    } catch (error) {
        throw normalizeDatabaseError(error);
    }
}

function wrapConnection(client) {
    return {
        execute: (sql, values) => execute(client, sql, values),
        beginTransaction: async () => {
            await client.query("BEGIN");
        },
        commit: async () => {
            await client.query("COMMIT");
        },
        rollback: async () => {
            await client.query("ROLLBACK");
        },
        release: () => client.release(),
    };
}

export const pool = postgresPool
    ? {
        execute: (sql, values) => execute(postgresPool, sql, values),
        getConnection: async () => wrapConnection(await postgresPool.connect()),
        end: () => postgresPool.end(),
    }
    : null;

export function getPool() {
    if (!pool) {
        const error = new Error(DATABASE_CONFIGURATION_ERROR);
        error.status = 503;
        error.expose = true;
        throw error;
    }
    return pool;
}

export async function closePool() {
    if (postgresPool) await postgresPool.end();
}
