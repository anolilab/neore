import { describe, expect, it } from "vitest";

import type { ExtensionGrantStore, ExtensionGrantUser } from "./extension-grant";
import { MOBILE_REDIRECT_URI, NATIVE_REDIRECT_URI } from "../lib/extension-origins";
import { authorizeExtension, CODE_TTL_MS, exchangeExtensionCode, mintExtensionAccessToken, pkceChallenge, revokeExtensionSession } from "./extension-grant";

const REDIRECT_URI = `https://${"a1".repeat(20)}.extensions.allizom.org/`;
const OTHER_REDIRECT_URI = `https://${"b2".repeat(20)}.extensions.allizom.org/`;
const VERIFIER = `${"v".repeat(20)}-._~${"x".repeat(40)}`;
const CODE_SHAPE = /^[\w-]{43}$/;
const ORIGIN = "https://api.example.test";

/** The row id of the web sign-in that approves. */
const WEB_SESSION = "web-session";

const USER: ExtensionGrantUser = { email: "ada@example.test", id: "user-1", image: null, isAnonymous: false, name: "Ada", role: "user" };

/**
 * An in-memory `ExtensionGrantStore`.
 *
 * `consumeCode` deletes-and-returns like better-auth's `consumeVerificationValue`,
 * but deliberately does NOT filter expired rows — so the expiry test proves the
 * flow's own check, not the store's.
 */
const createStore = (users: ExtensionGrantUser[] = [USER]) => {
    const codes = new Map<string, { expiresAt: Date; value: string }>();
    const sessions = new Map<string, { clientGrant?: string; expiresAt: Date; id: string; proof?: object; userId: string }>();
    const webSessions = new Map([[WEB_SESSION, USER.id]]);
    const signed: Record<string, unknown>[] = [];
    let sessionCount = 0;

    const store: ExtensionGrantStore = {
        consumeCode: async (identifier) => {
            const row = codes.get(identifier) ?? null;

            codes.delete(identifier);

            return row;
        },
        createSession: async (userId, meta) => {
            sessionCount += 1;

            const session = { expiresAt: new Date(Date.now() + 7 * 86_400_000), token: `session-${sessionCount}` };

            sessions.set(session.token, {
                clientGrant: meta.clientGrant,
                expiresAt: session.expiresAt,
                id: `sid-${String(sessionCount)}`,
                proof: meta.proof,
                userId,
            });

            return session;
        },
        deleteSession: async (token) => {
            sessions.delete(token);
        },
        extendSession: async (token, expiresAt) => {
            const session = sessions.get(token);

            if (session) {
                session.expiresAt = expiresAt;
            }
        },
        findSession: async (token) => {
            const session = sessions.get(token);
            const user = users.find((candidate) => candidate.id === session?.userId);

            return session && user ? { session: { expiresAt: session.expiresAt, id: session.id }, user } : null;
        },
        findUser: async (userId) => users.find((candidate) => candidate.id === userId) ?? null,
        isSessionLive: async (sessionId, userId) => webSessions.get(sessionId) === userId,
        saveCode: async (identifier, value, expiresAt) => {
            codes.set(identifier, { expiresAt, value });
        },
        signJwt: async (payload) => {
            signed.push(payload);

            return `jwt-${signed.length}`;
        },
    };

    return { codes, sessions, signed, store, webSessions };
};

const authorize = async (store: ExtensionGrantStore, overrides: Partial<Parameters<typeof authorizeExtension>[1]> = {}) =>
    await authorizeExtension(store, {
        codeChallenge: await pkceChallenge(VERIFIER),
        redirectUri: REDIRECT_URI,
        session: { id: WEB_SESSION },
        trustedRedirectUris: [REDIRECT_URI],
        userId: USER.id,
        ...overrides,
    });

describe("pkceChallenge", () => {
    it("matches the RFC 7636 Appendix B example", async () => {
        await expect(pkceChallenge("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk")).resolves.toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
    });
});

