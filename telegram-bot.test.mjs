import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createTelegramBot, escapeTelegramHtml, formatNairaFromKobo, telegramSecretMatches } from "./telegram-bot.mjs";
import { listDataPlans } from "./data-sales.mjs";

class MemoryPool {
    constructor(account = null) {
        this.updates = new Map();
        this.accounts = new Map();
        this.usersByPhone = new Map();
        this.usersById = new Map();
        this.sessions = new Map();
        if (account) {
            this.usersByPhone.set(account.phone_e164, {
                id: account.user_id,
                phone_e164: account.phone_e164,
            });
            this.usersById.set(account.user_id, {
                id: account.user_id,
                phone_e164: account.phone_e164,
            });
            this.accounts.set(String(account.telegram_user_id), {
                ...account,
                email: account.email || "sarkidata.tg.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa@gmail.com",
            });
        }
    }

    async execute(sql, params = []) {
        const statement = sql.replace(/\s+/g, " ").trim();
        if (statement.startsWith("DELETE FROM sarki_telegram_updates")) return [[]];
        if (statement.startsWith("INSERT INTO sarki_telegram_updates")) {
            const id = String(params[0]);
            if (this.updates.has(id)) return [[]];
            this.updates.set(id, "processing");
            return [[{ update_id: id }]];
        }
        if (statement.startsWith("SELECT status FROM sarki_telegram_updates")) {
            const status = this.updates.get(String(params[0]));
            return [status ? [{ status }] : []];
        }
        if (statement.startsWith("UPDATE sarki_telegram_updates")) {
            this.updates.set(String(params[2]), params[0]);
            return [[]];
        }
        if (statement.includes("FROM sarki_telegram_accounts AS a") && statement.includes("WHERE a.telegram_user_id = ?")) {
            const account = this.accounts.get(String(params[0]));
            if (!account) return [[]];
            const user = this.usersById.get(account.user_id);
            return [[{ ...account, phone_e164: user?.phone_e164 }]];
        }
        if (statement.startsWith("SELECT telegram_user_id, user_id, email FROM sarki_telegram_accounts")) {
            const account = this.accounts.get(String(params[0]));
            return [account ? [{
                telegram_user_id: account.telegram_user_id,
                user_id: account.user_id,
                email: account.email,
            }] : []];
        }
        if (statement.startsWith("SELECT id FROM sarki_users WHERE phone_e164")) {
            const user = this.usersByPhone.get(String(params[0]));
            return [user ? [{ id: user.id }] : []];
        }
        if (statement.startsWith("SELECT telegram_user_id FROM sarki_telegram_accounts WHERE user_id")) {
            const account = [...this.accounts.values()].find((row) => row.user_id === params[0]);
            return [account ? [{ telegram_user_id: account.telegram_user_id }] : []];
        }
        if (statement.startsWith("INSERT INTO sarki_users")) {
            const user = { id: params[0], phone_e164: params[1] };
            this.usersByPhone.set(user.phone_e164, user);
            this.usersById.set(user.id, user);
            return [[]];
        }
        if (statement.startsWith("INSERT INTO sarki_wallets")) return [[]];
        if (statement.startsWith("INSERT INTO sarki_telegram_accounts")) {
            const account = {
                telegram_user_id: String(params[0]),
                user_id: params[1],
                full_name: params[2],
                email: params[3],
            };
            this.accounts.set(account.telegram_user_id, account);
            return [[]];
        }
        if (statement.startsWith("UPDATE sarki_telegram_accounts SET full_name")) {
            const account = this.accounts.get(String(params[1]));
            if (account) account.full_name = params[0];
            return [[]];
        }
        if (statement.startsWith("SELECT state, offer_id, recipient_phone_e164, idempotency_key, last_order_id FROM sarki_telegram_sessions")) {
            const session = this.sessions.get(String(params[0]));
            return [session ? [session] : []];
        }
        if (statement.startsWith("INSERT INTO sarki_telegram_sessions")) {
            this.sessions.set(String(params[0]), {
                state: params[1],
                offer_id: params[2],
                recipient_phone_e164: params[3],
                idempotency_key: params[4],
                last_order_id: params[5],
            });
            return [[]];
        }
        if (statement.startsWith("SELECT balance_kobo FROM sarki_wallets")) {
            return [[{ balance_kobo: "125000" }]];
        }
        throw new Error(`Unexpected test SQL: ${statement}`);
    }

    async getConnection() {
        return {
            execute: (sql, params) => this.execute(sql, params),
            beginTransaction: async () => {},
            commit: async () => {},
            rollback: async () => {},
            release: () => {},
        };
    }
}

