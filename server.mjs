import { createHash, createHmac, randomBytes, randomUUID, scrypt as scryptCallback, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { closePool, getPool, pool } from "./database.mjs";
import {
    DataSalesError,
    listDataPlans,
    listRecentDataOrders,
    purchaseDataBundle,
} from "./data-sales.mjs";
const scrypt = promisify(scryptCallback);
const PORT = Number(process.env.PORT || 3000);
const HOST = "0.0.0.0";
const COOKIE_NAME = "sarki_session";
const ADMIN_COOKIE_NAME = "sarki_admin_session";
const SESSION_IDLE_TIMEOUT_MINUTES = 5;
const SESSION_EXPIRATION_EXPRESSION = `DATE_ADD(CURRENT_TIMESTAMP, INTERVAL ${SESSION_IDLE_TIMEOUT_MINUTES} MINUTE)`;
const PASSWORD_OPTIONS = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const PASSWORD_HASH_BYTES = 64;
const DUMMY_PASSWORD_SALT = Buffer.alloc(16, 0x73);
const RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000;
const RATE_LIMIT_PER_IP = 30;
const RATE_LIMIT_PER_PHONE = 8;
const RATE_LIMIT_DATA_PURCHASES_PER_ACCOUNT = 8;
const MAX_REQUEST_BYTES = 16 * 1024;
const appDirectory = dirname(fileURLToPath(import.meta.url));
const landingPagePath = resolve(appDirectory, "index.html");
const sarkiLogoPath = resolve(appDirectory, "sarki-logo.jpg");
const adminSchemaPath = resolve(appDirectory, "admin-schema.sql");
const pwaStaticAssets = new Map([
    ["/manifest.webmanifest", {
        path: resolve(appDirectory, "manifest.webmanifest"),
        contentType: "application/manifest+json; charset=utf-8",
        cacheControl: "no-cache",
    }],
    ["/service-worker.js", {
        path: resolve(appDirectory, "service-worker.js"),
        contentType: "application/javascript; charset=utf-8",
        cacheControl: "no-cache",
        serviceWorker: true,
    }],
    ["/sw.js", {
        path: resolve(appDirectory, "sw.js"),
        contentType: "application/javascript; charset=utf-8",
        cacheControl: "no-cache",
    }],
    ["/pwa-icon-192.png", {
        path: resolve(appDirectory, "pwa-icon-192.png"),
        contentType: "image/png",
        cacheControl: "public, max-age=31536000, immutable",
    }],
    ["/pwa-icon-512.png", {
        path: resolve(appDirectory, "pwa-icon-512.png"),
        contentType: "image/png",
        cacheControl: "public, max-age=31536000, immutable",
    }],
    ["/pwa-screenshot-mobile.png", {
        path: resolve(appDirectory, "pwa-screenshot-mobile.png"),
        contentType: "image/png",
        cacheControl: "public, max-age=300",
    }],
]);
const authRateLimits = new Map();

const PAYVESSEL_API_URL = "https://api.payvessel.com/pms/api/external/request/customerReservedAccount/";
const PAYVESSEL_API_KEY = process.env.PAYVESSEL_API_KEY || "";
const PAYVESSEL_API_SECRET = process.env.PAYVESSEL_API_SECRET || "";
const PAYVESSEL_WEBHOOK_SECRET = process.env.PAYVESSEL_WEBHOOK_SECRET || PAYVESSEL_API_SECRET;
const PAYVESSEL_BUSINESS_ID = process.env.PAYVESSEL_BUSINESS_ID || "";
const PAYVESSEL_9PSB_BANK_CODE = "120001";

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
    throw new Error("PORT must be a valid TCP port.");
}

class HttpError extends Error {
    constructor(status, message, retryAfterSeconds, code) {
        super(message);
        this.status = status;
        this.retryAfterSeconds = retryAfterSeconds;
        this.code = code;
    }
}

function sendJson(response, status, payload, headers = {}) {
    response.writeHead(status, {
        "Cache-Control": "no-store",
        "Content-Type": "application/json; charset=utf-8",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        ...headers,
    });
    response.end(JSON.stringify(payload));
}

function getFirstHeaderValue(value) {
    if (Array.isArray(value)) return value[0]?.split(",")[0].trim();
    return typeof value === "string" ? value.split(",")[0].trim() : "";
}

function requestHost(request) {
    return getFirstHeaderValue(request.headers["x-forwarded-host"])
        || getFirstHeaderValue(request.headers.host);
}

function isSameOriginRequest(request) {
    const origin = request.headers.origin;
    const forwardedHost = requestHost(request);
    if (typeof origin !== "string" || !forwardedHost) return false;

    try {
        const originUrl = new URL(origin);
        if (originUrl.protocol !== "https:" && originUrl.protocol !== "http:") return false;
        const expectedUrl = new URL(`${originUrl.protocol}//${forwardedHost}`);
        return originUrl.origin === expectedUrl.origin;
    } catch {
        return false;
    }
}

function secureCookie(request) {
    const forwardedProtocol = getFirstHeaderValue(request.headers["x-forwarded-proto"]).toLowerCase();
    return forwardedProtocol === "https" || Boolean(request.socket.encrypted);
}

function setSessionCookie(request, response, token) {
    const secure = secureCookie(request) ? "; Secure" : "";
    response.setHeader(
        "Set-Cookie",
        `${COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Lax${secure}`,
    );
}

function readSessionToken(request) {
    const cookieHeader = request.headers.cookie;
    if (typeof cookieHeader !== "string") return null;
    const cookie = cookieHeader
        .split(";")
        .map((part) => part.trim())
        .find((part) => part.startsWith(`${COOKIE_NAME}=`));
    if (!cookie) return null;

    const token = cookie.slice(COOKIE_NAME.length + 1);
    return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
}

function readAdminSessionToken(request) {
    const cookieHeader = request.headers.cookie;
    if (typeof cookieHeader !== "string") return null;
    const cookie = cookieHeader
        .split(";")
        .map((part) => part.trim())
        .find((part) => part.startsWith(`${ADMIN_COOKIE_NAME}=`));
    if (!cookie) return null;

    const token = cookie.slice(ADMIN_COOKIE_NAME.length + 1);
    return /^[A-Za-z0-9_-]{43}$/.test(token) ? token : null;
}

