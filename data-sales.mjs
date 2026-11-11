import { randomUUID } from "node:crypto";

export const DATA_OFFERS = Object.freeze({
    "mtn-500mb-sme-500": Object.freeze({
        network: 1,
        plan: 748,
        amountKobo: 29000,
        profitKobo: 3000,
        name: "MTN 500 MB SME",
        size: "500MB",
    }),
    "mtn-200mb-sme-746": Object.freeze({
        network: 1,
        plan: 746,
        amountKobo: 18000,
        profitKobo: 4000,
        name: "MTN 200 MB SME",
        size: "200MB",
    }),
    "mtn-1gb": Object.freeze({
        network: 1,
        plan: 585,
        amountKobo: 39000,
        profitKobo: 2000,
        name: "MTN 1 GB",
        size: "1GB",
    }),
    "mtn-2gb": Object.freeze({
        network: 1,
        plan: 573,
        amountKobo: 88000,
        profitKobo: 10000,
        name: "MTN 2 GB",
        size: "2GB",
    }),
    "mtn-3gb": Object.freeze({
        network: 1,
        plan: 572,
        amountKobo: 125000,
        profitKobo: 15000,
        name: "MTN 3 GB",
        size: "3GB",
    }),
    "mtn-10gb": Object.freeze({
        network: 1,
        plan: 652,
        amountKobo: 340000,
        profitKobo: 50000,
        name: "MTN 10 GB",
        size: "10GB",
    }),
    "mtn-tiktok-2gb": Object.freeze({
        network: 1,
        plan: 609,
        amountKobo: 65000,
        profitKobo: 26200,
        name: "TikTok 2 GB",
        size: "2GB",
        special: true,
    }),
    "airtel-300mb-sme-561": Object.freeze({ network: 4, plan: 561, amountKobo: 19000, profitKobo: 8500, name: "Airtel 300 MB SME", size: "300MB" }),
    "airtel-600mb-sme-559": Object.freeze({ network: 4, plan: 559, amountKobo: 26000, profitKobo: 5500, name: "Airtel 600 MB SME", size: "600MB" }),
    "airtel-1gb-3days-484": Object.freeze({ network: 4, plan: 484, amountKobo: 35000, profitKobo: 5800, name: "Airtel 1 GB (3 days)", size: "1GB · SOCIAL" }),
    "airtel-2gb-597": Object.freeze({ network: 4, plan: 597, amountKobo: 71000, profitKobo: 14000, name: "Airtel 2 GB", size: "2GB" }),
    "airtel-3gb-553": Object.freeze({ network: 4, plan: 553, amountKobo: 110000, profitKobo: 36900, name: "Airtel 3 GB", size: "3GB" }),
    "airtel-6-5gb-681": Object.freeze({ network: 4, plan: 681, amountKobo: 151000, profitKobo: 46000, name: "Airtel 6.5 GB", size: "6.5GB" }),
    "airtel-8gb-603": Object.freeze({ network: 4, plan: 603, amountKobo: 300000, available: false, name: "Airtel 8 GB", size: "8GB" }),
});

const ALRAHUZ_DATA_URL = "https://alrahuzdata.com.ng/api/data/";
const PROVIDER_TIMEOUT_MS = 60000;
const PROVIDER_STATUS_TIMEOUT_MS = 8000;
const PROVIDER_TRANSACTIONS_CACHE_MS = 30000;
const ORDER_RECONCILIATION_INTERVAL_MS = 30000;
const PROVIDER_MATCH_WINDOW_MS = 5 * 60 * 1000;
const PROVIDER_MAX_TRANSACTION_PAGES = 30;
const IDEMPOTENCY_KEY_PATTERN =
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

let providerTransactionsCache = { expiresAt: 0, rows: [] };
let providerTransactionsRequest = null;
const orderReconciliationInFlight = new Set();
const lastOrderReconciliationAt = new Map();

export class DataSalesError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
        this.expose = status < 500;
    }
}

export function listDataPlans() {
    return Object.entries(DATA_OFFERS).map(([offerId, offer]) => ({
        offerId,
        network: offer.network === 4 ? "airtel" : "mtn",
        name: offer.name,
        size: offer.size,
        amountKobo: String(offer.amountKobo),
        available: offer.available !== false,
        ...(offer.special ? { special: true } : {}),
    }));
}

function providerPhoneNumber(e164) {
    if (!e164.startsWith("+234")) {
        throw new DataSalesError(400, "Data purchases require a Nigerian phone number.");
    }
    return `0${e164.slice(4)}`;
}

