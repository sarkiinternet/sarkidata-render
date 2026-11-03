import { randomUUID } from "node:crypto";
import {
    generateAuthenticationOptions,
    generateRegistrationOptions,
    verifyAuthenticationResponse,
    verifyRegistrationResponse,
} from "@simplewebauthn/server";

const RP_NAME = "SarkiData";

export class PasskeyVerificationError extends Error {
    constructor(message = "Passkey verification failed.") {
        super(message);
        this.name = "PasskeyVerificationError";
    }
}

function normalizeTransports(value) {
    if (Array.isArray(value)) return value;
    if (typeof value !== "string") return [];
    try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed) ? parsed : [];
    } catch {
        return [];
    }
}

async function storeChallenge(pool, { userId = null, purpose, challenge }) {
    const challengeId = randomUUID();
    await pool.execute(
        "DELETE FROM sarki_webauthn_challenges WHERE expires_at <= CURRENT_TIMESTAMP",
    );
    await pool.execute(
        `INSERT INTO sarki_webauthn_challenges (id, challenge, user_id, purpose, expires_at)
         VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP + INTERVAL '5 minutes')`,
        [challengeId, challenge, userId, purpose],
    );
    return challengeId;
}

export async function getPasskeyStatus(pool, userId) {
    const [rows] = await pool.execute(
        "SELECT EXISTS (SELECT 1 FROM sarki_passkeys WHERE user_id = ?) AS has_passkey",
        [userId],
    );
    return { hasPasskey: Boolean(rows[0]?.has_passkey) };
}

export async function createPasskeyRegistrationOptions(pool, account, rpID) {
    const [existingCredentials] = await pool.execute(
        "SELECT credential_id, transports FROM sarki_passkeys WHERE user_id = ?",
        [account.id],
    );
    const options = await generateRegistrationOptions({
        rpName: RP_NAME,
        rpID,
        userID: Buffer.from(account.id, "utf8"),
        userName: account.phone_e164,
        userDisplayName: "SarkiData account",
        attestationType: "none",
        timeout: 60_000,
        excludeCredentials: existingCredentials.map((credential) => ({
            id: credential.credential_id,
            transports: normalizeTransports(credential.transports),
        })),
        authenticatorSelection: {
            authenticatorAttachment: "platform",
            residentKey: "required",
            userVerification: "required",
        },
        preferredAuthenticatorType: "localDevice",
    });

    const challengeId = await storeChallenge(pool, {
        userId: account.id,
        purpose: "registration",
        challenge: options.challenge,
    });
    return { challengeId, options };
}

export async function verifyPasskeyRegistration(
    pool,
    { userId, challengeId, credential, expectedOrigin, expectedRPID },
) {
    if (typeof challengeId !== "string" || !credential || typeof credential !== "object") {
        throw new PasskeyVerificationError("Passkey setup expired. Please try again.");
    }

    const [challengeRows] = await pool.execute(
        `DELETE FROM sarki_webauthn_challenges
         WHERE id = ? AND user_id = ? AND purpose = 'registration'
           AND expires_at > CURRENT_TIMESTAMP
         RETURNING challenge`,
        [challengeId, userId],
    );
    const challenge = challengeRows[0]?.challenge;
    if (!challenge) {
        throw new PasskeyVerificationError("Passkey setup expired. Please try again.");
    }

    let verification;
    try {
        verification = await verifyRegistrationResponse({
            response: credential,
            expectedChallenge: challenge,
            expectedOrigin,
            expectedRPID,
            requireUserVerification: true,
        });
    } catch {
        throw new PasskeyVerificationError("Your device could not verify passkey setup. Please try again.");
    }

    const registrationInfo = verification.registrationInfo;
    if (!verification.verified || !registrationInfo?.credential?.id) {
        throw new PasskeyVerificationError("Your device could not verify passkey setup. Please try again.");
    }

    const { credential: registeredCredential, credentialDeviceType, credentialBackedUp } = registrationInfo;
    await pool.execute(
        `INSERT INTO sarki_passkeys
            (credential_id, user_id, public_key, counter, transports, device_type, backed_up)
         VALUES (?, ?, ?, ?, ?::jsonb, ?, ?)`,
        [
            registeredCredential.id,
            userId,
            Buffer.from(registeredCredential.publicKey),
            String(registeredCredential.counter),
            JSON.stringify(registeredCredential.transports || []),
            credentialDeviceType,
            Boolean(credentialBackedUp),
        ],
    );

    return { verified: true };
}

