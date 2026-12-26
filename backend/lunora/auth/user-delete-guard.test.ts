/**
 * A better-auth user delete leaves the account's data behind, so none may happen except a converted guest's.
 *
 * Drives a REAL better-auth instance from `buildAuthConfig` (memory adapter, a fake shard namespace) through
 * better-auth's own delete (`internalAdapter.deleteUser`), its admin route, Lunora's admin plane
 * (`createAuthAdmin` + `withoutAdminRemoveUser`, as `src/server.ts` wires it) and a guest's conversion.
 */
import { createAuthAdmin } from "@lunora/auth/worker";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { USER_DELETE_REFUSED, withoutAdminRemoveUser } from "./user-delete-guard";

const SITE = "http://localhost:3000";
const PASSWORD = "a-long-enough-password"; // secret-scanner:allow

const fakeShardNamespace = () => {
    const stub = { fetch: async () => Response.json({ result: null }) };

    const namespace = { get: () => stub, idFromName: (name: string) => name, jurisdiction: () => namespace };

    return namespace;
};

const post = (path: string, body: object, cookie?: string) =>
    new Request(`${SITE}/api/auth${path}`, {
        body: JSON.stringify(body),
        headers: { "content-type": "application/json", origin: SITE, ...(cookie && { cookie }) },
        method: "POST",
    });

const cookieOf = (response: Response): string =>
    response.headers
        .getSetCookie()
        .map((value) => value.split(";", 1)[0])
        .join("; ");

