/* eslint-disable sonarjs/no-hardcoded-ip -- public addresses are what is judged here, and the ranges kept for examples are refused */
import { createHmac } from "node:crypto";

import type { BetterAuthPlugin } from "better-auth";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { createAuthEndpoint } from "better-auth/api";
import { setSessionCookie } from "better-auth/cookies";
import { magicLink, organization, twoFactor } from "better-auth/plugins";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AccessReader } from "../organization-security/access-reader";
import type { SessionSignIn, SignInRule } from "../organization-security/rules";
import { judgeSignIn } from "../organization-security/rules";
import {
    isOpenToRefusedSession,
    organizationAccessGuard,
    PASSWORDLESS_SETUP_WINDOW_MS,
    proofForNewSession,
    rememberPasskeyVerification,
    SESSION_PROOF_FIELDS,
} from "./organization-access-guard";

/** The guard against the real better-auth routes: which sign-ins prove what, what a refused session may call, and the step-up's lockout. */
const BASE = "https://app.test";
const EMAIL = "ada@example.com";
const ENDED_COOKIE = /max-age=0/iu;
const PASSWORD = "correct horse battery";

interface Row {
    [column: string]: unknown;
    id: string;
}

/** Stands in for the passkey plugin's route: the same path and the same two steps, the verified ceremony aside. */
const passkeyRoute = {
    endpoints: {
        fakePasskey: createAuthEndpoint("/passkey/verify-authentication", { method: "POST" }, async (ctx) => {
            const [user] = (await ctx.context.adapter.findMany({ model: "user" })) as { id: string }[];

            rememberPasskeyVerification({ ctx, verification: { authenticationInfo: { userVerified: ctx.headers?.get("x-verified") === "yes" } } });

            const session = await ctx.context.internalAdapter.createSession(user!.id);

            await setSessionCookie(ctx, { session, user: user as never });

            return ctx.json({ ok: true });
        }),
        fakePasskeyRemoval: createAuthEndpoint("/passkey/delete-passkey", { method: "POST" }, async (ctx) => ctx.json({ ok: true })),
    },
    id: "fake-passkey",
    schema: { passkey: { fields: { userId: { type: "string" } } } },
} satisfies BetterAuthPlugin;

