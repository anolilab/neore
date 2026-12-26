/**
 * Sign-in for browser extensions (both builds), which never use the web app's cookies.
 *
 * The server must tell an extension's sends from the web app's, so no extension
 * rides the web cookie: `src/extension-cookie.ts` strips it off any
 * extension-origin request. (Firefox could not anyway: every install has its own
 * random `moz-extension://<uuid>` origin.) No origin needs trusting: an extension
 * page holding `host_permissions` for the backend is not subject to CORS at all
 * (MDN, `host_permissions`: "XMLHttpRequest and fetch access to those origins
 * without cross-origin restrictions"), and every check that looks at the
 * `Origin` header here — better-auth's origin check, Lunora's CSRF and WebSocket
 * checks — only runs for requests that carry a cookie. So the extension sends
 * NO cookies, only bearer tokens.
 *
 * What it needs instead is a way to obtain a token. This is an authorization-code
 * flow with PKCE (RFC 7636), run through `identity.launchWebAuthFlow`:
 *
 * 1. The extension generates a `code_verifier`, and opens the web app's
 *    `/auth/extension` page with `code_challenge = BASE64URL(SHA-256(verifier))`
 *    and `redirect_uri = identity.getRedirectURL()`.
 * 2. The user signs in there however they like (password, Google, passkey…) and
 *    approves. The page calls `authorizeExtension` below as that user (never
 *    a session an admin is impersonating with), which
 *    stores a single-use code bound to the user, the challenge and the redirect
 *    URI for `CODE_TTL_MS`, and navigates to `redirect_uri?code=…`. The browser
 *    intercepts that navigation and hands the URL to the extension unloaded.
 * 3. The extension posts `{ code, code_verifier, redirect_uri }` to
 *    `exchangeExtensionCode`, which consumes the code ATOMICALLY (a replay gets
 *    `null`), checks it has not expired, that the redirect URI is the one it was
 *    issued for and that the verifier hashes to the challenge — and only then
 *    creates a better-auth session for the user and returns its token.
 *
 * The code is the only secret that ever appears in a URL, it is useless without
 * the verifier (which never leaves the extension), it dies after one use or a
 * minute, and a failed exchange burns it. It dies with the web sign-in that approved
 * it too: a sign-out or a password reset in that minute ends it. The redirect URI must be on the
 * `TRUSTED_EXTENSION_REDIRECT_URIS` list. The extension URIs there are
 * intercepted by the browser for the ONE extension whose id they derive from,
 * so no web page can receive a code. The one exception is the native shell's
 * opt-in `neore://auth/callback` (`NATIVE_REDIRECT_URI`): any local app can
 * register a custom scheme, so for it the PKCE verifier is the ONLY protection
 * (RFC 8252 §7.1) — never relax that check or the consume-before-check order
 * below. Its codes become a cookie session, never a token, through
 * `client-grant-cookie.ts`, which accepts no other redirect URI.
 *
 * The session token is the extension's long-lived grant. It is a real
 * better-auth session — it shows up in the user's session list and revoking it
 * there signs the extension out — but it is never sent as a cookie: the
 * extension trades it at `mintExtensionAccessToken` for the same short-lived JWT
 * the web app gets from `/api/auth/token`, and uses that as a bearer everywhere.
 *
 * This module is pure over `ExtensionGrantStore` so the security properties
 * (expiry, replay, verifier mismatch) are unit-tested without a worker;
 * `createExtensionGrantStore` binds it to the real better-auth instance.
 */
import { sha256Bytes, timingSafeEqual } from "../lib/crypto";
import { type ClientGrantKind, clientGrantKindOf } from "./lib/sign-in-standing";
import type { AccessVerdict } from "../organization-security/access-reader";
import { accessRefusalMessage } from "../organization-security/rules";
import type { SessionProof } from "./organization-access-guard";

/** How long a code lives. It only has to survive one redirect and one POST. */
export const CODE_TTL_MS = 60_000;

/** Slide the session forward once it is older than this — better-auth's own `updateAge` default. */
const SESSION_UPDATE_AGE_MS = 24 * 60 * 60 * 1000;

/** better-auth's default `session.expiresIn`, which is what `createSession` applies. */
const SESSION_TTL_MS = 7 * SESSION_UPDATE_AGE_MS;