describe("authorizeExtension", () => {
    it("stores a hash of the code, never the code itself", async () => {
        const { codes, store } = createStore();
        const { code, expiresAt } = await authorize(store, { now: 1000 });

        expect(code).toMatch(CODE_SHAPE);
        expect(expiresAt).toBe(1000 + CODE_TTL_MS);
        expect([...codes.keys()]).toHaveLength(1);
        expect([...codes.keys()][0]).not.toContain(code);
        expect(JSON.stringify([...codes.values()])).not.toContain(code);
    });

    it("refuses a redirect URI that is not on the trusted list", async () => {
        const { codes, store } = createStore();

        await expect(authorize(store, { redirectUri: "https://evil.example/" })).rejects.toMatchObject({
            code: "invalid_request",
            name: "ExtensionGrantError",
        });
        await expect(authorize(store, { trustedRedirectUris: [] })).rejects.toMatchObject({ code: "invalid_request", name: "ExtensionGrantError" });
        expect(codes.size).toBe(0);
    });

    it("refuses a missing caller, a guest, a banned user and a malformed challenge", async () => {
        const { store } = createStore([USER, { ...USER, id: "guest", isAnonymous: true }, { ...USER, banned: true, id: "banned" }]);

        await expect(authorize(store, { userId: null })).rejects.toMatchObject({ code: "unauthorized", name: "ExtensionGrantError" });
        await expect(authorize(store, { userId: "guest" })).rejects.toMatchObject({ code: "access_denied", name: "ExtensionGrantError" });
        await expect(authorize(store, { userId: "banned" })).rejects.toMatchObject({ code: "access_denied", name: "ExtensionGrantError" });
        await expect(authorize(store, { codeChallenge: "plain-verifier" })).rejects.toMatchObject({ code: "invalid_request", name: "ExtensionGrantError" });
    });
});

describe("a user whose suspension has an end", () => {
    const NOW = 1_000_000;

    // better-auth's adapter answers a `Date`; a row read past it holds the number.
    const ENDS: [string, Date | number][] = [
        ["a Date", new Date(NOW)],
        ["a number", NOW],
    ];

    it.each(ENDS)("is refused until then, and may connect again afterwards, with the end as %s", async (_form, banExpires) => {
        const { store } = createStore([{ ...USER, banExpires, banned: true }]);

        await expect(authorize(store, { now: NOW })).rejects.toMatchObject({ code: "access_denied", name: "ExtensionGrantError" });
        await expect(authorize(store, { now: NOW + 1 })).resolves.toMatchObject({ code: expect.stringMatching(CODE_SHAPE) });
    });

    it.each(ENDS)("keeps an app that was connected before signed in once it is over, with the end as %s", async (_form, banExpires) => {
        const users = [{ ...USER }];
        const { store } = createStore(users);
        const { code } = await authorize(store);
        const { token } = await exchangeExtensionCode(store, { code, codeVerifier: VERIFIER, redirectUri: REDIRECT_URI });

        users[0] = { ...USER, banExpires, banned: true };

        await expect(mintExtensionAccessToken(store, { now: NOW, origin: ORIGIN, token })).rejects.toMatchObject({ code: "access_denied" });
        await expect(mintExtensionAccessToken(store, { now: NOW + 1, origin: ORIGIN, token })).resolves.toMatchObject({ token: "jwt-1" });
    });

    it("is refused for good when the end is stored as none", async () => {
        const { store } = createStore([{ ...USER, banExpires: null, banned: true }]);

        await expect(authorize(store, { now: NOW })).rejects.toMatchObject({ code: "access_denied", name: "ExtensionGrantError" });
    });
});

describe("authorizeExtension while an admin is impersonating the user", () => {
    it("issues no code, so no app session can follow", async () => {
        const { codes, sessions, store } = createStore();

        await expect(authorize(store, { session: { id: WEB_SESSION, impersonating: true } })).rejects.toMatchObject({
            code: "access_denied",
            message: expect.stringContaining("while impersonating"),
            name: "ExtensionGrantError",
        });
        expect(codes.size).toBe(0);
        expect(sessions.size).toBe(0);
    });

    it("refuses a sign-in whose session could not be read (an app's grant, or a session gone)", async () => {
        const { codes, store } = createStore();

        await expect(authorize(store, { session: null })).rejects.toMatchObject({ code: "unauthorized", name: "ExtensionGrantError" });
        expect(codes.size).toBe(0);
    });
});