function setAdminSessionCookie(request, response, token) {
    const secure = secureCookie(request) ? "; Secure" : "";
    response.setHeader(
        "Set-Cookie",
        `${ADMIN_COOKIE_NAME}=${token}; Path=/; HttpOnly; SameSite=Strict${secure}`,
    );
}

function clearAdminSessionCookie(request, response) {
    const secure = secureCookie(request) ? "; Secure" : "";
    response.setHeader(
        "Set-Cookie",
        `${ADMIN_COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secure}`,
    );
}

function hashSessionToken(token) {
    return createHash("sha256").update(token).digest("hex");
}

function normalizePhone(value) {
    if (typeof value !== "string") {
        throw new HttpError(400, "Enter a valid phone number.");
    }

    const compact = value.trim().replace(/[\s().-]/g, "");
    if (!/^\+?\d+$/.test(compact)) {
        throw new HttpError(400, "Enter a valid Nigerian mobile number or an international number beginning with +.");
    }

    if (/^0[789]\d{9}$/.test(compact)) return `+234${compact.slice(1)}`;
    if (/^234[789]\d{9}$/.test(compact)) return `+${compact}`;
    if (/^\+[1-9]\d{7,14}$/.test(compact)) return compact;

    throw new HttpError(400, "Enter a valid Nigerian mobile number or an international number beginning with +.");
}

function validatePassword(value) {
    if (typeof value !== "string" || value.length === 0 || value.length > 128) {
        throw new HttpError(400, "Enter a password of 1 to 128 characters.");
    }
    if (value.length < 5) {
        throw new HttpError(400, "Use a password with at least 5 characters.");
    }
    return value;
}

async function derivePasswordHash(password, salt) {
    return Buffer.from(await scrypt(password, salt, PASSWORD_HASH_BYTES, PASSWORD_OPTIONS));
}

function getClientAddress(request) {
    return getFirstHeaderValue(request.headers["x-forwarded-for"])
        || getFirstHeaderValue(request.headers["x-real-ip"])
        || request.socket.remoteAddress
        || "unknown";
}

function consumeRateLimit(key, limit) {
    const now = Date.now();
    const current = authRateLimits.get(key);
    if (!current || now - current.startedAt >= RATE_LIMIT_WINDOW_MS) {
        authRateLimits.set(key, { startedAt: now, count: 1 });
        return;
    }
    if (current.count >= limit) {
        const retryAfterSeconds = Math.max(
            1,
            Math.ceil((RATE_LIMIT_WINDOW_MS - (now - current.startedAt)) / 1000),
        );
        throw new HttpError(429, "Too many attempts. Wait a little and try again.", retryAfterSeconds);
    }
    current.count += 1;
}

function enforceIpRateLimit(request) {
    consumeRateLimit(`ip:${getClientAddress(request)}`, RATE_LIMIT_PER_IP);
    if (authRateLimits.size > 5000) {
        const now = Date.now();
        for (const [key, value] of authRateLimits) {
            if (now - value.startedAt >= RATE_LIMIT_WINDOW_MS) authRateLimits.delete(key);
        }
    }
}

function enforcePhoneRateLimit(phone) {
    consumeRateLimit(`phone:${phone}`, RATE_LIMIT_PER_PHONE);
}

async function readJsonBody(request) {
    if (!request.headers["content-type"]?.toLowerCase().includes("application/json")) {
        throw new HttpError(415, "Send the request as JSON.");
    }

    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
        size += chunk.length;
        if (size > MAX_REQUEST_BYTES) {
            throw new HttpError(413, "The request is too large.");
        }
        chunks.push(chunk);
    }

    try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
            throw new Error("Expected an object.");
        }
        return parsed;
    } catch {
        throw new HttpError(400, "The request body is not valid JSON.");
    }
}

function requireSameOrigin(request) {
    if (!isSameOriginRequest(request)) {
        throw new HttpError(403, "This request could not be verified. Refresh the page and try again.");
    }
}

function issueSessionCookie(request, response, token) {
    setSessionCookie(request, response, token);
}

function normalizeAccountEmail(value) {
    if (typeof value !== "string") throw new HttpError(400, "Enter your email address.");
    const email = value.trim().toLowerCase();
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw new HttpError(400, "Enter a valid email address.");
    }
    return email;
}

function normalizeFullName(value) {
    if (typeof value !== "string") throw new HttpError(400, "Enter your full name.");
    const name = value.trim().replace(/\s+/g, " ");
    if (name.length < 2 || name.length > 128 || !name.includes(" ")) {
        throw new HttpError(400, "Enter your full name (first and last name).");
    }
    return name;
}

async function listVirtualAccounts(userId) {
    const [rows] = await getPool().execute(
        `SELECT bank_code, bank_name, account_number, account_name
         FROM sarki_virtual_accounts
         WHERE user_id = ? AND bank_code = ?
         ORDER BY created_at ASC`,
        [userId, PAYVESSEL_9PSB_BANK_CODE],
    );
    return rows.map((row) => ({
        bankCode: row.bank_code,
        bankName: row.bank_name,
        accountNumber: row.account_number,
        accountName: row.account_name,
    }));
}

async function createVirtualAccounts(userId, phone, name, email) {
    if (!PAYVESSEL_API_KEY || !PAYVESSEL_API_SECRET || !PAYVESSEL_BUSINESS_ID) {
        console.error("PayVessel credentials are not configured; virtual account creation was skipped.");
        return [];
    }

    const localPhone = phone.startsWith("+234") ? `0${phone.slice(4)}` : phone.replace(/^\+/, "");

    try {
        const response = await fetch(PAYVESSEL_API_URL, {
            method: "POST",
            headers: {
                "api-key": PAYVESSEL_API_KEY,
                "api-secret": PAYVESSEL_API_SECRET,
                "Content-Type": "application/json",
            },
            body: JSON.stringify({
                email,
                name,
                phoneNumber: localPhone,
                bankcode: [PAYVESSEL_9PSB_BANK_CODE],
                account_type: "STATIC",
                businessid: PAYVESSEL_BUSINESS_ID,
            }),
            signal: AbortSignal.timeout(15000),
        });

        const data = await response.json().catch(() => null);
        const banks = Array.isArray(data?.banks) ? data.banks : (data?.banks ? [data.banks] : []);
        if (!response.ok || data?.status !== true || !banks.length) {
            console.error("PayVessel virtual account creation failed:", data?.message || response.status);
            return [];
        }

        const account = banks.find((bank) =>
            String(bank.bankCode || bank.bankcode || PAYVESSEL_9PSB_BANK_CODE) === PAYVESSEL_9PSB_BANK_CODE
            && bank.accountNumber,
        );
        if (!account?.accountNumber) {
            console.error("PayVessel response did not include a 9PSB account number.");
            return [];
        }

        const accountDetails = {
            bankCode: PAYVESSEL_9PSB_BANK_CODE,
            bankName: account.bankName || "9Payment Service Bank",
            accountNumber: String(account.accountNumber),
            accountName: account.accountName || name,
        };
        const connection = await getPool().getConnection();
        try {
            await connection.execute(
                `INSERT INTO sarki_virtual_accounts
                    (id, user_id, bank_code, bank_name, account_number, account_name, reserved_account_id, provider_customer_id)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                 ON DUPLICATE KEY UPDATE
                    bank_name = VALUES(bank_name),
                    account_number = VALUES(account_number),
                    account_name = VALUES(account_name),
                    reserved_account_id = VALUES(reserved_account_id)`,
                [
                    randomUUID(),
                    userId,
                    accountDetails.bankCode,
                    accountDetails.bankName,
                    accountDetails.accountNumber,
                    accountDetails.accountName,
                    account.trackingReference || null,
                    null,
                ],
            );
        } finally {
            connection.release();
        }
        return [accountDetails];
    } catch (error) {
        console.error("PayVessel API error:", error.message);
        return [];
    }
}