describe("user delete guard", { timeout: 30_000 }, () => {
    beforeEach(() => {
        vi.resetModules();
        vi.stubEnv("SITE_URL", SITE);
        vi.stubEnv("SIGNUP_INVITE_ONLY", "false");
    });

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    const createTestAuth = async () => {
        const { buildAuthConfig } = await import("../auth");
        const db: Record<string, Record<string, unknown>[]> = {};
        const auth = betterAuth({
            ...buildAuthConfig({ AUTH_SECRET: "s".repeat(48), DB: {} as never, SHARD: fakeShardNamespace() as never }),
            baseURL: SITE,
            database: memoryAdapter(db),
        });

        const { tables } = await auth.$context;

        for (const table of Object.values(tables)) {
            db[table.modelName] ??= [];
        }

        return { auth, db };
    };

    /** A member with a password account and a session. */
    const signUp = async (auth: Awaited<ReturnType<typeof createTestAuth>>["auth"], email = "member@example.com") => {
        const response = await auth.handler(post("/sign-up/email", { email, name: "Member", password: PASSWORD }));

        return { cookie: cookieOf(response), userId: ((await response.json()) as { user: { id: string } }).user.id };
    };

    it("refuses better-auth's own user delete and leaves the user, account and session", async () => {
        expect.assertions(4);

        const { auth, db } = await createTestAuth();
        const { userId } = await signUp(auth);
        const { internalAdapter } = await auth.$context;

        await expect(internalAdapter.deleteUser(userId)).rejects.toMatchObject({ body: { code: USER_DELETE_REFUSED } });
        expect(db.user).toHaveLength(1);
        expect(db.account).toHaveLength(1);
        expect(db.session).toHaveLength(1);
    });

    it.each(["/admin/ban-user", "/admin/remove-user", "/admin/update-user"])("answers 404 to an admin's %s and keeps the target intact", async (path) => {
        expect.assertions(5);

        const { auth, db } = await createTestAuth();
        const target = await signUp(auth, "target@example.com");
        const admin = await signUp(auth, "boss@example.com");

        db.user!.find((row) => row.id === admin.userId)!.role = "admin";

        const response = await auth.handler(post(path, { data: { banned: true }, userId: target.userId }, admin.cookie));

        // Disabled outright (`disabledPaths`): refused before the handler, so not even the hook runs.
        expect(response.status).toBe(404);
        expect(db.user!.some((row) => row.id === target.userId)).toBe(true);
        expect(db.user!.find((row) => row.id === target.userId)!.banned).not.toBe(true);
        expect(db.account!.some((row) => row.userId === target.userId)).toBe(true);
        expect(db.session!.some((row) => row.userId === target.userId)).toBe(true);
    });

    it("refuses the admin plane's removeUser before it deletes anything, and keeps the other actions", async () => {
        expect.assertions(7);

        const { auth, db } = await createTestAuth();
        const { userId } = await signUp(auth);

        db.member!.push({ id: "m1", organizationId: "o1", role: "owner", userId });

        const plane = withoutAdminRemoveUser(createAuthAdmin(auth as never));

        const refusal = (await plane.removeUser!({ userId }).catch((error: unknown) => error)) as { toResponse: () => Response };
        const response = refusal.toResponse();

        expect(response.status).toBe(403);
        await expect(response.json()).resolves.toMatchObject({ error: { code: USER_DELETE_REFUSED, message: expect.stringContaining("account deletion") } });
        expect(db.user).toHaveLength(1);
        expect(db.account).toHaveLength(1);
        expect(db.session).toHaveLength(1);
        expect(db.member).toHaveLength(1);
        await expect(plane.listUsers({})).resolves.toMatchObject({ rows: [expect.objectContaining({ id: userId })] });
    });

    it("lets a converted guest go, and only once", async () => {
        expect.assertions(4);

        const { auth, db } = await createTestAuth();
        const guest = await auth.handler(post("/sign-in/anonymous", {}));
        const guestId = ((await guest.json()) as { user: { id: string } }).user.id;

        await auth.handler(post("/sign-up/email", { email: "member@example.com", name: "Member", password: PASSWORD }, cookieOf(guest)));

        expect(db.user!.some((row) => row.id === guestId)).toBe(false);
        expect(db.session!.some((row) => row.userId === guestId)).toBe(false);
        expect(db.user!.some((row) => row.email === "member@example.com")).toBe(true);

        // The allowance was consumed by that delete: the same id is refused if it ever came back.
        const { internalAdapter } = await auth.$context;

        db.user!.push({ email: "x@example.com", id: guestId, isAnonymous: true });
        await expect(internalAdapter.deleteUser(guestId)).rejects.toMatchObject({ body: { code: USER_DELETE_REFUSED } });
    });

    it("keeps a guest that calls /delete-anonymous-user on itself: the route is disabled, nothing is half-deleted", async () => {
        expect.assertions(4);

        const { auth, db } = await createTestAuth();
        const guest = await auth.handler(post("/sign-in/anonymous", {}));
        const guestId = ((await guest.json()) as { user: { id: string } }).user.id;
        const response = await auth.handler(post("/delete-anonymous-user", {}, cookieOf(guest)));

        expect(response.status).toBe(404);
        expect(db.user!.some((row) => row.id === guestId)).toBe(true);
        expect(db.session!.some((row) => row.userId === guestId)).toBe(true);
        expect(db.user).toHaveLength(1);
    });

    it("answers 404 to /admin/remove-user for a converting guest, and the conversion still deletes it once", async () => {
        expect.assertions(5);

        const { auth, db } = await createTestAuth();
        const admin = await signUp(auth, "boss@example.com");

        db.user!.find((row) => row.id === admin.userId)!.role = "admin";

        const guest = await auth.handler(post("/sign-in/anonymous", {}));
        const guestId = ((await guest.json()) as { user: { id: string } }).user.id;
        const removal = await auth.handler(post("/admin/remove-user", { userId: guestId }, admin.cookie));

        expect(removal.status).toBe(404);
        expect(db.user!.some((row) => row.id === guestId)).toBe(true);

        await auth.handler(post("/sign-up/email", { email: "member@example.com", name: "Member", password: PASSWORD }, cookieOf(guest)));

        expect(db.user!.some((row) => row.id === guestId)).toBe(false);
        expect(db.user!.some((row) => row.email === "member@example.com")).toBe(true);
        expect(db.user!.some((row) => row.id === admin.userId)).toBe(true);
    });

    it("starts the allowance's clock after a slow hand-over, not before it", async () => {
        expect.assertions(3);

        const { buildAuthOptions } = await import("../auth");
        const { refuseUserDelete } = await import("./user-delete-guard");
        let handOvers = 0;
        const db: Record<string, Record<string, unknown>[]> = {};
        const auth = betterAuth({
            ...buildAuthOptions({
                // Outlasts the allowance's whole life: a clock started before this would be spent when the plugin deletes the guest.
                onGuestConverted: async () => {
                    handOvers += 1;
                    vi.setSystemTime(Date.now() + 120_000);
                },
            }),
            baseURL: SITE,
            database: memoryAdapter(db),
            databaseHooks: { user: { delete: { before: async (user) => await refuseUserDelete(user) } } },
            secret: "s".repeat(48),
        });
        const { tables } = await auth.$context;

        for (const table of Object.values(tables)) {
            db[table.modelName] ??= [];
        }

        vi.useFakeTimers({ toFake: ["Date"] });

        try {
            const guest = await auth.handler(post("/sign-in/anonymous", {}));
            const guestId = ((await guest.json()) as { user: { id: string } }).user.id;

            await auth.handler(post("/sign-up/email", { email: "member@example.com", name: "Member", password: PASSWORD }, cookieOf(guest)));

            expect(handOvers).toBeGreaterThan(0);
            expect(db.user!.some((row) => row.id === guestId)).toBe(false);
            expect(db.user!.some((row) => row.email === "member@example.com")).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });

    it("refuses a user nobody converted, even right after another guest's conversion", async () => {
        expect.assertions(4);

        const { auth, db } = await createTestAuth();
        const victim = await signUp(auth, "victim@example.com");
        const guest = await auth.handler(post("/sign-in/anonymous", {}));

        await auth.handler(post("/sign-up/email", { email: "member@example.com", name: "Member", password: PASSWORD }, cookieOf(guest)));

        const { internalAdapter } = await auth.$context;

        // The conversion's allowance named the guest alone, and it is spent: the victim is not covered by it, and no header names it.
        await expect(internalAdapter.deleteUser(victim.userId)).rejects.toMatchObject({ body: { code: USER_DELETE_REFUSED } });
        expect(db.user!.some((row) => row.id === victim.userId)).toBe(true);
        expect(db.account!.some((row) => row.userId === victim.userId)).toBe(true);
        expect(db.session!.some((row) => row.userId === victim.userId)).toBe(true);
    });

    it("refuses the guest's delete once the allowance is older than a minute", async () => {
        expect.assertions(4);

        const { auth, db } = await createTestAuth();
        const { internalAdapter } = await auth.$context;
        // The module the auth instance uses: `beforeEach` resets modules, so a static import would fill another allowance map.
        const { allowGuestDelete } = await import("./user-delete-guard");
        const newGuest = async () => {
            const response = await auth.handler(post("/sign-in/anonymous", {}));
            const body = (await response.json()) as { user: { id: string } };

            return body.user.id;
        };
        const fresh = await newGuest();
        const stale = await newGuest();

        vi.useFakeTimers({ toFake: ["Date"] });

        try {
            // Control: the same grant, used at once, lets the delete through, so the refusal below is the expiry and not a missing grant.
            allowGuestDelete({ user: { id: fresh } }, { user: { id: "someone-else" } });
            await expect(internalAdapter.deleteUser(fresh)).resolves.toBeUndefined();
            expect(db.user!.some((row) => row.id === fresh)).toBe(false);

            allowGuestDelete({ user: { id: stale } }, { user: { id: "someone-else" } });
            vi.setSystemTime(Date.now() + 61_000);

            await expect(internalAdapter.deleteUser(stale)).rejects.toMatchObject({ body: { code: USER_DELETE_REFUSED } });
            expect(db.user!.some((row) => row.id === stale)).toBe(true);
        } finally {
            vi.useRealTimers();
        }
    });

    it("lets a guest go once when it converts through an OAuth callback", async () => {
        expect.assertions(4);

        vi.stubEnv("AUTH_GITHUB_CLIENT_ID", "gh-id");
        vi.stubEnv("AUTH_GITHUB_CLIENT_SECRET", "gh-secret");
        vi.stubGlobal("fetch", async (input: RequestInfo | URL): Promise<Response> => {
            const url = input instanceof Request ? input.url : String(input);

            switch (url) {
                case "https://api.github.com/user": {
                    return Response.json({ avatar_url: "", email: null, id: 42, login: "member", name: "Member" });
                }
                case "https://api.github.com/user/emails": {
                    return Response.json([{ email: "oauth@example.com", primary: true, verified: true, visibility: "public" }]);
                }
                case "https://github.com/login/oauth/access_token": {
                    return Response.json({ access_token: "at", scope: "read:user,user:email", token_type: "bearer" });
                }
                default: {
                    throw new Error(`unexpected fetch ${url}`);
                }
            }
        });

        try {
            const { auth, db } = await createTestAuth();
            const guest = await auth.handler(post("/sign-in/anonymous", {}));
            const guestId = ((await guest.json()) as { user: { id: string } }).user.id;
            const start = await auth.handler(post("/sign-in/social", { callbackURL: "/chat", provider: "github" }, cookieOf(guest)));
            const { url } = (await start.json()) as { url: string };
            const state = new URL(url).searchParams.get("state") ?? "";
            const cookie = `${cookieOf(guest)}; ${cookieOf(start)}`;
            const callback = await auth.handler(new Request(`${SITE}/api/auth/callback/github?code=code&state=${state}`, { headers: { cookie } }));

            expect(callback.status).toBe(302);
            expect(db.user!.some((row) => row.id === guestId)).toBe(false);
            expect(db.user!.some((row) => row.email === "oauth@example.com")).toBe(true);

            const { internalAdapter } = await auth.$context;

            db.user!.push({ email: "x@example.com", id: guestId, isAnonymous: true });
            await expect(internalAdapter.deleteUser(guestId)).rejects.toMatchObject({ body: { code: USER_DELETE_REFUSED } });
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it("wires the hook into the options the builder reads", async () => {
        expect.assertions(1);

        const { buildAuthConfig } = await import("../auth");
        const config = buildAuthConfig({ AUTH_SECRET: "s".repeat(48), DB: {} as never, SHARD: fakeShardNamespace() as never });

        expect(config.databaseHooks?.user?.delete?.before).toBeTypeOf("function");
    });
});