const createWorld = () => {
    const database: Record<string, Row[]> = {
        account: [],
        invitation: [],
        member: [],
        organization: [],
        passkey: [],
        session: [],
        twoFactor: [],
        user: [],
        verification: [],
    };
    const rule: { current?: SignInRule; ipRanges?: string[]; isOwner?: boolean } = {};
    const links: string[] = [];
    const changes: boolean[] = [];
    /** The `Accept-Language` of the request that changed it, `null` for none. */
    const changeLanguages: (string | null)[] = [];
    let cookies = new Map<string, string>();

    const read: AccessReader = async (subject) => {
        const session = subject.kind === "session" ? database.session!.find((row) => row.id === subject.sessionId) : undefined;

        if (!session) {
            return { status: "gone" };
        }

        const user = database.user!.find((row) => row.id === session.userId);
        const without = subject.kind === "session" ? subject.without : undefined;
        const signIn = {
            impersonated: false,
            kind: "session",
            ...(without !== "second_factor" && {
                secondFactorAt: session.secondFactorAt as number | undefined,
                secondFactorKind: session.secondFactorKind as SessionSignIn["secondFactorKind"],
            }),
            signInMethod: session.signInMethod as string | undefined,
            startedAt: Date.now(),
        } satisfies SessionSignIn;
        const twoFactorEnabled = without === undefined && Boolean(user?.twoFactorEnabled);
        const refusals = judgeSignIn(
            [
                {
                    isOwner: rule.isOwner,
                    organizationId: "org-1",
                    organizationName: "Acme",
                    signInRule: rule.current,
                    ...(rule.ipRanges && { ipRanges: rule.ipRanges }),
                },
            ],
            signIn,
            { twoFactorEnabled },
            { address: subject.address, now: Date.now() },
        );

        return refusals.length > 0 ? { refusals, status: "refused" } : { status: "ok" };
    };

    const auth = betterAuth({
        baseURL: BASE,
        database: memoryAdapter(database),
        emailAndPassword: { enabled: true },
        plugins: [
            magicLink({
                sendMagicLink: async ({ url }) => {
                    links.push(url);
                },
            }),
            organization(),
            twoFactor({ allowPasswordless: true }),
            passkeyRoute,
            organizationAccessGuard({
                onTwoFactorChanged: async ({ enabled, headers }) => {
                    changes.push(enabled);
                    changeLanguages.push(headers?.get("accept-language") ?? null);
                },
                read,
            }),
        ],
        rateLimit: { enabled: false },
        secret: "test-secret-test-secret-test-secret-00",
        session: { additionalFields: { ...SESSION_PROOF_FIELDS } },
    });

    const send = async (request: Request): Promise<{ body: Record<string, unknown> | null; status: number }> => {
        const response = await auth.handler(request);

        for (const cookie of response.headers.getSetCookie()) {
            const [pair = ""] = cookie.split(";", 1);
            const at = pair.indexOf("=");
            const value = pair.slice(at + 1);

            if (value === "" || ENDED_COOKIE.test(cookie)) {
                cookies.delete(pair.slice(0, at));
            } else {
                cookies.set(pair.slice(0, at), value);
            }
        }

        return { body: (await response.json().catch(() => null)) as Record<string, unknown> | null, status: response.status };
    };
    const headers = (extra: Record<string, string> = {}) => {
        return { cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join("; "), origin: BASE, ...extra };
    };
    const post = async (path: string, body: unknown = {}, extra: Record<string, string> = {}) =>
        await send(
            new Request(`${BASE}/api/auth${path}`, {
                body: JSON.stringify(body),
                headers: headers({ "content-type": "application/json", ...extra }),
                method: "POST",
            }),
        );
    const get = async (url: string) => await send(new Request(url.startsWith("http") ? url : `${BASE}/api/auth${url}`, { headers: headers() }));

    return {
        changeLanguages,
        changes,
        database,
        forgetCookies: () => {
            cookies = new Map();
        },
        get,
        post,
        rule,
        /** The newest session row. */
        session: () => database.session!.at(-1)!,
        signInByLink: async () => {
            await post("/sign-in/magic-link", { email: EMAIL });

            return await get(links.at(-1)!);
        },
        signUp: async () => await post("/sign-up/email", { email: EMAIL, name: "Ada", password: PASSWORD }),
    };
};

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

/** The six digits an authenticator app shows now for the secret in the setup address (RFC 6238, SHA-1, 30 seconds). */
const codeOf = (secret: string): string => {
    const bits = [...secret.replaceAll("=", "")].map((letter) => BASE32.indexOf(letter).toString(2).padStart(5, "0")).join("");
    const key = Buffer.from((bits.match(/.{8}/gu) ?? []).map((byte) => Number.parseInt(byte, 2)));
    const counter = Buffer.alloc(8);

    counter.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30_000)));

    const digest = createHmac("sha1", key).update(counter).digest();

    return String((digest.readUInt32BE(digest.at(-1)! % 16) % 2 ** 31) % 1_000_000).padStart(6, "0");
};

/** Turns two-factor on in the current session and returns a function that makes the code of the moment. */
const enableTwoFactor = async (world: ReturnType<typeof createWorld>, password?: string) => {
    const { body } = await world.post("/two-factor/enable", password === undefined ? {} : { password });
    const secret = new URL(String(body?.totpURI)).searchParams.get("secret")!;
    const verified = await world.post("/two-factor/verify-totp", { code: codeOf(secret) });

    expect(verified.status).toBe(200);

    return () => codeOf(secret);
};