/** `verification.identifier` prefix, so these rows cannot collide with better-auth's own. */
const IDENTIFIER_PREFIX = "extension-auth:";

/** RFC 7636 §4.1: 43–128 characters of the unreserved set. */
const CODE_VERIFIER = /^[\w.~-]{43,128}$/;

/** BASE64URL(SHA-256(...)) without padding is always 43 characters. */
const CODE_CHALLENGE = /^[\w-]{43}$/;

/** A code as `randomCode` makes it: 32 random bytes, base64url. */
const CODE = /^[\w-]{43}$/;

export interface ExtensionGrantUser {
    [key: string]: unknown;
    banExpires?: Date | number | null;
    banned?: boolean | null;
    email: string;
    id: string;
    image?: string | null;
    isAnonymous?: boolean | null;
    name: string;
}

/** The slice of better-auth this flow uses. */
export interface ExtensionGrantStore {
    /** Atomically delete and return the code row; `null` when absent or already consumed. */
    consumeCode: (identifier: string) => Promise<null | { expiresAt: Date; value: string }>;
    createSession: (
        userId: string,
        meta: { clientGrant: ClientGrantKind; ipAddress?: string; proof: SessionProof; userAgent?: string },
    ) => Promise<{ expiresAt: Date; token: string }>;
    deleteSession: (token: string) => Promise<void>;
    extendSession: (token: string, expiresAt: Date) => Promise<void>;
    findSession: (token: string) => Promise<null | { session: { expiresAt: Date; id: string }; user: ExtensionGrantUser }>;
    findUser: (userId: string) => Promise<ExtensionGrantUser | null>;
    /** Whether the session with this row id is there, `userId`'s, and not expired at `now`. */
    isSessionLive: (sessionId: string, userId: string, now: number) => Promise<boolean>;
    saveCode: (identifier: string, value: string, expiresAt: Date) => Promise<void>;
    /** Sign a JWT with better-auth's JWKS; `iss`/`aud` are already in the payload. */
    signJwt: (payload: Record<string, unknown>) => Promise<string>;
}

export type ExtensionGrantErrorCode = "access_denied" | "invalid_grant" | "invalid_request" | "invalid_token" | "unauthorized";

/** `reason` of the refusal to sign an app in while an admin impersonates the user. */
export const EXTENSION_GRANT_IMPERSONATING = "impersonating";

/** `reason` of the refusal of an app's session by an organization's sign-in rule: a new sign-in in the browser can satisfy it. */
export const EXTENSION_GRANT_ORGANIZATION_RULE = "organization_rule";

export type ExtensionGrantRefusal = typeof EXTENSION_GRANT_IMPERSONATING | typeof EXTENSION_GRANT_ORGANIZATION_RULE;

export class ExtensionGrantError extends Error {
    public readonly code: ExtensionGrantErrorCode;

    /** Which `access_denied` refusal this is, for a page that words it in the user's language; `code` stays OAuth's. */
    public readonly reason: ExtensionGrantRefusal | undefined;

    public constructor(code: ExtensionGrantErrorCode, message: string, reason?: ExtensionGrantRefusal) {
        super(message);
        this.code = code;
        this.name = "ExtensionGrantError";
        this.reason = reason;
    }

    /** HTTP status for the error, OAuth-style: 401 for a bad credential, 403 for a refused user, else 400. */
    public get status(): 400 | 401 | 403 {
        if (this.code === "unauthorized" || this.code === "invalid_token") {
            return 401;
        }

        return this.code === "access_denied" ? 403 : 400;
    }
}

const toBase64Url = (bytes: Uint8Array): string => {
    let binary = "";

    for (const byte of bytes) {
        binary += String.fromCodePoint(byte);
    }

    let encoded = btoa(binary).replaceAll("+", "-").replaceAll("/", "_");

    // Unpadded (RFC 7636 §3), trimmed by hand rather than with an anchored
    // quantifier regex.
    while (encoded.endsWith("=")) {
        encoded = encoded.slice(0, -1);
    }

    return encoded;
};

/** RFC 7636 S256: BASE64URL(SHA-256(ASCII(code_verifier))). */
export const pkceChallenge = async (verifier: string): Promise<string> => toBase64Url(await sha256Bytes(verifier));

/**
 * The stored identifier is a HASH of the code, so a database read (a backup, the
 * admin studio) never yields a usable code.
 */
