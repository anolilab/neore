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

    return { get: () => stub, idFromName: (name: string) => name };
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

    it("refuses an admin's /admin/remove-user and keeps the target intact", async () => {
        expect.assertions(4);

        const { auth, db } = await createTestAuth();
        const target = await signUp(auth, "target@example.com");
        const admin = await signUp(auth, "boss@example.com");

        db.user!.find((row) => row.id === admin.userId)!.role = "admin";

        const response = await auth.handler(post("/admin/remove-user", { userId: target.userId }, admin.cookie));

        expect(response.status).toBeGreaterThanOrEqual(400);
        expect(db.user!.some((row) => row.id === target.userId)).toBe(true);
        expect(db.account!.some((row) => row.userId === target.userId)).toBe(true);
        expect(db.session!.some((row) => row.userId === target.userId)).toBe(true);
    });

    it("refuses the admin plane's removeUser before it deletes anything, and keeps the other actions", async () => {
        expect.assertions(6);

        const { auth, db } = await createTestAuth();
        const { userId } = await signUp(auth);

        db.member!.push({ id: "m1", organizationId: "o1", role: "owner", userId });

        const plane = withoutAdminRemoveUser(createAuthAdmin(auth as never));

        await expect(plane.removeUser!({ userId })).rejects.toMatchObject({ code: "FORBIDDEN", message: expect.stringContaining(USER_DELETE_REFUSED) });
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

    it("refuses a user nobody converted, whatever the request says", async () => {
        expect.assertions(3);

        const { auth, db } = await createTestAuth();
        const victim = await signUp(auth, "victim@example.com");
        const attacker = await auth.handler(post("/sign-in/anonymous", {}));
        const forged = new Request(`${SITE}/api/auth/delete-anonymous-user`, {
            body: JSON.stringify({ guestId: victim.userId, userId: victim.userId }),
            headers: { "content-type": "application/json", cookie: cookieOf(attacker), origin: SITE, "x-lunora-guest-conversion": victim.userId },
            method: "POST",
        });
        const response = await auth.handler(forged);

        expect(response.status).toBeGreaterThanOrEqual(400);
        expect(db.user!.some((row) => row.id === victim.userId)).toBe(true);
        expect(db.account!.some((row) => row.userId === victim.userId)).toBe(true);
    });

    it("wires the hook into the options the builder reads", async () => {
        expect.assertions(1);

        const { buildAuthConfig } = await import("../auth");
        const config = buildAuthConfig({ AUTH_SECRET: "s".repeat(48), DB: {} as never, SHARD: fakeShardNamespace() as never });

        expect(config.databaseHooks?.user?.delete?.before).toBeTypeOf("function");
    });
});