async function readRawBody(request) {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
        size += chunk.length;
        if (size > MAX_REQUEST_BYTES) throw new HttpError(413, "The webhook payload is too large.");
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}

function safeEqualHex(left, right) {
    if (typeof left !== "string" || typeof right !== "string" || !/^[a-f0-9]+$/i.test(left) || !/^[a-f0-9]+$/i.test(right)) return false;
    const a = Buffer.from(left, "hex");
    const b = Buffer.from(right, "hex");
    return a.length === b.length && timingSafeEqual(a, b);
}

function normalizeWebhookIp(value) {
    const ip = String(value || "").trim().replace(/^::ffff:/i, "");
    return ip;
}

function firstDefined(...values) {
    return values.find((value) => value !== undefined && value !== null && value !== "");
}

function getPayVesselAccountNumber(payload) {
    return String(firstDefined(
        payload?.reserved_account?.account_number,
        payload?.reserved_account?.accountNumber,
        payload?.virtual_account?.account_number,
        payload?.virtual_account?.accountNumber,
        payload?.virtualAccount?.virtualAccountNumber,
        payload?.virtualAccount?.accountNumber,
        payload?.account?.account_number,
        payload?.account?.accountNumber,
        payload?.transaction?.account_number,
        payload?.transaction?.accountNumber,
        payload?.order?.account_number,
        payload?.account_number,
        payload?.accountNumber,
        payload?.data?.reserved_account?.account_number,
        payload?.data?.virtual_account?.account_number,
        payload?.data?.virtualAccount?.virtualAccountNumber,
        payload?.data?.virtualAccount?.accountNumber,
        payload?.data?.account_number,
        "",
    )).replace(/\s+/g, "");
}

function amountToKobo(value) {
    if (typeof value !== "string" && typeof value !== "number") return null;
    const raw = String(value).trim();
    if (!/^\d+(?:\.\d{1,2})?$/.test(raw)) return null;
    // PayVessel's reserved-account webhook examples express integer amounts in kobo.
    // Decimal amounts are interpreted as naira and converted to kobo.
    const kobo = raw.includes(".") ? Math.round(Number(raw) * 100) : Number(raw);
    if (!Number.isSafeInteger(kobo) || kobo < 0) return null;
    return kobo;
}

