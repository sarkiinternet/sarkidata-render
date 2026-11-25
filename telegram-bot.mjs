import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { DataSalesError } from "./data-sales.mjs";

const TELEGRAM_API_BASE = "https://api.telegram.org";
const UPDATE_LEASE_SECONDS = 90;
const UPDATE_RETENTION_DAYS = 30;
const USER_RATE_WINDOW_MS = 60_000;
const USER_RATE_LIMIT = 45;
const BOT_SESSION_MINUTES = 30;
const WEBHOOK_SECRET_PATTERN = /^[A-Za-z0-9_-]{1,256}$/;

export function telegramSecretMatches(received, expected) {
    if (typeof received !== "string" || !received || typeof expected !== "string" || !expected) {
        return false;
    }
    const receivedDigest = createHash("sha256").update(received).digest();
    const expectedDigest = createHash("sha256").update(expected).digest();
    return timingSafeEqual(receivedDigest, expectedDigest);
}

export function escapeTelegramHtml(value) {
    return String(value ?? "").replace(/[&<>"']/g, (character) => ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        "\"": "&quot;",
        "'": "&#39;",
    })[character]);
}

export function formatNairaFromKobo(value) {
    let kobo;
    try {
        kobo = BigInt(value);
    } catch {
        return "₦0.00";
    }
    const naira = kobo / 100n;
    const remainder = String(kobo % 100n).padStart(2, "0");
    return `₦${naira.toLocaleString("en-NG")}.${remainder}`;
}

function telegramProductName(value) {
    return String(value).replace(/Airtel 1 GB \(3 days\)/g, "Airtel 1 GB (SOCIAL)");
}

function cleanNamePart(value) {
    return String(value || "")
        .replace(/[\u0000-\u001f\u007f]/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 64);
}

function fullNameFromTelegram(from) {
    const firstName = cleanNamePart(from?.first_name) || "Sarki";
    const lastName = cleanNamePart(from?.last_name) || "Sarki";
    return `${firstName} ${lastName}`.slice(0, 128);
}

function generatedProviderEmail() {
    return `sarkidata.tg.${randomBytes(16).toString("hex")}@gmail.com`;
}

function inlineKeyboard(rows) {
    return { inline_keyboard: rows };
}

function homeKeyboard() {
    return inlineKeyboard([
        [
            { text: "Buy data", callback_data: "nav:buy" },
            { text: "Wallet balance", callback_data: "nav:balance" },
        ],
        [
            { text: "Fund wallet", callback_data: "nav:deposit" },
            { text: "Recent orders", callback_data: "nav:orders" },
        ],
    ]);
}

function phoneRequestKeyboard() {
    return {
        keyboard: [[{ text: "Share my phone number", request_contact: true }]],
        resize_keyboard: true,
        one_time_keyboard: true,
    };
}

function clearReplyKeyboard() {
    return { remove_keyboard: true };
}

function networkLabel(network) {
    return network === "airtel" ? "Airtel" : "MTN";
}

function statusDescription(status) {
    if (status === "successful") return "Successful";
    if (status === "failed") return "Failed — your wallet has been refunded.";
    if (status === "submitted") return "Submitted to the provider; delivery is not yet confirmed.";
    return "Pending provider confirmation. Your balance is held, so please don't submit the order again.";
}