const codeIdentifier = async (code: string): Promise<string> => `${IDENTIFIER_PREFIX}${toBase64Url(await sha256Bytes(code))}`;

const randomCode = (): string => toBase64Url(crypto.getRandomValues(new Uint8Array(32)));

interface StoredCode {
    codeChallenge: string;
    /** How the approving web sign-in was proved. The app's session inherits it, so it passes an organization's rule exactly when that one did. */
    proof?: SessionProof;
    redirectUri: string;
    /** The approving web sign-in's row id: the code is worth nothing once that sign-in has ended. */
    sessionId: string;
    userId: string;
}

const parseStoredCode = (value: string): StoredCode | undefined => {
    try {
        const parsed = JSON.parse(value) as Partial<StoredCode>;

        return [parsed.userId, parsed.codeChallenge, parsed.redirectUri, parsed.sessionId].every((field) => typeof field === "string")
            ? (parsed as StoredCode)
            : undefined;
    } catch {
        return undefined;
    }
};

/** The profile fields the extension shows; never the whole user row. */
export interface ExtensionGrantProfile {
    email: string;
    id: string;
    image: string | null;
    name: string;
}

const profileOf = (user: ExtensionGrantUser): ExtensionGrantProfile => {
    return { email: user.email, id: user.id, image: user.image ?? null, name: user.name };
};

/** A user the extension may act for: signed up (not a guest) and not suspended. A suspension without an end holds. */
const assertEligible = (user: ExtensionGrantUser | null, now: number): ExtensionGrantUser => {
    if (!user) {
        throw new ExtensionGrantError("unauthorized", "Not signed in.");
    }

    if (user.isAnonymous) {
        throw new ExtensionGrantError("access_denied", "Guest accounts cannot connect the extension. Sign in with your account first.");
    }

    if (user.banned && !(user.banExpires && user.banExpires.valueOf() < now)) {
        throw new ExtensionGrantError("access_denied", "This account is suspended.");
    }

    return user;
};

/**
 * Step 2: mint a single-use code for the signed-in `userId`.
 *
 * `trustedRedirectUris` is the parsed `TRUSTED_EXTENSION_REDIRECT_URIS`, compared
 * exactly — the check that keeps a code from being delivered anywhere but an
 * extension the operator listed.
 */
export const authorizeExtension = async (
    store: ExtensionGrantStore,
    input: {
        codeChallenge: string;
        now?: number;
        redirectUri: string;
        /** The web sign-in approving, as read from its session row; `null` when it is not one, or is gone. */
        session: null | { id: string; impersonating?: boolean; proof?: SessionProof };
        trustedRedirectUris: ReadonlyArray<string>;
        userId: null | string | undefined;
    },
): Promise<{ code: string; expiresAt: number }> => {
    if (!input.userId || !input.session) {
        throw new ExtensionGrantError("unauthorized", "Not signed in.");
    }

    // The grant's session is a fresh one with no impersonation mark, so an app an admin signed in while acting as
    // the user would pass every impersonation guard. As `refuseGuestApproval` for device codes.
    if (input.session.impersonating) {
        throw new ExtensionGrantError(
            "access_denied",
            "Apps can't be signed in while impersonating. Sign in as yourself to connect one.",
            EXTENSION_GRANT_IMPERSONATING,
        );
    }

    if (!input.trustedRedirectUris.includes(input.redirectUri)) {
        throw new ExtensionGrantError("invalid_request", "This extension is not allowed to sign in here.");
    }

    if (!CODE_CHALLENGE.test(input.codeChallenge)) {
        throw new ExtensionGrantError("invalid_request", "code_challenge must be BASE64URL(SHA-256(code_verifier)).");
    }

    const now = input.now ?? Date.now();

    assertEligible(await store.findUser(input.userId), now);

    const code = randomCode();
    const expiresAt = now + CODE_TTL_MS;
    const value: StoredCode = {
        codeChallenge: input.codeChallenge,
        ...(input.session.proof && { proof: input.session.proof }),
        redirectUri: input.redirectUri,
        sessionId: input.session.id,
        userId: input.userId,
    };

    await store.saveCode(await codeIdentifier(code), JSON.stringify(value), new Date(expiresAt));

    return { code, expiresAt };
};