async function handlePayVesselWebhook(request, response) {
    if (!PAYVESSEL_WEBHOOK_SECRET) {
        console.error("PayVessel webhook rejected: PAYVESSEL_WEBHOOK_SECRET is not configured.");
        return sendJson(response, 503, { error: "Webhook is not configured." });
    }

    const remoteIp = normalizeWebhookIp(
        getFirstHeaderValue(request.headers["x-forwarded-for"]) || request.socket.remoteAddress,
    );
    const trustedIps = new Set(["3.255.23.38", "162.246.254.36"]);
    if (!trustedIps.has(remoteIp)) {
        return sendJson(response, 403, { error: "Untrusted webhook sender." });
    }

    const rawBody = await readRawBody(request);
    // Node lowercases incoming header names. PayVessel documents the signature as
    // HTTP_PAYVESSEL_HTTP_SIGNATURE; depending on the sender/proxy, it may arrive
    // as an underscore header or the conventional hyphenated HTTP header.
    const signature = getFirstHeaderValue(
        request.headers["http_payvessel_http_signature"]
        || request.headers["payvessel-http-signature"]
        || request.headers["http-payvessel-http-signature"]
        || request.headers["x-payvessel-signature"]
        || request.headers["payvessel-signature"],
    );
    const expected = createHmac("sha512", PAYVESSEL_WEBHOOK_SECRET).update(rawBody).digest("hex");
    if (!safeEqualHex(signature, expected)) {
        return sendJson(response, 401, { error: "Invalid webhook signature." });
    }

    let payload;
    try {
        payload = JSON.parse(rawBody.toString("utf8"));
    } catch {
        return sendJson(response, 400, { error: "Invalid webhook JSON." });
    }

    // PayVessel's collection.credit delivery payload may omit an explicit event field.
    // Identify that documented shape from its transaction, order, and virtualAccount objects.
    const inferredEvent = payload?.transaction && payload?.order && payload?.virtualAccount
        ? "collection.credit"
        : "";
    const event = String(payload?.event || inferredEvent).toLowerCase();
    if (event !== "reserved_account.credit" && event !== "transaction.success" && event !== "collection.credit") {
        return sendJson(response, 200, { received: true, ignored: true });
    }
    if (event === "transaction.success" || event === "collection.credit") {
        const status = String(firstDefined(payload?.transaction?.status, payload?.order?.status, payload?.status, payload?.message, "")).toLowerCase();
        const code = String(firstDefined(payload?.code, payload?.transaction?.code, "")).toLowerCase();
        if ((status && !["success", "successful", "completed"].includes(status)) || (code && code !== "00")) {
            return sendJson(response, 200, { received: true, ignored: true });
        }
    }

    const accountNumber = getPayVesselAccountNumber(payload);
    const reference = String(firstDefined(
        payload?.transaction?.reference,
        payload?.transaction?.trackingReference,
        payload?.trackingReference,
        payload?.reference,
        payload?.transactionReference,
        payload?.id,
        "",
    )).trim();
    const rawAmount = firstDefined(
        payload?.order?.amount,
        payload?.transaction?.amount,
        payload?.amount,
        payload?.reserved_account?.amount,
        payload?.data?.amount,
    );
    const grossKobo = amountToKobo(rawAmount);

    if (!accountNumber || !/^\d{10,20}$/.test(accountNumber) || !reference || reference.length > 191 || grossKobo === null) {
        console.error("PayVessel webhook missing valid account number, reference, or amount.");
        return sendJson(response, 400, { error: "Missing required payment details." });
    }

    const feeKobo = 3500; // ₦35 wallet funding fee
    const creditedKobo = Math.max(0, grossKobo - feeKobo);
    const connection = await getPool().getConnection();
    try {
        await connection.beginTransaction();
        const [accountRows] = await connection.execute(
            `SELECT user_id FROM sarki_virtual_accounts
             WHERE account_number = ? AND bank_code = ? FOR UPDATE`,
            [accountNumber, PAYVESSEL_9PSB_BANK_CODE],
        );
        if (!accountRows.length) {
            await connection.rollback();
            return sendJson(response, 404, { error: "Virtual account not found." });
        }

        const userId = accountRows[0].user_id;
        await connection.execute(
            `INSERT INTO sarki_payvessel_deposits
                (id, provider_reference, user_id, account_number, amount_received_kobo, amount_credited_kobo, event_type)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [randomUUID(), reference, userId, accountNumber, String(grossKobo), String(creditedKobo), event],
        );
        if (creditedKobo > 0) {
            await connection.execute(
                `UPDATE sarki_wallets SET balance_kobo = balance_kobo + ? WHERE user_id = ?`,
                [String(creditedKobo), userId],
            );
        }
        await connection.commit();
        return sendJson(response, 200, { received: true, credited: true });
    } catch (error) {
        await connection.rollback().catch(() => {});
        if (error.code === "ER_DUP_ENTRY") {
            return sendJson(response, 200, { received: true, duplicate: true });
        }
        throw error;
    } finally {
        connection.release();
    }
}

async function signup(request, response) {
    enforceIpRateLimit(request);
    requireSameOrigin(request);
    const body = await readJsonBody(request);
    const phone = normalizePhone(body.phone);
    const name = normalizeFullName(body.name);
    const email = normalizeAccountEmail(body.email);
    const referralCode = typeof body.referralCode === "string"
        ? body.referralCode.trim().toUpperCase()
        : "";
    if (referralCode && !/^[A-F0-9]{16}$/.test(referralCode)) {
        throw new HttpError(400, "Enter a valid influencer referral code.");
    }
    enforcePhoneRateLimit(phone);
    const password = validatePassword(body.password);
    const userId = randomUUID();
    const salt = randomBytes(16);
    const passwordHash = await derivePasswordHash(password, salt);
    const token = randomBytes(32).toString("base64url");
    const tokenHash = hashSessionToken(token);
    const connection = await getPool().getConnection();

    try {
        await connection.beginTransaction();
        let influencerUserId = null;
        if (referralCode) {
            const [referrerRows] = await connection.execute(
                `SELECT i.user_id
                 FROM sarki_influencer_referral_codes AS c
                 JOIN sarki_influencers AS i ON i.user_id = c.influencer_user_id
                 WHERE c.referral_code = ? AND i.revoked_at IS NULL
                 FOR SHARE OF i`,
                [referralCode],
            );
            influencerUserId = referrerRows[0]?.user_id || null;
            if (!influencerUserId) {
                throw new HttpError(400, "That influencer referral code is invalid or inactive.");
            }
        }
        await connection.execute(
            "INSERT INTO sarki_users (id, phone_e164, password_salt, password_hash) VALUES (?, ?, ?, ?)",
            [userId, phone, salt, passwordHash],
        );
        await connection.execute(
            "INSERT INTO sarki_wallets (user_id) VALUES (?)",
            [userId],
        );
        if (influencerUserId) {
            await connection.execute(
                `INSERT INTO sarki_referrals (referred_user_id, influencer_user_id)
                 VALUES (?, ?)`,
                [userId, influencerUserId],
            );
        }
        await connection.execute(
            `INSERT INTO sarki_sessions (token_hash, user_id, expires_at)
             VALUES (?, ?, ${SESSION_EXPIRATION_EXPRESSION})`,
            [tokenHash, userId],
        );
        await connection.commit();
    } catch (error) {
        await connection.rollback().catch(() => {});
        if (error.code === "ER_DUP_ENTRY") {
            throw new HttpError(409, "An account already exists for that phone number. Log in instead.");
        }
        throw error;
    } finally {
        connection.release();
    }

    // Create permanent virtual accounts (best-effort) after returning the DB connection.
    const virtualAccounts = await createVirtualAccounts(userId, phone, name, email);

    issueSessionCookie(request, response, token);
    sendJson(response, 201, {
        user: {
            phone,
            name,
            email,
            balanceKobo: "0",
            virtualAccounts,
        },
    });
}

async function login(request, response) {
    enforceIpRateLimit(request);
    requireSameOrigin(request);
    const body = await readJsonBody(request);
    const phone = normalizePhone(body.phone);
    enforcePhoneRateLimit(phone);
    const password = validatePassword(body.password);
    const [accountRows] = await getPool().execute(
        `SELECT u.id, u.phone_e164, u.password_salt, u.password_hash, w.balance_kobo
         FROM sarki_users AS u
         JOIN sarki_wallets AS w ON w.user_id = u.id
         WHERE u.phone_e164 = ?`,
        [phone],
    );
    const account = accountRows[0];
    const candidateHash = await derivePasswordHash(
        password,
        account ? Buffer.from(account.password_salt) : DUMMY_PASSWORD_SALT,
    );
    const savedHash = account ? Buffer.from(account.password_hash) : Buffer.alloc(PASSWORD_HASH_BYTES);
    const passwordMatches = timingSafeEqual(candidateHash, savedHash);

    if (!account) {
        throw new HttpError(
            401,
            "This phone number does not have an account yet.",
            undefined,
            "NO_ACCOUNT",
        );
    }

    if (!passwordMatches) {
        throw new HttpError(401, "Phone number or password is incorrect.");
    }

    const token = randomBytes(32).toString("base64url");
    const tokenHash = hashSessionToken(token);
    await getPool().execute(
        `INSERT INTO sarki_sessions (token_hash, user_id, expires_at)
         VALUES (?, ?, ${SESSION_EXPIRATION_EXPRESSION})`,
        [tokenHash, account.id],
    );
    issueSessionCookie(request, response, token);
    const virtualAccounts = await listVirtualAccounts(account.id);
    sendJson(response, 200, {
        user: {
            phone: account.phone_e164,
            balanceKobo: String(account.balance_kobo),
            virtualAccounts,
        },
    });
}

async function accountForSession(request) {
    const token = readSessionToken(request);
    if (!token) return null;

    const tokenHash = hashSessionToken(token);
    await getPool().execute(
        `UPDATE sarki_sessions
         SET expires_at = ${SESSION_EXPIRATION_EXPRESSION}
         WHERE token_hash = ? AND expires_at > CURRENT_TIMESTAMP`,
        [tokenHash],
    );

    const [rows] = await getPool().execute(
        `SELECT u.id, u.phone_e164, w.balance_kobo
         FROM sarki_sessions AS s
         JOIN sarki_users AS u ON u.id = s.user_id
         JOIN sarki_wallets AS w ON w.user_id = u.id
         WHERE s.token_hash = ? AND s.expires_at > CURRENT_TIMESTAMP`,
        [tokenHash],
    );
    return rows[0] || null;
}

async function currentUser(request) {
    const account = await accountForSession(request);
    if (!account) return null;
    return {
        phone: account.phone_e164,
        balanceKobo: String(account.balance_kobo),
        virtualAccounts: await listVirtualAccounts(account.id),
    };
}

async function requireAccount(request) {
    const account = await accountForSession(request);
    if (!account) throw new HttpError(401, "Log in to continue.");
    return account;
}

function isAdminAccount(account) {
    const configuredPhone = process.env.SARKI_ADMIN_PHONE?.trim();
    if (!configuredPhone || !account?.phone_e164) return false;
    try {
        return normalizePhone(configuredPhone) === account.phone_e164;
    } catch {
        return false;
    }
}

async function requireAdmin(request) {
    const account = await requireAccount(request);
    if (!isAdminAccount(account)) throw new HttpError(404, "Admin page not found.");

    const token = readAdminSessionToken(request);
    if (!token) throw new HttpError(401, "Enter the admin password to continue.");
    const [rows] = await getPool().execute(
        `UPDATE sarki_admin_sessions
         SET expires_at = ${SESSION_EXPIRATION_EXPRESSION}
         WHERE token_hash = ? AND user_id = ? AND expires_at > CURRENT_TIMESTAMP
         RETURNING user_id`,
        [hashSessionToken(token), account.id],
    );
    if (!rows.length) throw new HttpError(401, "Your admin session expired. Enter the password again.");
    return account;
}

async function adminAccess(request, response) {
    enforceIpRateLimit(request);
    requireSameOrigin(request);
    const account = await requireAccount(request);
    if (!isAdminAccount(account)) throw new HttpError(404, "Admin page not found.");
    return sendJson(response, 200, { allowed: true });
}

async function adminLogin(request, response) {
    enforceIpRateLimit(request);
    requireSameOrigin(request);
    const account = await requireAccount(request);
    if (!isAdminAccount(account)) throw new HttpError(404, "Admin page not found.");

    const expectedPassword = process.env.SARKI_ADMIN_PASSWORD;
    if (!expectedPassword) {
        throw new HttpError(503, "Admin access is not configured.");
    }

    consumeRateLimit(`admin-password:${account.id}`, 5);
    const body = await readJsonBody(request);
    const suppliedPassword = typeof body.password === "string" && body.password.length <= 256
        ? body.password
        : "";
    const expectedHash = createHash("sha256").update(expectedPassword).digest();
    const suppliedHash = createHash("sha256").update(suppliedPassword).digest();
    if (!timingSafeEqual(suppliedHash, expectedHash)) {
        throw new HttpError(401, "The admin password is incorrect.");
    }

    authRateLimits.delete(`admin-password:${account.id}`);
    const token = randomBytes(32).toString("base64url");
    const tokenHash = hashSessionToken(token);
    await getPool().execute(
        `DELETE FROM sarki_admin_sessions
         WHERE user_id = ? OR expires_at <= CURRENT_TIMESTAMP`,
        [account.id],
    );
    await getPool().execute(
        `INSERT INTO sarki_admin_sessions (token_hash, user_id, expires_at)
         VALUES (?, ?, ${SESSION_EXPIRATION_EXPRESSION})`,
        [tokenHash, account.id],
    );
    setAdminSessionCookie(request, response, token);
    return sendJson(response, 200, { authenticated: true });
}

async function adminLogout(request, response) {
    requireSameOrigin(request);
    const token = readAdminSessionToken(request);
    if (token) {
        await getPool().execute(
            "DELETE FROM sarki_admin_sessions WHERE token_hash = ?",
            [hashSessionToken(token)],
        );
    }
    clearAdminSessionCookie(request, response);
    return sendJson(response, 200, { authenticated: false });
}

async function listAdminUsers(request, response) {
    await requireAdmin(request);
    const url = new URL(request.url || "/", "http://localhost");
    const search = (url.searchParams.get("search") || "").trim().slice(0, 40);
    const requestedPage = Number.parseInt(url.searchParams.get("page") || "0", 10);
    const page = Number.isFinite(requestedPage) ? Math.max(0, Math.min(requestedPage, 10000)) : 0;
    const pageSize = 25;
    const where = search ? "WHERE POSITION(LOWER(?) IN LOWER(u.phone_e164)) > 0" : "";
    const searchValues = search ? [search] : [];
    const [countRows] = await getPool().execute(
        `SELECT COUNT(*)::text AS total
         FROM sarki_users AS u
         ${where}`,
        searchValues,
    );
    const [rows] = await getPool().execute(
        `SELECT u.id, u.phone_e164, u.created_at, w.balance_kobo::text AS balance_kobo
         FROM sarki_users AS u
         JOIN sarki_wallets AS w ON w.user_id = u.id
         ${where}
         ORDER BY u.created_at DESC, u.id ASC
         LIMIT ? OFFSET ?`,
        [...searchValues, pageSize, page * pageSize],
    );
    return sendJson(response, 200, {
        users: rows.map((row) => ({
            id: row.id,
            phone: row.phone_e164,
            balanceKobo: String(row.balance_kobo),
            createdAt: row.created_at,
        })),
        total: Number(countRows[0]?.total || 0),
        page,
        pageSize,
    });
}

async function getAdminUser(request, response, userId) {
    await requireAdmin(request);
    const [rows] = await getPool().execute(
        `SELECT u.id, u.phone_e164, u.created_at, w.balance_kobo::text AS balance_kobo
         FROM sarki_users AS u
         JOIN sarki_wallets AS w ON w.user_id = u.id
         WHERE u.id = ?`,
        [userId],
    );
    const user = rows[0];
    if (!user) throw new HttpError(404, "User not found.");
    const [adjustments] = await getPool().execute(
        `SELECT amount_kobo::text AS amount_kobo,
                balance_before_kobo::text AS balance_before_kobo,
                balance_after_kobo::text AS balance_after_kobo,
                reason,
                created_at
         FROM sarki_admin_balance_adjustments
         WHERE target_user_id = ?
         ORDER BY created_at DESC
         LIMIT 10`,
        [userId],
    );
    return sendJson(response, 200, {
        user: {
            id: user.id,
            phone: user.phone_e164,
            balanceKobo: String(user.balance_kobo),
            createdAt: user.created_at,
        },
        adjustments: adjustments.map((row) => ({
            amountKobo: String(row.amount_kobo),
            balanceBeforeKobo: String(row.balance_before_kobo),
            balanceAfterKobo: String(row.balance_after_kobo),
            reason: row.reason,
            createdAt: row.created_at,
        })),
    });
}

async function adjustAdminUserBalance(request, response) {
    requireSameOrigin(request);
    const admin = await requireAdmin(request);
    const body = await readJsonBody(request);
    const userId = typeof body.userId === "string" ? body.userId : "";
    const direction = body.direction;
    const amountText = typeof body.amountKobo === "string" ? body.amountKobo : "";
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    if (!/^[0-9a-f-]{36}$/i.test(userId)) {
        throw new HttpError(400, "Select a valid user.");
    }
    if (direction !== "credit" && direction !== "debit") {
        throw new HttpError(400, "Choose whether to credit or debit the wallet.");
    }
    if (!/^\d{1,20}$/.test(amountText)) {
        throw new HttpError(400, "Enter a valid adjustment amount.");
    }
    const amount = BigInt(amountText);
    if (amount <= 0n || amount > 99999999999999999999n) {
        throw new HttpError(400, "The adjustment amount is outside the allowed range.");
    }
    if (reason.length < 3 || reason.length > 200) {
        throw new HttpError(400, "Add a reason between 3 and 200 characters.");
    }

    const signedAmount = direction === "credit" ? amount : -amount;
    const connection = await getPool().getConnection();
    try {
        await connection.beginTransaction();
        const [rows] = await connection.execute(
            `SELECT balance_kobo::text AS balance_kobo
             FROM sarki_wallets
             WHERE user_id = ?
             FOR UPDATE`,
            [userId],
        );
        if (!rows.length) throw new HttpError(404, "User wallet not found.");

        const previousBalance = BigInt(rows[0].balance_kobo);
        const nextBalance = previousBalance + signedAmount;
        if (nextBalance < 0n) {
            throw new HttpError(400, "This debit would make the wallet balance negative.");
        }
        if (nextBalance > 99999999999999999999n) {
            throw new HttpError(400, "The resulting balance is outside the allowed range.");
        }

        await connection.execute(
            "UPDATE sarki_wallets SET balance_kobo = ? WHERE user_id = ?",
            [String(nextBalance), userId],
        );
        await connection.execute(
            `INSERT INTO sarki_admin_balance_adjustments
                (id, admin_user_id, target_user_id, amount_kobo,
                 balance_before_kobo, balance_after_kobo, reason)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [
                randomUUID(),
                admin.id,
                userId,
                String(signedAmount),
                String(previousBalance),
                String(nextBalance),
                reason,
            ],
        );
        await connection.commit();
        return sendJson(response, 200, {
            userId,
            balanceKobo: String(nextBalance),
            adjustmentKobo: String(signedAmount),
        });
    } catch (error) {
        await connection.rollback().catch(() => {});
        throw error;
    } finally {
        connection.release();
    }
}