describe("the organization access guard", () => {
    let world: ReturnType<typeof createWorld>;

    beforeEach(() => {
        world = createWorld();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("records a password sign-in with no second factor", async () => {
        await world.signUp();

        expect(world.session()).toMatchObject({ authenticatedAt: expect.any(Number), signInMethod: "password" });
        expect(world.session().secondFactorAt ?? null).toBeNull();
    });

    it("records the code of a password sign-in as its second factor", async () => {
        await world.signUp();

        const code = await enableTwoFactor(world, PASSWORD);

        expect(world.session()).toMatchObject({ secondFactorKind: "totp" });

        world.forgetCookies();

        const challenge = await world.post("/sign-in/email", { email: EMAIL, password: PASSWORD });

        expect(challenge.body).toMatchObject({ twoFactorRedirect: true });

        await world.post("/two-factor/verify-totp", { code: code() });

        expect(world.session()).toMatchObject({ secondFactorAt: expect.any(Number), secondFactorKind: "totp", signInMethod: "password" });
    });

    it("refuses a magic link sign-in until its code is confirmed, then lets it through", async () => {
        await world.signUp();

        const code = await enableTwoFactor(world, PASSWORD);

        world.rule.current = "strong";
        world.forgetCookies();
        await world.signInByLink();

        expect(world.session()).toMatchObject({ signInMethod: "magic_link" });

        const refused = await world.get("/organization/list");

        expect(refused).toMatchObject({ body: { code: "ORGANIZATION_ACCESS_REFUSED" }, status: 403 });
        await expect(world.get("/get-session")).resolves.toMatchObject({ status: 200 });

        await expect(world.post("/two-factor/verify-totp", { code: code() })).resolves.toMatchObject({ status: 200 });
        await expect(world.get("/organization/list")).resolves.toMatchObject({ status: 200 });
    });

    it("does not take the remembered device for a second factor", async () => {
        await world.signUp();

        const code = await enableTwoFactor(world, PASSWORD);

        world.forgetCookies();
        await world.post("/sign-in/email", { email: EMAIL, password: PASSWORD });
        await world.post("/two-factor/verify-totp", { code: code(), trustDevice: true });
        await world.post("/sign-out");

        const remembered = await world.post("/sign-in/email", { email: EMAIL, password: PASSWORD });

        expect(remembered.body).not.toHaveProperty("twoFactorRedirect");
        expect(world.session().secondFactorKind ?? null).toBeNull();
    });

    it("lets a refused member set two-factor up, and the setup satisfies the rule", async () => {
        await world.signUp();
        world.rule.current = "strong";

        await expect(world.get("/organization/list")).resolves.toMatchObject({ status: 403 });
        await enableTwoFactor(world, PASSWORD);
        await expect(world.get("/organization/list")).resolves.toMatchObject({ status: 200 });
    });

    it.each(["yes", "no"])("counts a passkey only when it checked the person (%s)", async (verified) => {
        await world.signUp();
        world.rule.current = "strong";
        world.forgetCookies();
        await world.post("/passkey/verify-authentication", {}, { "x-verified": verified });

        expect(world.session()).toMatchObject({ signInMethod: "passkey" });
        await expect(world.get("/organization/list")).resolves.toMatchObject({ status: verified === "yes" ? 200 : 403 });
    });

    it("keeps the proof when a password change replaces the session", async () => {
        await world.signUp();
        await enableTwoFactor(world, PASSWORD);
        world.rule.current = "strong";

        const changed = await world.post("/change-password", { currentPassword: PASSWORD, newPassword: "another long password", revokeOtherSessions: true });

        expect(changed.status).toBe(200);
        expect(world.database.session).toHaveLength(1);
        expect(world.session()).toMatchObject({ secondFactorKind: "totp", signInMethod: "password" });
        await expect(world.get("/organization/list")).resolves.toMatchObject({ status: 200 });
    });

    it("locks the code after ten wrong ones in an open session, the right one included, for fifteen minutes", async () => {
        await world.signUp();

        const code = await enableTwoFactor(world, PASSWORD);

        world.forgetCookies();
        await world.signInByLink();

        for (let attempt = 0; attempt < 10; attempt += 1) {
            await expect(world.post("/two-factor/verify-totp", { code: "000000" })).resolves.toMatchObject({ status: 401 });
        }

        await expect(world.post("/two-factor/verify-totp", { code: code() })).resolves.toMatchObject({
            body: { code: "ACCOUNT_TEMPORARILY_LOCKED" },
            status: 429,
        });
        expect(world.session().secondFactorKind ?? null).toBeNull();

        vi.useFakeTimers({ now: Date.now() + 15 * 60 * 1000 + 1000, toFake: ["Date"] });
        await expect(world.post("/two-factor/verify-totp", { code: code() })).resolves.toMatchObject({ status: 200 });
        expect(world.database.twoFactor![0]).toMatchObject({ failedVerificationCount: 0 });
    });

    it("counts codes sent at the same time one by one", async () => {
        await world.signUp();
        await enableTwoFactor(world, PASSWORD);
        world.forgetCookies();
        await world.signInByLink();

        const answers = await Promise.all(Array.from({ length: 30 }, async () => await world.post("/two-factor/verify-totp", { code: "000000" })));

        expect(answers.filter((answer) => answer.status === 401).length).toBeLessThanOrEqual(10);
    });

    it("counts parallel codes one by one also right after a lock ran out", async () => {
        await world.signUp();
        await enableTwoFactor(world, PASSWORD);
        world.forgetCookies();
        await world.signInByLink();
        Object.assign(world.database.twoFactor![0]!, { failedVerificationCount: 11, lockedUntil: new Date(Date.now() - 1000) });

        const answers = await Promise.all(Array.from({ length: 30 }, async () => await world.post("/two-factor/verify-totp", { code: "000000" })));

        expect(answers.filter((answer) => answer.status === 401).length).toBeLessThanOrEqual(10);
        expect(answers.some((answer) => answer.status === 429)).toBe(true);
    });

    it("tells the account's address when two-factor is turned on or off, and not of a code", async () => {
        await world.signUp();

        const code = await enableTwoFactor(world, PASSWORD);

        expect(world.changes).toStrictEqual([true]);
        await world.post("/two-factor/verify-totp", { code: code() });
        await world.post("/two-factor/disable", { password: "wrong password" });
        expect(world.changes).toStrictEqual([true]);
        await world.post("/two-factor/disable", { password: PASSWORD });
        expect(world.changes).toStrictEqual([true, false]);
    });

    it("hands the language of the request that turned two-factor on or off to the mail about it", async () => {
        await world.signUp();

        const code = await enableTwoFactor(world, PASSWORD);

        await world.post("/two-factor/verify-totp", { code: code() });
        await world.post("/two-factor/disable", { password: PASSWORD }, { "accept-language": "de-AT,de;q=0.9" });

        expect(world.changeLanguages).toStrictEqual([null, "de-AT,de;q=0.9"]);
    });

    describe("an account without a password", () => {
        it("sets two-factor up only right after signing in", async () => {
            await world.signInByLink();
            vi.useFakeTimers({ now: Date.now() + PASSWORDLESS_SETUP_WINDOW_MS + 1000, toFake: ["Date"] });

            await expect(world.post("/two-factor/enable")).resolves.toMatchObject({ body: { code: "RECENT_SIGN_IN_REQUIRED" }, status: 403 });
        });

        it("needs a confirmed code to turn it off or read new backup codes", async () => {
            await world.signInByLink();
            await enableTwoFactor(world);
            world.forgetCookies();
            await world.signInByLink();

            await expect(world.post("/two-factor/disable")).resolves.toMatchObject({ body: { code: "SECOND_FACTOR_REQUIRED" }, status: 403 });
            await expect(world.post("/two-factor/generate-backup-codes")).resolves.toMatchObject({ body: { code: "SECOND_FACTOR_REQUIRED" }, status: 403 });
        });
    });

    it("does not let a member turn two-factor off while their organization requires it", async () => {
        await world.signUp();
        await enableTwoFactor(world, PASSWORD);
        world.rule.current = "strong";

        await expect(world.post("/two-factor/disable", { password: PASSWORD })).resolves.toMatchObject({
            body: { code: "TWO_FACTOR_REQUIRED_BY_ORGANIZATION" },
            status: 403,
        });

        world.rule.current = undefined;
        await expect(world.post("/two-factor/disable", { password: PASSWORD })).resolves.toMatchObject({ status: 200 });
    });

    it("leaves a refused session a way out of the organization", async () => {
        await world.signUp();
        await world.post("/organization/create", { name: "Acme", slug: "acme" });
        world.database.member!.push({
            createdAt: new Date(),
            id: "other",
            organizationId: world.database.organization![0]!.id,
            role: "owner",
            userId: "someone",
        });
        world.rule.current = "strong";

        await expect(world.post("/organization/leave", { organizationId: world.database.organization![0]!.id })).resolves.toMatchObject({ status: 200 });
    });

    it("leaves a session refused for its address no way around the rule: not out of the organization, nor to a new second factor", async () => {
        const inside = { "cf-connecting-ip": "8.8.8.8" };
        const outside = { "cf-connecting-ip": "9.9.9.9" };
        const refused = { body: { code: "ORGANIZATION_ACCESS_REFUSED" }, status: 403 };

        await world.signUp();
        world.rule.ipRanges = ["8.8.8.0/24"];

        await expect(world.post("/organization/leave", { organizationId: "org-1" }, outside)).resolves.toMatchObject(refused);
        await expect(world.post("/two-factor/enable", { password: PASSWORD }, outside)).resolves.toMatchObject(refused);
        await expect(world.post("/organization/create", { name: "A", slug: "a" }, outside)).resolves.toMatchObject(refused);
        await expect(world.post("/sign-out", {}, outside)).resolves.toMatchObject({ status: 200 });

        await world.signInByLink();

        const started = await world.post("/two-factor/enable", { password: PASSWORD }, inside);

        const secret = new URL(String(started.body?.totpURI)).searchParams.get("secret")!;

        // Begun inside, it is not finished outside either.
        await expect(world.post("/two-factor/verify-totp", { code: codeOf(secret) }, outside)).resolves.toMatchObject(refused);
        await expect(world.post("/two-factor/verify-totp", { code: codeOf(secret) }, inside)).resolves.toMatchObject({ status: 200 });
    });

    it("leaves an owner of an organization with an address list one second factor, and a member free to have none", async () => {
        const inside = { "cf-connecting-ip": "8.8.8.8" };
        const refused = { body: { code: "OWNER_NEEDS_SECOND_FACTOR" }, status: 403 };

        await world.signUp();
        await enableTwoFactor(world, PASSWORD);
        world.rule.ipRanges = ["8.8.8.0/24"];
        world.rule.isOwner = true;

        const userId = String(world.database.user![0]!.id);
        const disable = async () => await world.post("/two-factor/disable", { password: PASSWORD }, inside);

        await expect(disable()).resolves.toMatchObject(refused);

        world.database.passkey!.push({ id: "p1", userId });
        // Two-factor is on, so the passkey may go; then it is the last one.
        await expect(world.post("/passkey/delete-passkey", { id: "p1" }, inside)).resolves.toMatchObject({ status: 200 });
        await expect(disable()).resolves.toMatchObject({ status: 200 });
        await expect(world.post("/passkey/delete-passkey", { id: "p1" }, inside)).resolves.toMatchObject(refused);

        // Nor right after signing in with it, when the sign-in itself would still be let in from anywhere.
        await world.post("/passkey/verify-authentication", {}, { "x-verified": "yes" });
        expect(world.session()).toMatchObject({ secondFactorKind: "passkey" });
        await expect(world.post("/passkey/delete-passkey", { id: "p1" }, inside)).resolves.toMatchObject(refused);

        world.rule.isOwner = false;
        await expect(world.post("/passkey/delete-passkey", { id: "p1" }, inside)).resolves.toMatchObject({ status: 200 });
    });

    it("does not make an old sign-in young by setting two-factor up in it", async () => {
        await world.signUp();
        world.session().authenticatedAt = undefined;
        world.session().createdAt = new Date(Date.now() - 1000 * 3600);

        const { createdAt } = world.session();

        await enableTwoFactor(world, PASSWORD);
        expect(world.session()).toMatchObject({ authenticatedAt: new Date(createdAt as Date).getTime(), secondFactorKind: "totp" });
    });

    it("lets a member leave from anywhere with a second factor they prove now", async () => {
        const outside = { "cf-connecting-ip": "9.9.9.9" };

        await world.signUp();
        await world.post("/organization/create", { name: "Acme", slug: "acme" });

        const organizationId = world.database.organization![0]!.id;
        const code = await enableTwoFactor(world, PASSWORD);

        world.database.member!.push({ createdAt: new Date(), id: "other", organizationId, role: "owner", userId: "someone" });
        world.rule.ipRanges = ["8.8.8.0/24"];
        world.forgetCookies();
        await world.signInByLink();

        await expect(world.post("/organization/leave", { organizationId }, outside)).resolves.toMatchObject({
            body: { code: "SECOND_FACTOR_REQUIRED" },
            status: 403,
        });
        await world.post("/two-factor/verify-totp", { code: code() }, outside);
        await expect(world.post("/organization/leave", { organizationId }, outside)).resolves.toMatchObject({ status: 200 });
    });
});

describe(isOpenToRefusedSession, () => {
    it.each([
        "/organization/list",
        "/organization/invite-member",
        "/api-key/create",
        "/passkey/verify-registration",
        "/two-factor/disable",
        "/change-password",
        "/link-social",
        "/admin/list-users",
        "/device/approve",
        "/a-route-added-later",
    ])("closes %s", (path) => {
        expect(isOpenToRefusedSession(path)).toBe(false);
    });

    it.each(["/sign-out", "/get-session", "/callback/google", "/sign-in/email", "/organization/leave", "/two-factor/verify-totp"])("opens %s", (path) => {
        expect(isOpenToRefusedSession(path)).toBe(true);
    });
});

describe(proofForNewSession, () => {
    const context = { now: 1000, passkeyCheckedPerson: false };

    it("tells the installation's identity provider from a social one", () => {
        expect(proofForNewSession({ userId: "u" }, { ...context, path: "/callback/:id", providerId: "oidc" }).signInMethod).toBe("oidc");
        expect(proofForNewSession({ userId: "u" }, { ...context, path: "/callback/:id", providerId: "google" }).signInMethod).toBe("social");
        // An id token posted by a client went through no redirect of ours.
        expect(proofForNewSession({ userId: "u" }, { ...context, path: "/sign-in/social", providerId: "oidc" }).signInMethod).toBe("social");
    });

    it("carries a grant's inherited proof and starts nothing fresh for one that has none", () => {
        const proof = { authenticatedAt: 5, secondFactorAt: 6, secondFactorKind: "totp", signInMethod: "password" };

        expect(proofForNewSession({ clientGrant: "mobile", userId: "u", ...proof }, context)).toStrictEqual(proof);
        expect(proofForNewSession({ clientGrant: "mobile", userId: "u" }, context)).toStrictEqual({});
    });

    it("never continues another person's session, and marks an impersonation", () => {
        const currentSession = { authenticatedAt: 1, secondFactorAt: 1, secondFactorKind: "totp", userId: "admin" };

        expect(proofForNewSession({ userId: "u" }, { ...context, currentSession, path: "/somewhere" })).toStrictEqual({});
        expect(proofForNewSession({ impersonatedBy: "admin", userId: "u" }, { ...context, currentSession })).toStrictEqual({
            authenticatedAt: 1000,
            signInMethod: "impersonation",
        });
    });
});