function makeHarness({ account = null, purchaseDataBundle, env } = {}) {
    const pool = new MemoryPool(account);
    const requests = [];
    const virtualAccountCalls = [];
    const bot = createTelegramBot({
        getPool: () => pool,
        listDataPlans,
        listRecentDataOrders: async () => [],
        purchaseDataBundle: purchaseDataBundle || (async () => {
            throw new Error("Unexpected purchase in test.");
        }),
        listVirtualAccounts: async () => [],
        createVirtualAccounts: async (...args) => {
            virtualAccountCalls.push(args);
            return [];
        },
        normalizePhone: (value) => {
            const compact = String(value).replace(/[\s().-]/g, "");
            if (/^\+234[789]\d{9}$/.test(compact)) return compact;
            if (/^0[789]\d{9}$/.test(compact)) return `+234${compact.slice(1)}`;
            throw new Error("Enter a valid Nigerian mobile number.");
        },
        derivePasswordHash: async (password, salt) => {
            assert.ok(Buffer.isBuffer(password));
            return Buffer.concat([Buffer.from("test-hash"), salt]).subarray(0, 64);
        },
        env: env || {
            TELEGRAM_BOT_TOKEN: "test-bot-token",
            TELEGRAM_WEBHOOK_SECRET: "test-webhook-secret",
        },
        fetchImpl: async (url, init) => {
            requests.push({ url: String(url), payload: JSON.parse(init.body) });
            return new Response(JSON.stringify({ ok: true, result: { message_id: 55 } }), {
                status: 200,
                headers: { "Content-Type": "application/json" },
            });
        },
    });
    return { bot, pool, requests, virtualAccountCalls };
}

test("webhook secret comparison is exact and timing-safe", () => {
    assert.equal(telegramSecretMatches("secret-value", "secret-value"), true);
    assert.equal(telegramSecretMatches("wrong-value", "secret-value"), false);
    assert.equal(telegramSecretMatches("", "secret-value"), false);
    assert.equal(telegramSecretMatches("secret-value", ""), false);
});

test("invalid configured webhook secret falls back to a token-derived secret", () => {
    const token = "test-bot-token";
    const { bot } = makeHarness({
        env: {
            TELEGRAM_BOT_TOKEN: token,
            TELEGRAM_WEBHOOK_SECRET: "secret with invalid characters",
        },
    });
    const derived = createHmac("sha256", token)
        .update("sarkidata-telegram-webhook-v1")
        .digest("base64url");
    assert.equal(bot.isConfigured(), true);
    assert.equal(bot.isAuthorizedWebhook(derived), true);
    assert.equal(bot.isAuthorizedWebhook("secret with invalid characters"), false);
});

test("Telegram text helpers format prices and escape user-controlled markup", () => {
    assert.equal(formatNairaFromKobo("39000"), "₦390.00");
    assert.equal(formatNairaFromKobo("125045"), "₦1,250.45");
    assert.equal(escapeTelegramHtml("<b>Ada & 'Co'</b>"), "&lt;b&gt;Ada &amp; &#39;Co&#39;&lt;/b&gt;");
});

test("MTN 2GB plan uses the updated ₦890 price", () => {
    const plan = listDataPlans().find((candidate) => candidate.offerId === "mtn-2gb");
    assert.equal(plan?.amountKobo, "89000");
});

test("MTN 500MB plan uses the updated ₦299 price", () => {
    const plan = listDataPlans().find((candidate) => candidate.offerId === "mtn-500mb-sme-500");
    assert.equal(plan?.amountKobo, "29900");
});

test("unlinked /start asks for the sender's own phone and duplicate updates are ignored", async () => {
    const { bot, requests } = makeHarness();
    const update = {
        update_id: 1,
        message: {
            chat: { id: 70, type: "private" },
            from: { id: 70, first_name: "Ada" },
            text: "/start",
        },
    };

    assert.deepEqual(await bot.handleUpdate(update), { duplicate: false });
    assert.deepEqual(await bot.handleUpdate(update), { duplicate: true });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].payload.reply_markup.keyboard[0][0].request_contact, true);
    assert.match(requests[0].payload.text, /Welcome to SarkiData, Ada/);
});

test("contact from another Telegram user cannot link a Sarki wallet", async () => {
    const { bot, requests, virtualAccountCalls, pool } = makeHarness();
    await bot.handleUpdate({
        update_id: 2,
        message: {
            chat: { id: 70, type: "private" },
            from: { id: 70, first_name: "Ada" },
            contact: { user_id: 71, phone_number: "+2348012345678" },
        },
    });

    assert.equal(pool.accounts.size, 0);
    assert.equal(virtualAccountCalls.length, 0);
    assert.equal(requests[0].payload.reply_markup.keyboard[0][0].request_contact, true);
    assert.match(requests[0].payload.text, /own phone number/);
});