async function listAdminInfluencers(request, response) {
    await requireAdmin(request);
    const [rows] = await getPool().execute(
        `SELECT i.user_id, u.phone_e164, i.created_at, i.revoked_at
         FROM sarki_influencers AS i
         JOIN sarki_users AS u ON u.id = i.user_id
         ORDER BY (i.revoked_at IS NULL) DESC, i.created_at DESC`,
    );
    return sendJson(response, 200, {
        influencers: rows.map((row) => ({
            userId: row.user_id,
            phone: row.phone_e164,
            createdAt: row.created_at,
            revokedAt: row.revoked_at,
            active: !row.revoked_at,
        })),
    });
}

async function generateAdminInfluencerInvite(request, response) {
    requireSameOrigin(request);
    const admin = await requireAdmin(request);
    const inviteCode = randomBytes(12).toString("hex").toUpperCase();
    await getPool().execute(
        `INSERT INTO sarki_influencer_invites (id, code_hash, created_by_admin_id)
         VALUES (?, ?, ?)`,
        [randomUUID(), hashSessionToken(inviteCode), admin.id],
    );
    return sendJson(response, 201, { inviteCode });
}

async function revokeAdminInfluencer(request, response, userId) {
    requireSameOrigin(request);
    await requireAdmin(request);
    const [rows] = await getPool().execute(
        `UPDATE sarki_influencers
         SET revoked_at = CURRENT_TIMESTAMP
         WHERE user_id = ? AND revoked_at IS NULL
         RETURNING user_id`,
        [userId],
    );
    if (!rows.length) throw new HttpError(404, "Active influencer access not found.");
    return sendJson(response, 200, { revoked: true, userId });
}