describe("exchangeExtensionCode", () => {
    it("issues a session for the approving user", async () => {
        const { sessions, store } = createStore();
        const { code } = await authorize(store);
        const result = await exchangeExtensionCode(store, { code, codeVerifier: VERIFIER, redirectUri: REDIRECT_URI });

        expect(result.user).toEqual({ email: USER.email, id: USER.id, image: null, name: USER.name });
        expect(sessions.get(result.token)?.userId).toBe(USER.id);
    });

    it.each([
        [REDIRECT_URI, "extension"],
        [MOBILE_REDIRECT_URI, "mobile"],
        [NATIVE_REDIRECT_URI, "desktop"],
    ])("records on the session which app the code for %s was issued for", async (redirectUri, clientGrant) => {
        const { sessions, store } = createStore();
        const { code } = await authorize(store, { redirectUri, trustedRedirectUris: [redirectUri] });
        const result = await exchangeExtensionCode(store, { code, codeVerifier: VERIFIER, redirectUri });

        expect(sessions.get(result.token)?.clientGrant).toBe(clientGrant);
    });

    it("is single use: a replayed code fails even with the right verifier", async () => {
        const { sessions, store } = createStore();
        const { code } = await authorize(store);

        await exchangeExtensionCode(store, { code, codeVerifier: VERIFIER, redirectUri: REDIRECT_URI });
        await expect(exchangeExtensionCode(store, { code, codeVerifier: VERIFIER, redirectUri: REDIRECT_URI })).rejects.toMatchObject({
            code: "invalid_grant",
            name: "ExtensionGrantError",
        });
        expect(sessions.size).toBe(1);
    });

    it("rejects an expired code", async () => {
        const { sessions, store } = createStore();
        const { code } = await authorize(store, { now: 0 });

        await expect(exchangeExtensionCode(store, { code, codeVerifier: VERIFIER, now: CODE_TTL_MS, redirectUri: REDIRECT_URI })).rejects.toMatchObject({
            code: "invalid_grant",
            name: "ExtensionGrantError",
        });
        expect(sessions.size).toBe(0);
    });

    it("rejects a verifier that does not hash to the challenge, and burns the code", async () => {
        const { sessions, store } = createStore();
        const { code } = await authorize(store);

        await expect(exchangeExtensionCode(store, { code, codeVerifier: "w".repeat(64), redirectUri: REDIRECT_URI })).rejects.toMatchObject({
            code: "invalid_grant",
            name: "ExtensionGrantError",
        });
        // The right verifier no longer helps: one failed try consumed it.
        await expect(exchangeExtensionCode(store, { code, codeVerifier: VERIFIER, redirectUri: REDIRECT_URI })).rejects.toMatchObject({
            code: "invalid_grant",
            name: "ExtensionGrantError",
        });
        expect(sessions.size).toBe(0);
    });

    it("rejects a redirect URI other than the one the code was issued for", async () => {
        const { store } = createStore();
        const { code } = await authorize(store, { trustedRedirectUris: [REDIRECT_URI, OTHER_REDIRECT_URI] });

        await expect(exchangeExtensionCode(store, { code, codeVerifier: VERIFIER, redirectUri: OTHER_REDIRECT_URI })).rejects.toMatchObject({
            code: "invalid_grant",
            name: "ExtensionGrantError",
        });
    });

    it("rejects an unknown or malformed code without touching the store", async () => {
        const { store } = createStore();

        await expect(exchangeExtensionCode(store, { code: "x".repeat(43), codeVerifier: VERIFIER, redirectUri: REDIRECT_URI })).rejects.toMatchObject({
            code: "invalid_grant",
            name: "ExtensionGrantError",
        });
        await expect(exchangeExtensionCode(store, { code: "not a code", codeVerifier: VERIFIER, redirectUri: REDIRECT_URI })).rejects.toMatchObject({
            code: "invalid_grant",
            name: "ExtensionGrantError",
        });
    });

    it("re-checks the user: banned between approval and exchange means no session", async () => {
        const users = [{ ...USER }];
        const { sessions, store } = createStore(users);
        const { code } = await authorize(store);

        users[0]!.banned = true;

        await expect(exchangeExtensionCode(store, { code, codeVerifier: VERIFIER, redirectUri: REDIRECT_URI })).rejects.toMatchObject({
            code: "access_denied",
            name: "ExtensionGrantError",
        });
        expect(sessions.size).toBe(0);
    });
});