/**
 * Step 3: trade a code plus its verifier for a session token.
 *
 * The code is consumed BEFORE anything is checked, so every failure — wrong
 * verifier, wrong redirect URI, expired — also burns it; a guessed verifier gets
 * exactly one try. Every failure is the same `invalid_grant`, so a caller learns
 * nothing about which check failed.
 */
export const exchangeExtensionCode = async (
    store: ExtensionGrantStore,
    input: { code: string; codeVerifier: string; ipAddress?: string; now?: number; redirectUri: string; userAgent?: string },
): Promise<{ app: ClientGrantKind; expiresAt: number; proof: SessionProof; token: string; user: ExtensionGrantProfile }> => {
    const invalid = new ExtensionGrantError("invalid_grant", "The sign-in code is invalid or has expired. Try signing in again.");

    if (!CODE.test(input.code)) {
        throw invalid;
    }

    const row = await store.consumeCode(await codeIdentifier(input.code));

    if (!row || row.expiresAt.getTime() <= (input.now ?? Date.now())) {
        throw invalid;
    }

    const stored = parseStoredCode(row.value);

    if (!stored || !timingSafeEqual(stored.redirectUri, input.redirectUri) || !CODE_VERIFIER.test(input.codeVerifier)) {
        throw invalid;
    }

    if (!timingSafeEqual(await pkceChallenge(input.codeVerifier), stored.codeChallenge)) {
        throw invalid;
    }

    // The person can have signed out, or reset their password, in the minute since approving: that ended every sign-in, this one with it.
    if (!(await store.isSessionLive(stored.sessionId, stored.userId, input.now ?? Date.now()))) {
        throw invalid;
    }

    // Re-checked: the user could have been banned in the minute since approving.
    const user = assertEligible(await store.findUser(stored.userId), input.now ?? Date.now());
    // The app the code was issued for, from its stored redirect URI, never the request: what a browser extension sends is
    // not the owner's typing (`auth/lib/sign-in-standing.ts`).
    const session = await store.createSession(user.id, {
        clientGrant: clientGrantKindOf(stored.redirectUri),
        ipAddress: input.ipAddress,
        // A code with no proof (minted by an older build) starts a session that proves nothing, never one that looks fresh.
        proof: stored.proof ?? {},
        userAgent: input.userAgent,
    });

    return {
        app: clientGrantKindOf(stored.redirectUri),
        expiresAt: session.expiresAt.getTime(),
        proof: stored.proof ?? {},
        token: session.token,
        user: profileOf(user),
    };
};

/**
 * Trade the extension's session token for a short-lived JWT.
 *
 * The payload is what better-auth's `/token` endpoint signs by default — the
 * session's user, `sub` = user id — with `iss`/`aud` pinned to `origin`, because
 * `server.ts` verifies bearer tokens against exactly that and a server-side
 * `signJWT` would otherwise fall back to `SITE_URL`. The session slides forward
 * the way better-auth's own `getSession` would slide a cookie session.
 */
export const mintExtensionAccessToken = async (
    store: ExtensionGrantStore,
    input: {
        /** The rules of the person's organizations, asked before a token is signed, so the app can say why it was signed out. */
        access?: (sessionId: string, userId: string) => Promise<AccessVerdict>;
        now?: number;
        origin: string;
        token: string;
    },
): Promise<{ token: string; user: ExtensionGrantProfile }> => {
    const now = input.now ?? Date.now();
    const found = input.token ? await store.findSession(input.token) : null;

    if (!found || found.session.expiresAt.getTime() <= now) {
        throw new ExtensionGrantError("invalid_token", "The extension's session has ended. Sign in again.");
    }

    const user = assertEligible(found.user, now);
    const verdict = await input.access?.(found.session.id, user.id);

    if (verdict?.status === "refused" && verdict.refusals[0]) {
        const [refusal] = verdict.refusals;
        // The app ends its session on this answer; the message for an old sign-in says it already.
        const advice = refusal.reason === "session_expired" ? "" : " Sign in again.";

        throw new ExtensionGrantError("access_denied", `${accessRefusalMessage(refusal)}${advice}`, EXTENSION_GRANT_ORGANIZATION_RULE);
    }

    if (found.session.expiresAt.getTime() - now < SESSION_TTL_MS - SESSION_UPDATE_AGE_MS) {
        await store.extendSession(input.token, new Date(now + SESSION_TTL_MS));
    }

    const token = await store.signJwt({
        iat: Math.floor(now / 1000),
        ...user,
        aud: input.origin,
        // The sign-in this token stands for, as `gsid`, NEVER `sid`: it reaches procedures as `grantSessionId`, not
        // `sessionId`. This session is the exchange's fresh one, with no impersonation mark, so as `sessionId` it would
        // pass account deletion's freshness and impersonation checks (`src/bearer-identity.ts`).
        gsid: found.session.id,
        iss: input.origin,
        sub: user.id,
    });

    return { token, user: profileOf(user) };
};