async function restoreAdminInfluencer(request, response, userId) {
    requireSameOrigin(request);
    await requireAdmin(request);
    const [rows] = await getPool().execute(
        `UPDATE sarki_influencers
         SET revoked_at = NULL
         WHERE user_id = ? AND revoked_at IS NOT NULL
         RETURNING user_id`,
        [userId],
    );
    if (!rows.length) throw new HttpError(404, "Revoked influencer access not found.");
    return sendJson(response, 200, { restored: true, userId });
}

async function getInfluencerStatus(request, response) {
    const account = await requireAccount(request);
    const [rows] = await getPool().execute(
        `SELECT revoked_at
         FROM sarki_influencers
         WHERE user_id = ?`,
        [account.id],
    );
    const influencer = rows[0];
    return sendJson(response, 200, {
        status: !influencer ? "none" : influencer.revoked_at ? "revoked" : "active",
    });
}

async function getInfluencerDashboard(request, response) {
    const account = await requireAccount(request);
    const connection = await getPool().getConnection();
    try {
        await connection.beginTransaction();
        const [influencers] = await connection.execute(
            `SELECT user_id
             FROM sarki_influencers
             WHERE user_id = ? AND revoked_at IS NULL
             FOR UPDATE`,
            [account.id],
        );
        if (!influencers.length) {
            throw new HttpError(403, "Active influencer access is required.");
        }

        await connection.execute(
            `INSERT INTO sarki_influencer_referral_codes (influencer_user_id, referral_code)
             VALUES (?, ?)
             ON CONFLICT (influencer_user_id) DO NOTHING`,
            [account.id, randomBytes(8).toString("hex").toUpperCase()],
        );
        const [rows] = await connection.execute(
            `SELECT c.referral_code,
                    (SELECT COUNT(*)::text
                     FROM sarki_referrals AS r
                     WHERE r.influencer_user_id = i.user_id) AS referred_users,
                    (SELECT COALESCE(SUM(e.amount_kobo), 0)::text
                     FROM sarki_influencer_earnings AS e
                     WHERE e.influencer_user_id = i.user_id) AS earnings_kobo
             FROM sarki_influencers AS i
             JOIN sarki_influencer_referral_codes AS c ON c.influencer_user_id = i.user_id
             WHERE i.user_id = ? AND i.revoked_at IS NULL`,
            [account.id],
        );
        if (!rows.length) throw new HttpError(403, "Active influencer access is required.");
        await connection.commit();
        return sendJson(response, 200, {
            referralCode: rows[0].referral_code.trim(),
            referredUsers: Number(rows[0].referred_users || 0),
            earningsKobo: String(rows[0].earnings_kobo || "0"),
        });
    } catch (error) {
        await connection.rollback().catch(() => {});
        throw error;
    } finally {
        connection.release();
    }
}