test("verified contact creates a wallet link and PayVessel receives a random Gmail address", async () => {
    const { bot, virtualAccountCalls, pool } = makeHarness();
    await bot.handleUpdate({
        update_id: 3,
        message: {
            chat: { id: 72, type: "private" },
            from: { id: 72, first_name: "John" },
            contact: { user_id: 72, phone_number: "+2348012345678" },
        },
    });

    const account = pool.accounts.get("72");
    assert.equal(account.full_name, "John Sarki");
    assert.equal(pool.usersById.get(account.user_id).phone_e164, "+2348012345678");
    assert.equal(virtualAccountCalls.length, 1);
    assert.equal(virtualAccountCalls[0][2], "John Sarki");
    assert.match(virtualAccountCalls[0][3], /^sarkidata\.tg\.[a-f0-9]{32}@gmail\.com$/);
});

test("bundle confirmation reuses wallet purchase logic and one idempotency key", async () => {
    const account = {
        telegram_user_id: "80",
        user_id: "00000000-0000-4000-8000-000000000080",
        phone_e164: "+2348012345678",
        full_name: "Ada Sarki",
    };
    const purchaseCalls = [];
    const { bot, requests, pool } = makeHarness({
        account,
        purchaseDataBundle: async (_pool, args) => {
            purchaseCalls.push(args);
            return {
                order: { id: "00000000-0000-4000-8000-000000000081", status: "successful" },
                balanceKobo: "86000",
                message: "Your MTN 1 GB data purchase was confirmed.",
            };
        },
    });
    const callback = (updateId, data) => ({
        update_id: updateId,
        callback_query: {
            id: `cb-${updateId}`,
            from: { id: 80 },
            data,
            message: { message_id: 10, chat: { id: 80, type: "private" } },
        },
    });

    await bot.handleUpdate(callback(10, "network:mtn"));
    await bot.handleUpdate(callback(11, "offer:mtn-1gb"));
    assert.match(requests.at(-1).payload.text, /₦450\.00/);
    await bot.handleUpdate({
        update_id: 12,
        message: {
            chat: { id: 80, type: "private" },
            from: { id: 80, first_name: "Ada" },
            text: "+2348012345678",
        },
    });
    await bot.handleUpdate(callback(13, "purchase:confirm"));
    await bot.handleUpdate(callback(14, "purchase:confirm"));

    assert.equal(purchaseCalls.length, 1);
    assert.equal(purchaseCalls[0].userId, account.user_id);
    assert.equal(purchaseCalls[0].phone, "+2348012345678");
    assert.match(purchaseCalls[0].idempotencyKey, /^[0-9a-f-]{36}$/i);
    assert.equal(pool.sessions.get("80").state, "idle");
    assert.equal(pool.sessions.get("80").last_order_id, "00000000-0000-4000-8000-000000000081");
    assert.match(requests.at(-3).payload.text, /Successful/);
    assert.match(requests.at(-1).payload.text, /confirmation has expired/);
});

test("unavailable bundles are omitted from the network menu", async () => {
    const account = {
        telegram_user_id: "90",
        user_id: "00000000-0000-4000-8000-000000000090",
        phone_e164: "+2348012345678",
        full_name: "Ada Sarki",
    };
    const { bot, requests } = makeHarness({ account });
    await bot.handleUpdate({
        update_id: 20,
        callback_query: {
            id: "cb-20",
            from: { id: 90 },
            data: "network:airtel",
            message: { message_id: 10, chat: { id: 90, type: "private" } },
        },
    });
    assert.doesNotMatch(requests.at(-1).payload.text, /Airtel 8 GB/);
    const buttonLabels = requests.at(-1).payload.reply_markup.inline_keyboard
        .flat()
        .map((button) => button.text)
        .join("\n");
    assert.match(buttonLabels, /Airtel 1 GB \(SOCIAL\)/);
    assert.doesNotMatch(buttonLabels, /Airtel 1 GB \(3 days\)/);
});

test("MTN TikTok bundle is featured first with its price in the menu", async () => {
    const account = {
        telegram_user_id: "91",
        user_id: "00000000-0000-4000-8000-000000000091",
        phone_e164: "+2348012345678",
        full_name: "Ada Sarki",
    };
    const { bot, requests } = makeHarness({ account });
    await bot.handleUpdate({
        update_id: 21,
        callback_query: {
            id: "cb-21",
            from: { id: 91 },
            data: "network:mtn",
            message: { message_id: 11, chat: { id: 91, type: "private" } },
        },
    });
    const menu = requests.at(-1).payload;
    const buttonLabels = menu.reply_markup.inline_keyboard
        .flat()
        .map((button) => button.text);
    assert.match(menu.text, /Featured TikTok bundle: 2GB for ₦650\.00/);
    assert.match(buttonLabels[0], /🔥 TikTok 2 GB · ₦650\.00/);
});