describe("the proof an app's session inherits", () => {
    it.each([
        ["the approving sign-in's own", { authenticatedAt: 5, secondFactorAt: 6, secondFactorKind: "totp" as const, signInMethod: "magic_link" }],
        ["none, when the approving session proved nothing", undefined],
    ])("is %s", async (_name, proof) => {
        const { sessions, store } = createStore();
        const { code } = await authorize(store, { session: { id: WEB_SESSION, ...(proof && { proof }) } });
        const { token } = await exchangeExtensionCode(store, { code, codeVerifier: VERIFIER, redirectUri: REDIRECT_URI });

        expect(sessions.get(token)?.proof).toStrictEqual(proof ?? {});
    });
});

describe("mintExtensionAccessToken", () => {
    const signIn = async () => {
        const context = createStore();
        const { code } = await authorize(context.store);
        const { token } = await exchangeExtensionCode(context.store, { code, codeVerifier: VERIFIER, redirectUri: REDIRECT_URI });

        return { ...context, token };
    };

    it("signs the session user with iss/aud pinned to the backend origin", async () => {
        const { signed, store, token } = await signIn();
        const result = await mintExtensionAccessToken(store, { now: 5_000_000, origin: ORIGIN, token });

        expect(result.token).toBe("jwt-1");
        // `gsid`, never `sid`: the sign-in it stands for reaches procedures as `grantSessionId`, not `sessionId`.
        expect(signed[0]).toMatchObject({ aud: ORIGIN, email: USER.email, gsid: "sid-1", iat: 5000, iss: ORIGIN, sub: USER.id });
        expect(signed[0]).not.toHaveProperty("sid");
    });

    it("refuses a session an organization's rule refuses, with a reason the app can tell from a suspension", async () => {
        const { signed, store, token } = await signIn();
        const refusals = [{ organizationId: "org-1", organizationName: "Acme", reason: "two_factor" as const }];

        await expect(
            mintExtensionAccessToken(store, {
                access: async () => {
                    return { refusals, status: "refused" };
                },
                origin: ORIGIN,
                token,
            }),
        ).rejects.toMatchObject({
            code: "access_denied",
            message: expect.stringContaining("Acme"),
            reason: "organization_rule",
            status: 403,
        });
        expect(signed).toHaveLength(0);

        await expect(
            mintExtensionAccessToken(store, {
                access: async () => {
                    return { status: "ok" };
                },
                origin: ORIGIN,
                token,
            }),
        ).resolves.toMatchObject({
            token: "jwt-1",
        });
    });

    it("rejects an unknown, expired or revoked session", async () => {
        const { sessions, store, token } = await signIn();

        await expect(mintExtensionAccessToken(store, { origin: ORIGIN, token: "nope" })).rejects.toMatchObject({
            code: "invalid_token",
            name: "ExtensionGrantError",
        });
        await expect(mintExtensionAccessToken(store, { now: sessions.get(token)!.expiresAt.getTime(), origin: ORIGIN, token })).rejects.toMatchObject({
            code: "invalid_token",
            name: "ExtensionGrantError",
        });

        await revokeExtensionSession(store, token);
        await expect(mintExtensionAccessToken(store, { origin: ORIGIN, token })).rejects.toMatchObject({ code: "invalid_token", name: "ExtensionGrantError" });
    });

    it("slides the session forward once it is a day old", async () => {
        const { sessions, store, token } = await signIn();
        const issuedExpiry = sessions.get(token)!.expiresAt.getTime();

        await mintExtensionAccessToken(store, { origin: ORIGIN, token });
        expect(sessions.get(token)!.expiresAt.getTime()).toBe(issuedExpiry);

        const twoDaysLater = Date.now() + 2 * 86_400_000;

        await mintExtensionAccessToken(store, { now: twoDaysLater, origin: ORIGIN, token });
        expect(sessions.get(token)!.expiresAt.getTime()).toBe(twoDaysLater + 7 * 86_400_000);
    });
});