async function redeemInfluencerInvite(request, response) {
    enforceIpRateLimit(request);
    requireSameOrigin(request);
    const account = await requireAccount(request);
    consumeRateLimit(`influencer-invite:${account.id}`, 5);

    const body = await readJsonBody(request);
    const inviteCode = typeof body.inviteCode === "string"
        ? body.inviteCode.trim().toUpperCase()
        : "";
    if (!/^[A-F0-9]{24}$/.test(inviteCode)) {
        throw new HttpError(400, "This influencer ID is invalid or has already been used.");
    }

    const connection = await getPool().getConnection();
    try {
        await connection.beginTransaction();

        const [existingInfluencers] = await connection.execute(
            `SELECT revoked_at
             FROM sarki_influencers
             WHERE user_id = ?
             LIMIT 1`,
            [account.id],
        );
        if (existingInfluencers.length) {
            throw new HttpError(
                409,
                existingInfluencers[0].revoked_at
                    ? "Influencer access for this account has been revoked."
                    : "This account already has influencer access.",
            );
        }

        const [previouslyUsedInvites] = await connection.execute(
            `SELECT id
             FROM sarki_influencer_invites
             WHERE used_by_user_id = ?
             LIMIT 1`,
            [account.id],
        );
        if (previouslyUsedInvites.length) {
            throw new HttpError(409, "This account has already used an influencer ID.");
        }

        const [invites] = await connection.execute(
            `SELECT id
             FROM sarki_influencer_invites
             WHERE code_hash = ? AND used_at IS NULL
             FOR UPDATE`,
            [hashSessionToken(inviteCode)],
        );
        if (!invites.length) {
            throw new HttpError(400, "This influencer ID is invalid or has already been used.");
        }

        const inviteId = invites[0].id;
        const [claimedInvites] = await connection.execute(
            `UPDATE sarki_influencer_invites
             SET used_by_user_id = ?, used_at = CURRENT_TIMESTAMP
             WHERE id = ? AND used_at IS NULL
             RETURNING id`,
            [account.id, inviteId],
        );
        if (!claimedInvites.length) {
            throw new HttpError(400, "This influencer ID is invalid or has already been used.");
        }

        await connection.execute(
            `INSERT INTO sarki_influencers (user_id, invite_id)
             VALUES (?, ?)`,
            [account.id, inviteId],
        );
        await connection.execute(
            `INSERT INTO sarki_influencer_referral_codes (influencer_user_id, referral_code)
             VALUES (?, ?)`,
            [account.id, randomBytes(8).toString("hex").toUpperCase()],
        );
        await connection.commit();
        return sendJson(response, 200, { status: "active" });
    } catch (error) {
        await connection.rollback().catch(() => {});
        if (error.code === "ER_DUP_ENTRY") {
            throw new HttpError(409, "This influencer ID has already been linked to an account.");
        }
        throw error;
    } finally {
        connection.release();
    }
}

async function refreshSession(request, response) {
    requireSameOrigin(request);
    await requireAccount(request);
    return sendJson(response, 200, { ok: true });
}

async function listDataOrders(request, response) {
    const account = await requireAccount(request);
    const orders = await listRecentDataOrders(getPool(), account.id);
    return sendJson(response, 200, { orders });
}

async function purchaseData(request, response) {
    enforceIpRateLimit(request);
    requireSameOrigin(request);
    const account = await requireAccount(request);
    consumeRateLimit(`data-purchase:${account.id}`, RATE_LIMIT_DATA_PURCHASES_PER_ACCOUNT);
    const body = await readJsonBody(request);
    const phone = normalizePhone(body.phone);
    try {
        const result = await purchaseDataBundle(getPool(), {
            userId: account.id,
            phone,
            idempotencyKey: body.idempotencyKey,
            offerId: body.offerId,
        });
        return sendJson(response, 200, result);
    } catch (error) {
        if (error instanceof DataSalesError) {
            throw new HttpError(error.status, error.message);
        }
        throw error;
    }
}