function parseProviderBody(text) {
    if (!text.trim()) return null;
    try {
        return JSON.parse(text);
    } catch {
        return text.trim().slice(0, 200);
    }
}

function providerReference(payload) {
    if (!payload || typeof payload !== "object") return null;
    const reference = payload.reference
        ?? payload.Reference
        ?? payload.request_id
        ?? payload.transaction_id
        ?? payload.transactionId
        ?? payload.id;
    if (typeof reference !== "string" && typeof reference !== "number") return null;
    const safeReference = String(reference).trim();
    return /^[A-Za-z0-9._:-]{1,128}$/.test(safeReference) ? safeReference : null;
}

function providerOutcome(response, payload) {
    const successFlag = payload && typeof payload === "object"
        ? payload.success ?? payload.Success
        : undefined;
    const statusValue = payload && typeof payload === "object"
        ? payload.status ?? payload.Status ?? payload.state ?? payload.State
        : payload;
    const normalizedStatus = typeof statusValue === "string"
        ? statusValue.trim().toLowerCase()
        : "";

    const isExplicitFailure = (
        successFlag === false
        || ["false", "0", "no"].includes(String(successFlag).toLowerCase())
        || ["failed", "failure", "rejected", "error", "unsuccessful", "cancelled", "canceled", "declined"].includes(normalizedStatus)
    );
    if (isExplicitFailure || (response.status >= 400 && response.status < 500)) {
        return "failed";
    }

    if (["pending", "processing", "queued", "initiated", "in progress", "in_progress"].includes(normalizedStatus)) {
        return "pending";
    }

    if (
        successFlag === true
        || ["true", "1", "yes"].includes(String(successFlag).toLowerCase())
        || ["success", "successful", "completed", "delivered"].includes(normalizedStatus)
    ) {
        return "successful";
    }

    if (response.ok) return "submitted";
    return "pending";
}

async function fetchProviderJson(url, token) {
    const response = await fetch(url, {
        method: "GET",
        redirect: "error",
        signal: AbortSignal.timeout(PROVIDER_STATUS_TIMEOUT_MS),
        headers: {
            Authorization: `Token ${token}`,
            Accept: "application/json",
        },
    });
    const bodyText = await response.text();
    return { response, payload: parseProviderBody(bodyText) };
}

async function getProviderDataTransactions(token) {
    if (providerTransactionsCache.expiresAt > Date.now()) {
        return providerTransactionsCache.rows;
    }
    if (providerTransactionsRequest) return providerTransactionsRequest;

    providerTransactionsRequest = (async () => {
        const transactions = [];
        let nextUrl = ALRAHUZ_DATA_URL;
        let pageCount = 0;

        while (nextUrl) {
            if (pageCount >= PROVIDER_MAX_TRANSACTION_PAGES) {
                throw new Error("Alrahuz transaction list exceeded the reconciliation page limit.");
            }
            const pageUrl = new URL(nextUrl);
            if (
                pageUrl.protocol !== "https:"
                || pageUrl.hostname !== "alrahuzdata.com.ng"
                || !pageUrl.pathname.startsWith("/api/data/")
            ) {
                throw new Error("Alrahuz returned an unexpected transaction page URL.");
            }

            const { response, payload } = await fetchProviderJson(pageUrl.toString(), token);
            if (!response.ok) {
                throw new Error(`Alrahuz transaction list returned HTTP ${response.status}.`);
            }

            const pageRows = Array.isArray(payload)
                ? payload
                : payload && typeof payload === "object" && Array.isArray(payload.results)
                    ? payload.results
                    : null;
            if (!pageRows) {
                throw new Error("Alrahuz transaction list returned an unexpected response.");
            }
            transactions.push(...pageRows);
            pageCount += 1;

            const next = payload && typeof payload === "object" && !Array.isArray(payload)
                ? payload.next
                : null;
            nextUrl = typeof next === "string" && next.trim()
                ? new URL(next, pageUrl).toString()
                : null;
        }

        providerTransactionsCache = {
            expiresAt: Date.now() + PROVIDER_TRANSACTIONS_CACHE_MS,
            rows: transactions,
        };
        return transactions;
    })();

    try {
        return await providerTransactionsRequest;
    } finally {
        providerTransactionsRequest = null;
    }
}