export async function createPasskeyAuthenticationOptions(pool, rpID) {
    const options = await generateAuthenticationOptions({
        rpID,
        allowCredentials: [],
        userVerification: "required",
        timeout: 60_000,
    });
    const challengeId = await storeChallenge(pool, {
        purpose: "authentication",
        challenge: options.challenge,
    });
    return { challengeId, options };
}

function decodeUserHandle(userHandle) {
    if (typeof userHandle !== "string" || !/^[A-Za-z0-9_-]+$/.test(userHandle)) return null;
    const base64 = userHandle.replace(/-/g, "+").replace(/_/g, "/");
    return Buffer.from(base64, "base64").toString("utf8");
}

export async function verifyPasskeyAuthentication(
    pool,
    { challengeId, credential, expectedOrigin, expectedRPID },
) {
    if (typeof challengeId !== "string" || !credential || typeof credential !== "object") {
        throw new PasskeyVerificationError("Passkey sign-in expired. Please try again.");
    }

    const [challengeRows] = await pool.execute(
        `DELETE FROM sarki_webauthn_challenges
         WHERE id = ? AND user_id IS NULL AND purpose = 'authentication'
           AND expires_at > CURRENT_TIMESTAMP
         RETURNING challenge`,
        [challengeId],
    );
    const challenge = challengeRows[0]?.challenge;
    if (!challenge) {
        throw new PasskeyVerificationError("Passkey sign-in expired. Please try again.");
    }

    if (typeof credential.id !== "string" || credential.id.length > 2048) {
        throw new PasskeyVerificationError("No passkey was returned by this device.");
    }

    const [credentialRows] = await pool.execute(
        `SELECT credential_id, user_id, public_key, counter, transports
         FROM sarki_passkeys WHERE credential_id = ?`,
        [credential.id],
    );
    const passkey = credentialRows[0];
    if (!passkey) {
        throw new PasskeyVerificationError("No matching SarkiData passkey was found.");
    }

    let verification;
    try {
        verification = await verifyAuthenticationResponse({
            response: credential,
            expectedChallenge: challenge,
            expectedOrigin,
            expectedRPID,
            credential: {
                id: passkey.credential_id,
                publicKey: new Uint8Array(Buffer.from(passkey.public_key)),
                counter: Number(passkey.counter),
                transports: normalizeTransports(passkey.transports),
            },
            requireUserVerification: true,
        });
    } catch {
        throw new PasskeyVerificationError("Your device could not verify sign-in. Use your password or try again.");
    }

    if (!verification.verified || !verification.authenticationInfo?.userVerified) {
        throw new PasskeyVerificationError("Your device could not verify sign-in. Use your password or try again.");
    }

    const returnedUserHandle = decodeUserHandle(credential.response?.userHandle);
    if (returnedUserHandle && returnedUserHandle !== passkey.user_id) {
        throw new PasskeyVerificationError("This passkey does not match the selected account.");
    }

    await pool.execute(
        `UPDATE sarki_passkeys
         SET counter = ?, last_used_at = CURRENT_TIMESTAMP
         WHERE credential_id = ?`,
        [String(verification.authenticationInfo.newCounter), passkey.credential_id],
    );

    const [accountRows] = await pool.execute(
        `SELECT u.id, u.phone_e164, w.balance_kobo
         FROM sarki_users AS u
         JOIN sarki_wallets AS w ON w.user_id = u.id
         WHERE u.id = ?`,
        [passkey.user_id],
    );
    if (!accountRows[0]) {
        throw new PasskeyVerificationError("This SarkiData account is no longer available.");
    }

    return accountRows[0];
}