export function createTelegramBot({
    getPool,
    listDataPlans,
    listRecentDataOrders,
    purchaseDataBundle,
    createVirtualAccounts,
    listVirtualAccounts,
    normalizePhone,
    derivePasswordHash,
    env = process.env,
    fetchImpl = globalThis.fetch,
}) {
    const rateLimits = new Map();
    let lastUpdateCleanupAt = 0;

    const botToken = () => env.TELEGRAM_BOT_TOKEN?.trim() || "";
    const webhookSecret = () => {
        const configured = env.TELEGRAM_WEBHOOK_SECRET?.trim() || "";
        if (WEBHOOK_SECRET_PATTERN.test(configured)) return configured;
        const token = botToken();
        return token
            ? createHmac("sha256", token)
                .update("sarkidata-telegram-webhook-v1")
                .digest("base64url")
            : "";
    };

    function isConfigured() {
        return Boolean(botToken() && webhookSecret());
    }

    function isAuthorizedWebhook(secret) {
        return telegramSecretMatches(secret, webhookSecret());
    }

    async function telegramApi(method, payload) {
        const token = botToken();
        if (!token) throw new Error("Telegram bot token is not configured.");
        if (typeof fetchImpl !== "function") throw new Error("Fetch is unavailable for Telegram requests.");

        let response;
        try {
            response = await fetchImpl(`${TELEGRAM_API_BASE}/bot${token}/${method}`, {
                method: "POST",
                redirect: "error",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(12_000),
            });
        } catch {
            throw new Error(`Telegram ${method} request failed.`);
        }

        let result;
        try {
            result = await response.json();
        } catch {
            throw new Error(`Telegram ${method} returned an unreadable response.`);
        }
        if (!response.ok || result?.ok !== true) {
            throw new Error(`Telegram ${method} was rejected (HTTP ${response.status}).`);
        }
        return result.result;
    }

    async function sendMessage(chatId, text, replyMarkup) {
        return telegramApi("sendMessage", {
            chat_id: String(chatId),
            text,
            parse_mode: "HTML",
            disable_web_page_preview: true,
            ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        });
    }

    async function editOrSend(chatId, messageId, text, replyMarkup) {
        if (messageId) {
            try {
                return await telegramApi("editMessageText", {
                    chat_id: String(chatId),
                    message_id: messageId,
                    text,
                    parse_mode: "HTML",
                    disable_web_page_preview: true,
                    ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
                });
            } catch {
                // A new message keeps navigation usable when Telegram no longer permits editing.
            }
        }
        return sendMessage(chatId, text, replyMarkup);
    }

    async function answerCallback(callbackId, text) {
        return telegramApi("answerCallbackQuery", {
            callback_query_id: callbackId,
            ...(text ? { text: String(text).slice(0, 180) } : {}),
        });
    }

    async function accountForTelegram(telegramId) {
        const [rows] = await getPool().execute(
            `SELECT a.telegram_user_id, a.user_id, a.full_name, a.email, u.phone_e164
             FROM sarki_telegram_accounts AS a
             JOIN sarki_users AS u ON u.id = a.user_id
             WHERE a.telegram_user_id = ?
             LIMIT 1`,
            [String(telegramId)],
        );
        return rows[0] || null;
    }

    async function accountById(userId) {
        const [rows] = await getPool().execute(
            `SELECT a.telegram_user_id, a.user_id, a.full_name, a.email, u.phone_e164
             FROM sarki_telegram_accounts AS a
             JOIN sarki_users AS u ON u.id = a.user_id
             WHERE a.user_id = ?
             LIMIT 1`,
            [userId],
        );
        return rows[0] || null;
    }

    function takeUserRateLimit(telegramId) {
        const now = Date.now();
        const key = String(telegramId);
        const entry = rateLimits.get(key);
        if (!entry || now - entry.startedAt >= USER_RATE_WINDOW_MS) {
            rateLimits.set(key, { startedAt: now, count: 1 });
            return true;
        }
        if (entry.count >= USER_RATE_LIMIT) return false;
        entry.count += 1;
        if (rateLimits.size > 5000) {
            for (const [id, value] of rateLimits) {
                if (now - value.startedAt >= USER_RATE_WINDOW_MS) rateLimits.delete(id);
            }
        }
        return true;
    }

    async function claimUpdate(updateId) {
        const pool = getPool();
        const [claimed] = await pool.execute(
            `INSERT INTO sarki_telegram_updates (update_id, status, lease_until)
             VALUES (?, 'processing', CURRENT_TIMESTAMP + INTERVAL '${UPDATE_LEASE_SECONDS} seconds')
             ON CONFLICT (update_id) DO UPDATE SET
                 status = 'processing',
                 lease_until = EXCLUDED.lease_until,
                 updated_at = CURRENT_TIMESTAMP
             WHERE sarki_telegram_updates.status = 'failed'
                OR (
                    sarki_telegram_updates.status = 'processing'
                    AND sarki_telegram_updates.lease_until < CURRENT_TIMESTAMP
                )
             RETURNING update_id`,
            [updateId],
        );
        if (claimed.length) return "claimed";

        const [rows] = await pool.execute(
            "SELECT status FROM sarki_telegram_updates WHERE update_id = ? LIMIT 1",
            [updateId],
        );
        return rows[0]?.status === "processed" ? "processed" : "busy";
    }

    async function setUpdateStatus(updateId, status) {
        await getPool().execute(
            `UPDATE sarki_telegram_updates
             SET status = ?, lease_until = NULL,
                 processed_at = CASE WHEN ? = 'processed' THEN CURRENT_TIMESTAMP ELSE processed_at END,
                 updated_at = CURRENT_TIMESTAMP
             WHERE update_id = ?`,
            [status, status, updateId],
        );
    }

    async function cleanOldUpdates() {
        const now = Date.now();
        if (now - lastUpdateCleanupAt < 24 * 60 * 60 * 1000) return;
        lastUpdateCleanupAt = now;
        await getPool().execute(
            `DELETE FROM sarki_telegram_updates
             WHERE status = 'processed'
               AND processed_at < CURRENT_TIMESTAMP - INTERVAL '${UPDATE_RETENTION_DAYS} days'`,
        );
    }

    async function linkOrCreateAccount(from, phone) {
        const telegramId = String(from.id);
        const fullName = fullNameFromTelegram(from);
        const email = generatedProviderEmail();
        const connection = await getPool().getConnection();
        let transactionOpen = false;

        try {
            await connection.beginTransaction();
            transactionOpen = true;

            const [existingLinkRows] = await connection.execute(
                `SELECT telegram_user_id, user_id, email
                 FROM sarki_telegram_accounts
                 WHERE telegram_user_id = ?
                 LIMIT 1
                 FOR UPDATE`,
                [telegramId],
            );
            if (existingLinkRows[0]) {
                await connection.execute(
                    `UPDATE sarki_telegram_accounts
                     SET full_name = ?, updated_at = CURRENT_TIMESTAMP
                     WHERE telegram_user_id = ?`,
                    [fullName, telegramId],
                );
                await connection.commit();
                transactionOpen = false;
                return await accountForTelegram(telegramId);
            }

            const [userRows] = await connection.execute(
                `SELECT id
                 FROM sarki_users
                 WHERE phone_e164 = ?
                 LIMIT 1
                 FOR UPDATE`,
                [phone],
            );
            let userId = userRows[0]?.id;

            if (userId) {
                const [linkedRows] = await connection.execute(
                    `SELECT telegram_user_id
                     FROM sarki_telegram_accounts
                     WHERE user_id = ?
                     LIMIT 1
                     FOR UPDATE`,
                    [userId],
                );
                if (linkedRows[0]) {
                    throw new Error("This Sarki account is already connected to a Telegram profile.");
                }
            } else {
                userId = randomUUID();
                const salt = randomBytes(16);
                const inaccessiblePassword = randomBytes(32);
                const passwordHash = await derivePasswordHash(inaccessiblePassword, salt);
                await connection.execute(
                    `INSERT INTO sarki_users (id, phone_e164, password_salt, password_hash)
                     VALUES (?, ?, ?, ?)`,
                    [userId, phone, salt, passwordHash],
                );
                await connection.execute(
                    "INSERT INTO sarki_wallets (user_id) VALUES (?)",
                    [userId],
                );
            }

            await connection.execute(
                `INSERT INTO sarki_telegram_accounts
                    (telegram_user_id, user_id, full_name, email)
                 VALUES (?, ?, ?, ?)`,
                [telegramId, userId, fullName, email],
            );
            await connection.commit();
            transactionOpen = false;
            return await accountForTelegram(telegramId);
        } catch (error) {
            if (transactionOpen) await connection.rollback().catch(() => {});
            if (error.code === "ER_DUP_ENTRY") {
                const linkedAccount = await accountForTelegram(telegramId);
                if (linkedAccount) return linkedAccount;
            }
            throw error;
        } finally {
            connection.release();
        }
    }

    async function ensureVirtualAccount(account) {
        let accounts = await listVirtualAccounts(account.user_id);
        if (!accounts.length) {
            accounts = await createVirtualAccounts(
                account.user_id,
                account.phone_e164,
                account.full_name,
                account.email,
            );
        }
        return accounts;
    }

    async function showPhonePrompt(chatId, from) {
        const name = escapeTelegramHtml(cleanNamePart(from?.first_name) || "there");
        return sendMessage(
            chatId,
            `<b>Welcome to SarkiData, ${name}.</b>\n\nShare your own phone number to connect your Sarki wallet. We’ll match your existing account or create one for you.`,
            phoneRequestKeyboard(),
        );
    }

    async function showHome(chatId, messageId) {
        return editOrSend(
            chatId,
            messageId,
            "<b>SarkiData</b>\nYour wallet and data bundles, in one place.",
            homeKeyboard(),
        );
    }

    async function showBalance(chatId, account, messageId) {
        const [rows] = await getPool().execute(
            "SELECT balance_kobo FROM sarki_wallets WHERE user_id = ? LIMIT 1",
            [account.user_id],
        );
        if (!rows[0]) throw new Error("Sarki wallet is unavailable.");
        return editOrSend(
            chatId,
            messageId,
            `<b>Your Sarki wallet</b>\nAvailable balance: <b>${formatNairaFromKobo(rows[0].balance_kobo)}</b>`,
            inlineKeyboard([[{ text: "Back to menu", callback_data: "nav:home" }]]),
        );
    }

    async function showDeposit(chatId, account, messageId) {
        const accounts = await ensureVirtualAccount(account);
        if (!accounts.length) {
            return editOrSend(
                chatId,
                messageId,
                "<b>Funding account unavailable</b>\nWe couldn't retrieve your 9PSB account right now. Your wallet is safe; try again shortly.",
                inlineKeyboard([
                    [{ text: "Try again", callback_data: "nav:deposit" }],
                    [{ text: "Back to menu", callback_data: "nav:home" }],
                ]),
            );
        }
        const accountText = accounts.map((item) =>
            `<b>${escapeTelegramHtml(item.bankName)}</b>\nAccount name: ${escapeTelegramHtml(item.accountName)}\nAccount number: <code>${escapeTelegramHtml(item.accountNumber)}</code>`,
        ).join("\n\n");
        return editOrSend(
            chatId,
            messageId,
            `<b>Fund your Sarki wallet</b>\nTransfer to your permanent account. PayVessel will credit your wallet after confirming the deposit.\n\n${accountText}`,
            inlineKeyboard([[{ text: "Back to menu", callback_data: "nav:home" }]]),
        );
    }

    async function showNetworkPicker(chatId, messageId) {
        return editOrSend(
            chatId,
            messageId,
            "<b>Choose a network</b>\nSelect the network for your data bundle.",
            inlineKeyboard([
                [
                    { text: "MTN", callback_data: "network:mtn" },
                    { text: "Airtel", callback_data: "network:airtel" },
                ],
                [{ text: "Back to menu", callback_data: "nav:home" }],
            ]),
        );
    }

    async function showPlans(chatId, messageId, network) {
        const plans = listDataPlans().filter((plan) => plan.network === network && plan.available);
        plans.sort((left, right) => Number(right.special === true) - Number(left.special === true));
        const buttons = plans.map((plan) => [{
            text: `${plan.special ? "🔥 " : ""}${telegramProductName(plan.name)} · ${formatNairaFromKobo(plan.amountKobo)}`,
            callback_data: `offer:${plan.offerId}`,
        }]);
        buttons.push([{ text: "Choose another network", callback_data: "nav:buy" }]);
        const featuredPlan = plans.find((plan) => plan.special);
        const featuredCopy = featuredPlan
            ? `\n🔥 Featured TikTok bundle: ${featuredPlan.size} for ${formatNairaFromKobo(featuredPlan.amountKobo)}.`
            : "";
        return editOrSend(
            chatId,
            messageId,
            `<b>${networkLabel(network)} bundles</b>${featuredCopy}\nChoose an available bundle below.`,
            inlineKeyboard(buttons),
        );
    }

    async function showOrders(chatId, account, messageId) {
        const orders = await listRecentDataOrders(getPool(), account.user_id);
        if (!orders.length) {
            return editOrSend(
                chatId,
                messageId,
                "<b>Recent orders</b>\nNo data purchases yet.",
                inlineKeyboard([[{ text: "Back to menu", callback_data: "nav:home" }]]),
            );
        }
        const summary = orders.slice(0, 5).map((order) =>
            `• <b>${escapeTelegramHtml(telegramProductName(order.product))}</b> — ${escapeTelegramHtml(statusDescription(order.status))}\n  ${formatNairaFromKobo(order.amountKobo)} · ${escapeTelegramHtml(order.recipient)}`,
        ).join("\n");
        return editOrSend(
            chatId,
            messageId,
            `<b>Recent orders</b>\n${summary}\n\nPending orders are checked with the provider; don't place a duplicate order while one is awaiting confirmation.`,
            inlineKeyboard([
                [{ text: "Check again", callback_data: "nav:orders" }],
                [{ text: "Back to menu", callback_data: "nav:home" }],
            ]),
        );
    }

    async function setPurchaseSession(telegramId, {
        state,
        offerId = null,
        phone = null,
        idempotencyKey = null,
        lastOrderId = null,
    }) {
        await getPool().execute(
            `INSERT INTO sarki_telegram_sessions
                (telegram_user_id, state, offer_id, recipient_phone_e164, idempotency_key, last_order_id, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
             ON CONFLICT (telegram_user_id) DO UPDATE SET
                 state = EXCLUDED.state,
                 offer_id = EXCLUDED.offer_id,
                 recipient_phone_e164 = EXCLUDED.recipient_phone_e164,
                 idempotency_key = EXCLUDED.idempotency_key,
                 last_order_id = EXCLUDED.last_order_id,
                 updated_at = CURRENT_TIMESTAMP`,
            [String(telegramId), state, offerId, phone, idempotencyKey, lastOrderId],
        );
    }

    async function purchaseSession(telegramId) {
        const [rows] = await getPool().execute(
            `SELECT state, offer_id, recipient_phone_e164, idempotency_key, last_order_id
             FROM sarki_telegram_sessions
             WHERE telegram_user_id = ?
               AND updated_at >= CURRENT_TIMESTAMP - INTERVAL '${BOT_SESSION_MINUTES} minutes'
             LIMIT 1`,
            [String(telegramId)],
        );
        return rows[0] || null;
    }

    async function promptForRecipient(chatId, telegramId, plan, messageId) {
        const idempotencyKey = randomUUID();
        await setPurchaseSession(telegramId, {
            state: "awaiting_recipient",
            offerId: plan.offerId,
            idempotencyKey,
        });
        return editOrSend(
            chatId,
            messageId,
            `<b>${escapeTelegramHtml(telegramProductName(plan.name))}</b> · ${formatNairaFromKobo(plan.amountKobo)}\n\nSend the Nigerian number that should receive this bundle.`,
            inlineKeyboard([[{ text: "Cancel", callback_data: "purchase:cancel" }]]),
        );
    }

    async function handleContact(message) {
        const from = message.from;
        const chatId = message.chat.id;
        const contact = message.contact;
        if (!contact?.user_id || String(contact.user_id) !== String(from.id)) {
            return sendMessage(
                chatId,
                "Please use the button to share your own phone number. A different contact can't be used to connect a wallet.",
                phoneRequestKeyboard(),
            );
        }

        let phone;
        try {
            phone = normalizePhone(contact.phone_number);
        } catch (error) {
            return sendMessage(
                chatId,
                escapeTelegramHtml(error.message || "That phone number could not be verified. Try sharing it again."),
                phoneRequestKeyboard(),
            );
        }

        let account;
        try {
            account = await linkOrCreateAccount(from, phone);
        } catch (error) {
            const messageText = error.message === "This Sarki account is already connected to a Telegram profile."
                ? "This Sarki account is already connected to another Telegram profile. Contact Sarki support if you believe this is a mistake."
                : "We couldn't connect your wallet right now. Please try again shortly.";
            return sendMessage(chatId, escapeTelegramHtml(messageText), phoneRequestKeyboard());
        }

        await ensureVirtualAccount(account);
        await sendMessage(
            chatId,
            `<b>Your Sarki wallet is connected.</b>\nYou can now check your balance, fund your wallet, and buy data here.`,
            clearReplyKeyboard(),
        );
        return showHome(chatId);
    }

    async function handleTextMessage(message) {
        const chatId = message.chat.id;
        const from = message.from;
        const text = typeof message.text === "string" ? message.text.trim() : "";
        const command = text.split(/\s+/)[0]?.split("@")[0]?.toLowerCase();

        if (message.contact) return handleContact(message);
        if (command === "/start" || command === "/help") {
            const account = await accountForTelegram(from.id);
            if (!account) return showPhonePrompt(chatId, from);
            return showHome(chatId);
        }

        const account = await accountForTelegram(from.id);
        if (!account) return showPhonePrompt(chatId, from);

        if (command === "/balance") return showBalance(chatId, account);
        if (command === "/deposit") return showDeposit(chatId, account);
        if (command === "/buy") return showNetworkPicker(chatId);
        if (command === "/orders") return showOrders(chatId, account);
        if (command === "/cancel") {
            await setPurchaseSession(from.id, { state: "idle" });
            return sendMessage(chatId, "Purchase cancelled.", homeKeyboard());
        }

        const session = await purchaseSession(from.id);
        if (session?.state === "awaiting_recipient") {
            let phone;
            try {
                phone = normalizePhone(text);
                if (!phone.startsWith("+234")) {
                    throw new Error("Use a Nigerian mobile number for data delivery.");
                }
            } catch (error) {
                return sendMessage(chatId, escapeTelegramHtml(error.message || "Enter a valid Nigerian mobile number."));
            }

            const plan = listDataPlans().find((candidate) => candidate.offerId === session.offer_id && candidate.available);
            if (!plan) {
                await setPurchaseSession(from.id, { state: "idle" });
                return sendMessage(chatId, "That bundle is no longer available. Choose another plan.", homeKeyboard());
            }
            await setPurchaseSession(from.id, {
                state: "awaiting_confirmation",
                offerId: plan.offerId,
                phone,
                idempotencyKey: session.idempotency_key,
            });
            return sendMessage(
                chatId,
                `<b>Review your order</b>\n${escapeTelegramHtml(telegramProductName(plan.name))}\nRecipient: <code>${escapeTelegramHtml(phone)}</code>\nTotal: <b>${formatNairaFromKobo(plan.amountKobo)}</b>\n\nYour Sarki wallet will be charged only after you confirm.`,
                inlineKeyboard([[
                    { text: "Confirm purchase", callback_data: "purchase:confirm" },
                    { text: "Cancel", callback_data: "purchase:cancel" },
                ]]),
            );
        }
        if (session?.state === "awaiting_confirmation") {
            return sendMessage(chatId, "Please confirm or cancel the order using the buttons above.");
        }
        return showHome(chatId);
    }

    async function handleCallback(callback) {
        const chat = callback.message?.chat;
        if (!chat || chat.type !== "private") {
            await answerCallback(callback.id, "Open the bot in a private chat to continue.");
            return;
        }
        const telegramId = String(callback.from.id);
        const account = await accountForTelegram(telegramId);
        if (!account) {
            await answerCallback(callback.id, "Share your phone number to connect your wallet.");
            return showPhonePrompt(chat.id, callback.from);
        }

        const data = typeof callback.data === "string" ? callback.data : "";
        await answerCallback(callback.id);
        const messageId = callback.message.message_id;

        if (data === "nav:home") return showHome(chat.id, messageId);
        if (data === "nav:balance") return showBalance(chat.id, account, messageId);
        if (data === "nav:deposit") return showDeposit(chat.id, account, messageId);
        if (data === "nav:buy") return showNetworkPicker(chat.id, messageId);
        if (data === "nav:orders") return showOrders(chat.id, account, messageId);
        if (data === "network:mtn" || data === "network:airtel") {
            return showPlans(chat.id, messageId, data.slice("network:".length));
        }
        if (data.startsWith("offer:")) {
            const offerId = data.slice("offer:".length);
            const plan = listDataPlans().find((candidate) => candidate.offerId === offerId && candidate.available);
            if (!plan) {
                return editOrSend(
                    chat.id,
                    messageId,
                    "That bundle is unavailable. Choose an available plan.",
                    inlineKeyboard([[{ text: "Choose a bundle", callback_data: "nav:buy" }]]),
                );
            }
            return promptForRecipient(chat.id, telegramId, plan, messageId);
        }
        if (data === "purchase:cancel") {
            await setPurchaseSession(telegramId, { state: "idle" });
            return editOrSend(
                chat.id,
                messageId,
                "Purchase cancelled.",
                inlineKeyboard([[{ text: "Back to menu", callback_data: "nav:home" }]]),
            );
        }
        if (data === "purchase:confirm") {
            const session = await purchaseSession(telegramId);
            if (
                session?.state !== "awaiting_confirmation"
                || !session.offer_id
                || !session.recipient_phone_e164
                || !session.idempotency_key
            ) {
                return editOrSend(
                    chat.id,
                    messageId,
                    "This purchase confirmation has expired. Choose the bundle again to start a new order.",
                    inlineKeyboard([[{ text: "Choose a bundle", callback_data: "nav:buy" }]]),
                );
            }
            try {
                const result = await purchaseDataBundle(getPool(), {
                    userId: account.user_id,
                    phone: session.recipient_phone_e164,
                    idempotencyKey: session.idempotency_key,
                    offerId: session.offer_id,
                });
                await setPurchaseSession(telegramId, {
                    state: "idle",
                    lastOrderId: result.order?.id || null,
                });
                return editOrSend(
                    chat.id,
                    messageId,
                    `<b>${escapeTelegramHtml(statusDescription(result.order.status))}</b>\n${escapeTelegramHtml(telegramProductName(result.message))}\nWallet balance: <b>${formatNairaFromKobo(result.balanceKobo)}</b>`,
                    inlineKeyboard([
                        [{ text: "Check recent orders", callback_data: "nav:orders" }],
                        [{ text: "Back to menu", callback_data: "nav:home" }],
                    ]),
                );
            } catch (error) {
                if (error instanceof DataSalesError) {
                    return editOrSend(
                        chat.id,
                        messageId,
                        escapeTelegramHtml(error.message),
                        inlineKeyboard([
                            [{ text: "Fund wallet", callback_data: "nav:deposit" }],
                            [{ text: "Cancel", callback_data: "purchase:cancel" }],
                        ]),
                    );
                }
                throw error;
            }
        }
        return editOrSend(
            chat.id,
            messageId,
            "I couldn't recognize that button. Please choose an option below.",
            homeKeyboard(),
        );
    }

    async function dispatch(update) {
        if (update.message?.chat?.type === "private" && update.message.from?.id !== undefined) {
            if (!takeUserRateLimit(update.message.from.id)) {
                return sendMessage(update.message.chat.id, "Too many requests. Please wait a moment and try again.");
            }
            return handleTextMessage(update.message);
        }
        if (update.callback_query?.from?.id !== undefined) {
            if (!takeUserRateLimit(update.callback_query.from.id)) {
                return answerCallback(update.callback_query.id, "Please wait a moment before trying again.");
            }
            return handleCallback(update.callback_query);
        }
    }

    async function handleUpdate(update) {
        if (!update || typeof update !== "object" || Array.isArray(update)) {
            throw new Error("Invalid Telegram update.");
        }
        if (!isConfigured()) throw new Error("Telegram bot credentials are not configured.");
        if (!Number.isSafeInteger(update.update_id) || update.update_id < 0) {
            throw new Error("Telegram update id is invalid.");
        }

        const updateId = String(update.update_id);
        await cleanOldUpdates();
        const claim = await claimUpdate(updateId);
        if (claim === "processed") return { duplicate: true };
        if (claim === "busy") throw new Error("Telegram update is already being processed.");

        try {
            await dispatch(update);
            await setUpdateStatus(updateId, "processed");
            return { duplicate: false };
        } catch (error) {
            await setUpdateStatus(updateId, "failed").catch(() => {});
            throw error;
        }
    }

    return {
        isConfigured,
        isAuthorizedWebhook,
        handleUpdate,
    };
}