function normalizedProviderPhone(value) {
    const digits = String(value || "").replace(/\D/g, "");
    if (digits.startsWith("234")) return `0${digits.slice(3)}`;
    if (digits.length === 10) return `0${digits}`;
    return digits;
}

function providerTransactionTime(value) {
    const timestamp = String(value || "").trim();
    if (!timestamp) return Number.NaN;
    const hasTimezone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(timestamp);
    // Alrahuz's transaction list returns local Lagos timestamps without an offset.
    return Date.parse(hasTimezone ? timestamp : `${timestamp}+01:00`);
}

function matchingProviderTransactions(order, transactions) {
    const phone = normalizedProviderPhone(providerPhoneNumber(order.recipient_phone_e164));
    const createdAt = new Date(order.created_at).getTime();
    if (!phone || !Number.isFinite(createdAt)) return [];

    return transactions.filter((transaction) => {
        if (!transaction || typeof transaction !== "object") return false;
        if (normalizedProviderPhone(transaction.mobile_number) !== phone) return false;
        if (Number(transaction.network) !== Number(order.network_id)) return false;
        if (Number(transaction.plan) !== Number(order.plan_id)) return false;
        const transactionTime = providerTransactionTime(transaction.create_date);
        return Number.isFinite(transactionTime)
            && Math.abs(transactionTime - createdAt) <= PROVIDER_MATCH_WINDOW_MS;
    });
}

async function reconcilePendingDataOrder(pool, order, token) {
    let providerId = /^\d{1,20}$/.test(String(order.provider_reference || ""))
        ? String(order.provider_reference)
        : null;

    if (!providerId) {
        const transactions = await getProviderDataTransactions(token);
        const matches = matchingProviderTransactions(order, transactions);
        if (matches.length !== 1 || !/^\d{1,20}$/.test(String(matches[0]?.id ?? ""))) {
            return;
        }
        providerId = String(matches[0].id);
    }

    const { response, payload } = await fetchProviderJson(
        `${ALRAHUZ_DATA_URL}${encodeURIComponent(providerId)}`,
        token,
    );
    if (!response.ok) return;

    const outcome = providerOutcome(response, payload);
    if (outcome !== "successful" && outcome !== "failed") return;
    await updateOrderStatus(pool, order.id, outcome, providerId);
}

function queuePendingOrderReconciliation(pool, order) {
    const token = process.env.ALRAHUZ_API_TOKEN?.trim();
    if (!token) return;

    const orderId = String(order.id);
    const now = Date.now();
    if (orderReconciliationInFlight.has(orderId)) return;
    if (now - (lastOrderReconciliationAt.get(orderId) || 0) < ORDER_RECONCILIATION_INTERVAL_MS) return;
    lastOrderReconciliationAt.set(orderId, now);
    if (lastOrderReconciliationAt.size > 2000) lastOrderReconciliationAt.clear();
    orderReconciliationInFlight.add(orderId);

    void reconcilePendingDataOrder(pool, order, token)
        .catch((error) => {
            const reason = error instanceof Error ? error.message.slice(0, 160) : "Unknown provider error.";
            console.warn("[Alrahuz reconciliation] Status check failed; the order remains unresolved.", reason);
        })
        .finally(() => {
            orderReconciliationInFlight.delete(orderId);
        });
}

function orderMessage(status, product) {
    if (status === "successful") return `Your ${product} data purchase was confirmed.`;
    if (status === "submitted") return `The provider accepted your ${product} order. If the bundle does not arrive, check the provider portal before retrying.`;
    if (status === "failed") return "This bundle isn't available for you right now. Please try another bundle.";
    return "The provider response is not yet confirmed. Your balance is held to prevent a duplicate purchase.";
}

function serializeOrder(row) {
    const offer = Object.values(DATA_OFFERS).find((candidate) => candidate.plan === Number(row.plan_id));
    return {
        id: row.id,
        product: offer?.name || "data bundle",
        recipient: row.recipient_phone_e164,
        amountKobo: String(row.amount_kobo),
        status: row.status,
        idempotencyKey: row.idempotency_key,
        providerReference: row.provider_reference || null,
        createdAt: row.created_at instanceof Date
            ? row.created_at.toISOString()
            : String(row.created_at),
    };
}