async function handleApi(request, response, pathname) {
    if (pathname === "/api/data/plans" && request.method === "GET") {
        return sendJson(response, 200, { plans: listDataPlans() });
    }

    if (pathname === "/api/health" && request.method === "GET") {
        await getPool().execute("SELECT 1");
        return sendJson(response, 200, { status: "ok" });
    }

    if (pathname === "/api/auth/me" && request.method === "GET") {
        const hadSessionCookie = Boolean(readSessionToken(request));
        const user = await currentUser(request);
        return sendJson(response, 200, {
            user,
            sessionExpired: hadSessionCookie && !user,
        });
    }

    if (pathname === "/api/auth/activity" && request.method === "POST") {
        return refreshSession(request, response);
    }

    if (pathname === "/api/auth/signup" && request.method === "POST") {
        return signup(request, response);
    }

    if (pathname === "/api/auth/login" && request.method === "POST") {
        return login(request, response);
    }

    if (pathname === "/api/admin/access" && request.method === "POST") {
        return adminAccess(request, response);
    }

    if (pathname === "/api/admin/login" && request.method === "POST") {
        return adminLogin(request, response);
    }

    if (pathname === "/api/admin/logout" && request.method === "POST") {
        return adminLogout(request, response);
    }

    if (pathname === "/api/admin/users" && request.method === "GET") {
        return listAdminUsers(request, response);
    }

    if (pathname === "/api/admin/users/balance" && request.method === "POST") {
        return adjustAdminUserBalance(request, response);
    }

    const adminUserMatch = pathname.match(/^\/api\/admin\/users\/([0-9a-f-]{36})$/i);
    if (adminUserMatch && request.method === "GET") {
        return getAdminUser(request, response, adminUserMatch[1]);
    }

    if (pathname === "/api/admin/influencers" && request.method === "GET") {
        return listAdminInfluencers(request, response);
    }

    if (pathname === "/api/admin/influencer-invites" && request.method === "POST") {
        return generateAdminInfluencerInvite(request, response);
    }

    if (pathname === "/api/influencer/status" && request.method === "GET") {
        return getInfluencerStatus(request, response);
    }

    if (pathname === "/api/influencer/dashboard" && request.method === "GET") {
        return getInfluencerDashboard(request, response);
    }

    if (pathname === "/api/influencer/redeem" && request.method === "POST") {
        return redeemInfluencerInvite(request, response);
    }

    const adminInfluencerMatch = pathname.match(/^\/api\/admin\/influencers\/([0-9a-f-]{36})\/revoke$/i);
    if (adminInfluencerMatch && request.method === "POST") {
        return revokeAdminInfluencer(request, response, adminInfluencerMatch[1]);
    }

    const restoreAdminInfluencerMatch = pathname.match(/^\/api\/admin\/influencers\/([0-9a-f-]{36})\/restore$/i);
    if (restoreAdminInfluencerMatch && request.method === "POST") {
        return restoreAdminInfluencer(request, response, restoreAdminInfluencerMatch[1]);
    }

    if (pathname === "/api/data/orders" && request.method === "GET") {
        return listDataOrders(request, response);
    }

    if (pathname === "/api/data/purchase" && request.method === "POST") {
        return purchaseData(request, response);
    }

    return sendJson(response, 404, { error: "API endpoint not found." });
}

const server = createServer(async (request, response) => {
    response.setHeader("X-Content-Type-Options", "nosniff");
    let pathname;

    try {
        pathname = new URL(request.url || "/", "http://localhost").pathname;
        if (pathname === "/api/webhooks/payvessel" && request.method === "POST") {
            await handlePayVesselWebhook(request, response);
            return;
        }
        if (pathname.startsWith("/api/")) {
            await handleApi(request, response, pathname);
            return;
        }

        if (request.method !== "GET" && request.method !== "HEAD") {
            return sendJson(response, 405, { error: "Method not allowed." }, { Allow: "GET, HEAD" });
        }

        const pwaAsset = pwaStaticAssets.get(pathname);
        if (pwaAsset) {
            const contents = await readFile(pwaAsset.path);
            response.writeHead(200, {
                "Cache-Control": pwaAsset.cacheControl,
                "Content-Length": contents.length,
                "Content-Type": pwaAsset.contentType,
                ...(pwaAsset.serviceWorker ? { "Service-Worker-Allowed": "/" } : {}),
            });
            response.end(request.method === "HEAD" ? undefined : contents);
            return;
        }

        if (pathname === "/sarki-logo.jpg") {
            const logo = await readFile(sarkiLogoPath);
            response.writeHead(200, {
                "Cache-Control": "public, max-age=3600",
                "Content-Length": logo.length,
                "Content-Type": "image/jpeg",
            });
            response.end(request.method === "HEAD" ? undefined : logo);
            return;
        }

        const html = await readFile(landingPagePath);
        response.writeHead(200, {
            "Cache-Control": "no-store",
            "Content-Type": "text/html; charset=utf-8",
            "Referrer-Policy": "strict-origin-when-cross-origin",
        });
        response.end(request.method === "HEAD" ? undefined : html);
    } catch (error) {
        if (response.headersSent) {
            response.destroy();
            return;
        }
        const status = Number.isInteger(error.status) ? error.status : 500;
        if (status >= 500) {
            console.error("SARKI request failed:", error.message);
        }
        const headers = error.retryAfterSeconds
            ? { "Retry-After": String(error.retryAfterSeconds) }
            : {};
        sendJson(response, status, {
            error: status >= 500 && !error.expose
                ? "SARKI could not complete that request. Please try again."
                : error.message,
            ...(error instanceof HttpError && error.code ? { code: error.code } : {}),
        }, headers);
    }
});

async function ensureAdminSchema() {
    const schema = await readFile(adminSchemaPath, "utf8");
    const statements = schema
        .split(";")
        .map((statement) => statement.trim())
        .filter(Boolean);
    for (const statement of statements) {
        await getPool().execute(statement);
    }
}

server.on("error", (error) => {
    console.error("SARKI server error:", error.message);
    process.exitCode = 1;
});

async function start() {
    if (pool) {
        await pool.execute("SELECT 1");
        await ensureAdminSchema();
    } else {
        console.warn("MySQL is not configured; account services will return an error until it is.");
    }
    server.listen(PORT, HOST, () => {
        console.log(`SARKI Data House listening on ${HOST}:${PORT}`);
    });
}

start().catch(async (error) => {
    console.error("Could not start SARKI Data House:", error.message);
    await closePool().catch(() => {});
    process.exitCode = 1;
});

for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
        server.close(async () => {
            await closePool().catch(() => {});
        });
    });
}