/** Sign out: delete the session. Idempotent — an unknown token is not an error. */
export const revokeExtensionSession = async (store: ExtensionGrantStore, token: string): Promise<void> => {
    if (token) {
        await store.deleteSession(token);
    }
};

/**
 * The better-auth instance's internal adapter and JWT signer, as far as this
 * flow needs them.
 *
 * Structural rather than `ReturnType<typeof createAuth>`: the options are typed
 * `BetterAuthOptions`, so plugin endpoints like `signJWT` never reach the
 * instance's static type — they exist at runtime because `auth.ts` installs
 * `jwt()`, which `auth.plugins.test.ts` pins.
 */
interface BetterAuthLike {
    $context: Promise<{
        adapter: {
            findOne: (query: { model: string; where: { field: string; value: string }[] }) => Promise<null | { expiresAt: Date; userId: string }>;
        };
        internalAdapter: {
            consumeVerificationValue: (identifier: string) => Promise<null | { expiresAt: Date; value: string }>;
            createSession: (userId: string, dontRememberMe?: boolean, override?: Record<string, unknown>) => Promise<{ expiresAt: Date; token: string }>;
            createVerificationValue: (data: { expiresAt: Date; identifier: string; value: string }) => Promise<unknown>;
            deleteSession: (token: string) => Promise<void>;
            findSession: (token: string) => Promise<null | { session: { expiresAt: Date; id: string }; user: ExtensionGrantUser }>;
            findUserById: (userId: string) => Promise<ExtensionGrantUser | null>;
            updateSession: (token: string, session: { expiresAt: Date }) => Promise<unknown>;
        };
    }>;
    api: unknown;
}

type SignJwtEndpoint = (input: { body: { payload: Record<string, unknown> } }) => Promise<{ token: string }>;

export const createExtensionGrantStore = (auth: unknown): ExtensionGrantStore => {
    const instance = auth as BetterAuthLike;
    const adapter = async () => {
        const context = await instance.$context;

        return context.internalAdapter;
    };

    return {
        consumeCode: async (identifier) => {
            const internal = await adapter();

            return await internal.consumeVerificationValue(identifier);
        },
        createSession: async (userId, meta) => {
            const internal = await adapter();
            const session = await internal.createSession(userId, false, {
                clientGrant: meta.clientGrant,
                ...meta.proof,
                ...(meta.ipAddress && { ipAddress: meta.ipAddress }),
                ...(meta.userAgent && { userAgent: meta.userAgent }),
            });

            return { expiresAt: session.expiresAt, token: session.token };
        },
        deleteSession: async (token) => {
            const internal = await adapter();

            await internal.deleteSession(token);
        },
        extendSession: async (token, expiresAt) => {
            const internal = await adapter();

            await internal.updateSession(token, { expiresAt });
        },
        findSession: async (token) => {
            const internal = await adapter();

            return await internal.findSession(token);
        },
        findUser: async (userId) => {
            const internal = await adapter();

            return await internal.findUserById(userId);
        },
        isSessionLive: async (sessionId, userId, now) => {
            const context = await instance.$context;
            const session = await context.adapter.findOne({ model: "session", where: [{ field: "id", value: sessionId }] });

            return session?.userId === userId && session.expiresAt.valueOf() > now;
        },
        saveCode: async (identifier, value, expiresAt) => {
            const internal = await adapter();

            await internal.createVerificationValue({ expiresAt, identifier, value });
        },
        signJwt: async (payload) => {
            const signJwt = (instance.api as { signJWT?: SignJwtEndpoint }).signJWT;

            if (!signJwt) {
                throw new Error("better-auth's jwt() plugin is not installed — the extension cannot be issued tokens.");
            }

            const { token } = await signJwt({ body: { payload } });

            return token;
        },
    };
};