async function createOrderAndDebit(pool, { userId, phone, idempotencyKey, portedNumber, offer }) {
    const connection = await pool.getConnection();
    let transactionOpen = false;

    try {
        await connection.beginTransaction();
        transactionOpen = true;

        const [walletRows] = await connection.execute(
            "SELECT balance_kobo FROM sarki_wallets WHERE user_id = ? FOR UPDATE",
            [userId],
        );
        const wallet = walletRows[0];
        if (!wallet) throw new DataSalesError(404, "A SARKI wallet could not be found for this account.");

        const [existingRows] = await connection.execute(
            `SELECT id, idempotency_key, recipient_phone_e164, plan_id, amount_kobo, status, provider_reference, created_at
             FROM sarki_data_orders
             WHERE user_id = ? AND idempotency_key = ?
             LIMIT 1
             FOR UPDATE`,
            [userId, idempotencyKey],
        );
        if (existingRows[0]) {
            await connection.commit();
            transactionOpen = false;
            return {
                order: existingRows[0],
                balanceKobo: String(wallet.balance_kobo),
                replayed: true,
            };
        }

        const [unresolvedRows] = await connection.execute(
            `SELECT id
             FROM sarki_data_orders
             WHERE user_id = ? AND status IN ('processing', 'pending')
             ORDER BY created_at DESC
             LIMIT 1
             FOR UPDATE`,
            [userId],
        );
        if (unresolvedRows[0]) {
            throw new DataSalesError(
                409,
                "An earlier data order is awaiting provider confirmation. Do not place another order yet.",
            );
        }

        const balance = BigInt(wallet.balance_kobo);
        if (balance < BigInt(offer.amountKobo)) {
            const price = (offer.amountKobo / 100).toLocaleString("en-NG");
            throw new DataSalesError(409, `Your wallet balance is too low for the ${offer.name} bundle (₦${price}).`);
        }

        await connection.execute(
            "UPDATE sarki_wallets SET balance_kobo = balance_kobo - ? WHERE user_id = ?",
            [offer.amountKobo, userId],
        );

        const orderId = randomUUID();
        await connection.execute(
            `INSERT INTO sarki_data_orders
                (id, user_id, idempotency_key, recipient_phone_e164, network_id, plan_id, amount_kobo, ported_number, status)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'processing')`,
            [
                orderId,
                userId,
                idempotencyKey,
                phone,
                offer.network,
                offer.plan,
                offer.amountKobo,
                portedNumber,
            ],
        );
        await connection.commit();
        transactionOpen = false;

        return {
            order: {
                id: orderId,
                idempotency_key: idempotencyKey,
                recipient_phone_e164: phone,
                plan_id: offer.plan,
                amount_kobo: String(offer.amountKobo),
                status: "processing",
                provider_reference: null,
                created_at: new Date(),
            },
            balanceKobo: String(balance - BigInt(offer.amountKobo)),
            replayed: false,
        };
    } catch (error) {
        if (transactionOpen) await connection.rollback().catch(() => {});
        throw error;
    } finally {
        connection.release();
    }
}

async function updateOrderStatus(pool, orderId, status, reference = null) {
    const connection = await pool.getConnection();
    let transactionOpen = false;

    try {
        await connection.beginTransaction();
        transactionOpen = true;

        const [orderRows] = await connection.execute(
            `SELECT user_id, amount_kobo, plan_id, status
             FROM sarki_data_orders
             WHERE id = ?
             FOR UPDATE`,
            [orderId],
        );
        const order = orderRows[0];
        if (!order) throw new Error("Data order disappeared before provider settlement.");

        if (order.status === "processing" || order.status === "pending") {
            if (status === "failed") {
                await connection.execute(
                    "UPDATE sarki_wallets SET balance_kobo = balance_kobo + ? WHERE user_id = ?",
                    [order.amount_kobo, order.user_id],
                );
            }

            await connection.execute(
                `UPDATE sarki_data_orders
                 SET status = ?, provider_reference = COALESCE(?, provider_reference)
                 WHERE id = ?`,
                [status, reference, orderId],
            );

            if (status === "successful") {
                const offer = Object.values(DATA_OFFERS)
                    .find((candidate) => candidate.plan === Number(order.plan_id));
                if (Number.isSafeInteger(offer?.profitKobo) && offer.profitKobo > 0) {
                    const commissionKobo = (BigInt(offer.profitKobo) / 10n).toString();
                    const [activePartners] = await connection.execute(
                        `SELECT user_id
                         FROM sarki_influencers
                         WHERE revoked_at IS NULL
                         ORDER BY user_id
                         FOR UPDATE`,
                    );
                    for (const partner of activePartners) {
                        const [earnedRows] = await connection.execute(
                            `INSERT INTO sarki_partner_earnings (order_id, influencer_user_id, amount_kobo)
                             VALUES (?, ?, ?)
                             ON CONFLICT (order_id, influencer_user_id) DO NOTHING
                             RETURNING influencer_user_id`,
                            [orderId, partner.user_id, commissionKobo],
                        );
                        if (earnedRows.length) {
                            await connection.execute(
                                `UPDATE sarki_wallets
                                 SET balance_kobo = balance_kobo + ?
                                 WHERE user_id = ?`,
                                [commissionKobo, partner.user_id],
                            );
                        }
                    }
                }
            }
        }

        const [walletRows] = await connection.execute(
            "SELECT balance_kobo FROM sarki_wallets WHERE user_id = ?",
            [order.user_id],
        );
        await connection.commit();
        transactionOpen = false;
        return String(walletRows[0]?.balance_kobo ?? 0);
    } catch (error) {
        if (transactionOpen) await connection.rollback().catch(() => {});
        throw error;
    } finally {
        connection.release();
    }
}

async function loadOrder(pool, userId, orderId) {
    const [rows] = await pool.execute(
        `SELECT id, idempotency_key, recipient_phone_e164, plan_id, amount_kobo, status, provider_reference, created_at
         FROM sarki_data_orders
         WHERE user_id = ? AND id = ?
         LIMIT 1`,
        [userId, orderId],
    );
    return rows[0] || null;
}

export async function purchaseDataBundle(pool, {
    userId,
    phone,
    idempotencyKey,
    offerId,
}) {
    const offer = typeof offerId === "string" ? DATA_OFFERS[offerId] : null;
    if (!offer) {
        throw new DataSalesError(400, "Choose a valid data plan.");
    }
    if (offer.available === false) {
        throw new DataSalesError(409, "This bundle is currently unavailable.");
    }

    const token = process.env.ALRAHUZ_API_TOKEN?.trim();
    if (!token) {
        throw new DataSalesError(503, "Data purchases are not configured yet.");
    }
    const mobileNumber = providerPhoneNumber(phone);
    if (typeof idempotencyKey !== "string" || !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
        throw new DataSalesError(400, "Refresh the purchase form and try again.");
    }
    // Treat every MTN and Airtel recipient as ported, without requiring a user choice.
    const portedNumber = true;

    const created = await createOrderAndDebit(pool, {
        userId,
        phone,
        idempotencyKey,
        portedNumber,
        offer,
    });
    if (created.replayed) {
        const order = serializeOrder(created.order);
        return {
            order,
            balanceKobo: created.balanceKobo,
            message: orderMessage(created.order.status, order.product),
            replayed: true,
        };
    }

    let outcome = "pending";
    let reference = null;
    try {
        const response = await fetch(ALRAHUZ_DATA_URL, {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.timeout(PROVIDER_TIMEOUT_MS),
            headers: {
                Authorization: `Token ${token}`,
                "Content-Type": "application/json",
                Accept: "application/json",
            },
            body: JSON.stringify({
                network: offer.network,
                mobile_number: mobileNumber,
                plan: offer.plan,
                Ported_number: portedNumber,
            }),
        });
        const bodyText = await response.text();
        const payload = parseProviderBody(bodyText);
        outcome = providerOutcome(response, payload);
        reference = providerReference(payload);
    } catch {
        // A timeout or dropped connection may happen after the provider accepted the order.
        // Keep the debit and mark it pending rather than risk a duplicate purchase.
        outcome = "pending";
    }

    const balanceKobo = await updateOrderStatus(pool, created.order.id, outcome, reference);
    const order = await loadOrder(pool, userId, created.order.id);
    if (!order) throw new Error("Data order could not be reloaded after provider response.");
    const serializedOrder = serializeOrder(order);

    return {
        order: serializedOrder,
        balanceKobo,
        message: orderMessage(order.status, serializedOrder.product),
        replayed: false,
    };
}

export async function listRecentDataOrders(pool, userId) {
    const [rows] = await pool.execute(
        `SELECT id, idempotency_key, recipient_phone_e164, network_id, plan_id, amount_kobo, status, provider_reference, created_at
         FROM sarki_data_orders
         WHERE user_id = ?
         ORDER BY created_at DESC
         LIMIT 10`,
        [userId],
    );
    for (const order of rows) {
        if (order.status === "pending" || order.status === "processing") {
            queuePendingOrderReconciliation(pool, order);
        }
    }
    return rows.map(serializeOrder);
}
