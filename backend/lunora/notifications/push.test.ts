/**
 * The push procedures over `@lunora/notify`'s in-memory store. Not the
 * harness's `notify` option: `lunora/notify.ts` builds a fresh memory store per
 * ctx off D1, so subscriptions would not outlive one call. Each handler runs on
 * a harness ctx with one shared `createNotify` facade spliced in instead.
 */
import { createNotify, defineNotify, memorySubscriptionStore } from "@lunora/notify";
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LOCKED_THREAD_TITLE } from "../lib/thread-lock";
import schema from "../schema";
import {
    getPushSubscriptionStatus,
    listLivePushSubscriptions,
    loadPushNotification,
    MAX_PUSH_SUBSCRIPTIONS_PER_USER,
    sendPushForNotification,
    subscribePush,
    unsubscribePush,
} from "./push";
import { withoutSessions } from "../../test/signed-in";

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    const sessionFrom = async (context: { auth: { userId?: string | null } }) =>
        context.auth.userId ? { activeOrganization: null, id: context.auth.userId, isAdmin: false, userId: context.auth.userId } : null;

    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

const USER = "user-a";
const OTHER = "user-b";
const ENDPOINT = "https://fcm.googleapis.com/fcm/send/abc";
const KEYS = { auth: "auth", p256dh: "key" };

let harness: ReturnType<typeof lunoraTest>;
let push: ReturnType<typeof createNotify>["push"];

type Handler<R> = { handler: (ctx: object, args: Record<string, unknown>) => Promise<R> };

/** The session row the caller's token names. */
let signIn = "session-1";

const identityOf = (userId: string) => {
    return { sessionId: signIn, userId };
};

const call = async <R>(procedure: unknown, userId: string, args: Record<string, unknown>): Promise<R> =>
    await harness.run(
        async (ctx: object) => await (procedure as Handler<R>).handler({ ...ctx, auth: { getIdentity: async () => identityOf(userId), userId }, push }, args),
    );

const statusOf = async (userId: string, endpoint: string): Promise<boolean> => {
    const { subscribed } = await call<{ subscribed: boolean }>(getPushSubscriptionStatus, userId, { endpoint });

    return subscribed;
};

beforeEach(() => {
    vi.stubEnv("VAPID_PUBLIC_KEY", "public");
    vi.stubEnv("VAPID_PRIVATE_KEY", "private");
    harness = lunoraTest(schema as never);
    ({ push } = createNotify(
        defineNotify({ store: () => memorySubscriptionStore(), webPush: { vapidPrivateKey: "x", vapidPublicKey: "y", vapidSubject: "mailto:a@b.c" } }),
        {},
        { silent: true },
    ));
});

afterEach(() => {
    harness.close();
    vi.unstubAllEnvs();
});

describe("push subscriptions", () => {
    it("reads on only for the account holding this browser's subscription", async () => {
        await call(subscribePush, USER, { endpoint: ENDPOINT, keys: KEYS });

        expect(await statusOf(USER, ENDPOINT)).toBe(true);
        expect(await statusOf(USER, "https://fcm.googleapis.com/fcm/send/other")).toBe(false);
        expect(await statusOf(OTHER, ENDPOINT)).toBe(false);
    });

    it("reports an endpoint another account still holds as taken, and leaves it theirs", async () => {
        await call(subscribePush, USER, { endpoint: ENDPOINT, keys: KEYS });

        expect(await call(subscribePush, OTHER, { endpoint: ENDPOINT, keys: KEYS })).toStrictEqual({ taken: true });
        await call(unsubscribePush, OTHER, { endpoint: ENDPOINT });
        expect(await statusOf(USER, ENDPOINT)).toBe(true);
    });

    it("frees the endpoint on unsubscribe, and drops the replaced one after a key rotation", async () => {
        await call(subscribePush, USER, { endpoint: ENDPOINT, keys: KEYS });
        await call(subscribePush, USER, { endpoint: `${ENDPOINT}-new`, keys: KEYS, replacedEndpoint: ENDPOINT });

        expect(await statusOf(USER, ENDPOINT)).toBe(false);

        await call(unsubscribePush, USER, { endpoint: `${ENDPOINT}-new` });

        expect(await call(subscribePush, OTHER, { endpoint: `${ENDPOINT}-new`, keys: KEYS })).toStrictEqual({ taken: false });
    });

    it(`keeps at most ${String(MAX_PUSH_SUBSCRIPTIONS_PER_USER)} browsers, dropping the one not seen for longest`, async () => {
        vi.useFakeTimers();

        // Seeded straight into the store: the procedure's rate limit allows fewer calls than the cap.
        for (let index = 0; index < MAX_PUSH_SUBSCRIPTIONS_PER_USER; index += 1) {
            vi.setSystemTime(1000 + index);
            await push.register({ subscription: { endpoint: `${ENDPOINT}-${String(index)}`, keys: KEYS }, userId: USER });
        }

        vi.setSystemTime(2000);
        await call(subscribePush, USER, { endpoint: ENDPOINT, keys: KEYS });
        vi.useRealTimers();

        const devices = await push.list({ userId: USER });

        expect(devices).toHaveLength(MAX_PUSH_SUBSCRIPTIONS_PER_USER);
        expect(devices.map((device) => device.endpoint)).not.toContain(`${ENDPOINT}-0`);
        expect(devices.map((device) => device.endpoint)).toContain(ENDPOINT);
    });
});

const encode = (bytes: Uint8Array): string => Buffer.from(bytes).toString("base64url");

/** A P-256 pair in the form VAPID keys and a browser's subscription have: the raw public point and the raw private scalar. */
const keyPair = async (): Promise<{ privateKey: string; publicKey: string }> => {
    const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
    const [jwk, point] = await Promise.all([crypto.subtle.exportKey("jwk", pair.privateKey), crypto.subtle.exportKey("raw", pair.publicKey)]);

    return { privateKey: (jwk as JsonWebKey).d ?? "", publicKey: encode(new Uint8Array(point as ArrayBuffer)) };
};

describe("which browsers a push goes to", () => {
    let isUnreadable = false;
    let keys = KEYS;

    const startSession = async (expiresAt = Date.now() + 60_000): Promise<string> =>
        await harness.run(
            async (ctx: any) => await ctx.db.insert("session", { createdAt: 1, expiresAt, token: crypto.randomUUID(), updatedAt: 1, userId: USER }),
        );

    const subscribe = async (endpoint: string, sessionId: string): Promise<void> => {
        signIn = sessionId;
        await call(subscribePush, USER, { endpoint, keys });
    };

    /** The endpoints a push was posted to. */
    const send = async (posted: string[] = []): Promise<string[]> => {
        vi.stubGlobal("fetch", async (input: string | URL) => {
            const url = new URL(input);

            // The library looks the push service's address up first.
            if (url.pathname === "/dns-query") {
                // eslint-disable-next-line sonarjs/no-hardcoded-ip -- a public address, which the library's own check lets through
                return Response.json({ Answer: [{ data: "142.250.0.1", name: url.searchParams.get("name"), TTL: 60, type: 1 }], Status: 0 });
            }

            posted.push(url.href);

            return new Response(null, { status: 201 });
        });

        const notificationId = await harness.run(
            async (ctx: any) => await ctx.db.insert("notifications", { createdAt: 1, title: "Salary", type: "tool_approval", userId: USER }),
        );

        await harness.run(
            async (ctx: any) =>
                await (sendPushForNotification as unknown as Handler<null>).handler(
                    {
                        ...ctx,
                        push,
                        runQuery: async (_reference: unknown, args: Record<string, unknown>) =>
                            await ("notificationId" in args ? (loadPushNotification as unknown as Handler<unknown>) : listLive).handler(
                                { ...ctx, push, ...(isUnreadable && { db: withoutSessions(ctx.db) }) },
                                args,
                            ),
                    },
                    { notificationId, userId: USER },
                ),
        );

        return posted.toSorted((left, right) => left.localeCompare(right));
    };

    beforeEach(async () => {
        isUnreadable = false;

        const [{ privateKey: vapidPrivateKey, publicKey: vapidPublicKey }, browser] = await Promise.all([keyPair(), keyPair()]);

        keys = { auth: encode(crypto.getRandomValues(new Uint8Array(16))), p256dh: browser.publicKey };
        ({ push } = createNotify(
            defineNotify({ store: () => memorySubscriptionStore(), webPush: { vapidPrivateKey, vapidPublicKey, vapidSubject: "mailto:a@b.c" } }),
            {},
            { silent: true },
        ));
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    const listLive = listLivePushSubscriptions as unknown as Handler<string[]>;

    it("goes on only where the sign-in it was turned on in is still there, and again once that browser registers a new one", async () => {
        const ended = await startSession();

        await subscribe(`${ENDPOINT}-live`, await startSession());
        await subscribe(`${ENDPOINT}-expired`, await startSession(1));
        await subscribe(`${ENDPOINT}-ended`, ended);
        await harness.run(async (ctx: any) => await ctx.db.delete("session", ended));

        expect(await send()).toStrictEqual([`${ENDPOINT}-live`]);

        signIn = await startSession();
        // The browser signs in again: its subscription is known, but from another sign-in.
        expect(await call(getPushSubscriptionStatus, USER, { endpoint: `${ENDPOINT}-ended` })).toStrictEqual({ current: false, subscribed: true });
        await subscribe(`${ENDPOINT}-ended`, signIn);
        expect(await call(getPushSubscriptionStatus, USER, { endpoint: `${ENDPOINT}-ended` })).toStrictEqual({ current: true, subscribed: true });
        expect(await send()).toStrictEqual([`${ENDPOINT}-ended`, `${ENDPOINT}-live`]);
    });

    it("fails before it sends anything when the sign-ins cannot be read, so that the scheduler tries it again", async () => {
        await subscribe(ENDPOINT, await startSession());

        const posted: string[] = [];

        isUnreadable = true;

        await expect(send(posted)).rejects.toThrow("D1 is away");
        expect(posted).toStrictEqual([]);
        isUnreadable = false;
        await expect(send(posted)).resolves.toStrictEqual([ENDPOINT]);
    });
});

const loadPush = async (notificationId: unknown): Promise<Record<string, unknown> | null> =>
    await harness.run(
        async (ctx: object) =>
            await (loadPushNotification as unknown as Handler<Record<string, unknown> | null>).handler(ctx, { notificationId, userId: USER }),
    );

describe("the push for a notification linked to a chat", () => {
    const seed = async (lockedAt: number | undefined) =>
        await harness.run(async (ctx: any) => {
            const threadId = await ctx.db.insert("threads", { ...(lockedAt !== undefined && { lockedAt }), status: "regular", title: "Salary", userId: USER });

            return await ctx.db.insert("notifications", {
                body: "reply text",
                createdAt: 1,
                link: `/chat/${threadId}`,
                title: "Salary",
                type: "task",
                userId: USER,
            });
        });

    it("carries the generic title and no body once its chat is locked", async () => {
        const notificationId = await seed(Date.now());
        const pushed = await loadPush(notificationId);

        expect(pushed).toMatchObject({ link: expect.stringContaining("/chat/"), title: LOCKED_THREAD_TITLE, type: "task" });
        expect(pushed).not.toHaveProperty("body");
    });

    it("keeps the title and body of a chat that is not locked", async () => {
        const notificationId = await seed(undefined);

        expect(await loadPush(notificationId)).toMatchObject({ body: "reply text", title: "Salary" });
    });

    describe("a notification that was read before its push ran", () => {
        const insertRead = async (fields: Record<string, unknown>) =>
            await harness.run(
                async (ctx: any) =>
                    await ctx.db.insert("notifications", { createdAt: 1, readAt: 2, title: "Salary", type: "tool_approval", userId: USER, ...fields }),
            );

        it("is not pushed when it is a host-run thread's permission row", async () => {
            const notificationId = await insertRead({ dedupeKey: "host_permission:stream-1:4" });

            expect(await loadPush(notificationId)).toBeNull();
        });

        it("is pushed when it is the same row still unread", async () => {
            const notificationId = await insertRead({ dedupeKey: "host_permission:stream-1:4", readAt: undefined });

            expect(await loadPush(notificationId)).toMatchObject({ title: "Salary", type: "tool_approval" });
        });

        it("carries its key, which the phone push reads the pause's stream from, and no key for a row that has none", async () => {
            const keyed = await insertRead({ dedupeKey: "host_permission:stream-1:4", readAt: undefined });
            const unkeyed = await insertRead({ readAt: undefined });

            expect(await loadPush(keyed)).toMatchObject({ dedupeKey: "host_permission:stream-1:4" });
            expect(await loadPush(unkeyed)).not.toHaveProperty("dedupeKey");
        });

        it("is still pushed for any other row, as before", async () => {
            const withoutKey = await insertRead({});
            const otherKey = await insertRead({ dedupeKey: "tool_approval:abc" });

            expect(await loadPush(withoutKey)).toMatchObject({ type: "tool_approval" });
            expect(await loadPush(otherKey)).toMatchObject({ type: "tool_approval" });
        });
    });
});

describe("the push for a notification, by the person's switches", () => {
    const insert = async (fields: Record<string, unknown>, userId = USER) =>
        await harness.run(async (ctx: any) => await ctx.db.insert("notifications", { createdAt: 1, title: "Release", userId, ...fields }));

    const setSwitches = async (switches: Record<string, boolean>) =>
        await harness.run(async (ctx: any) => await ctx.db.insert("userSettings", { userId: USER, ...switches }));

    it("pushes everything for an account that never chose", async () => {
        expect(await loadPush(await insert({ outcome: "success", type: "task" }))).not.toBeNull();
        expect(await loadPush(await insert({ outcome: "failure", type: "task" }))).not.toBeNull();
        expect(await loadPush(await insert({ type: "tool_approval" }))).not.toBeNull();
    });

    it("sends nothing for a finished run once finished is off, and still pushes an approval, a question, a failure and the brief", async () => {
        await setSwitches({ pushFinishedEnabled: false });

        expect(await loadPush(await insert({ outcome: "success", type: "task" }))).toBeNull();
        expect(await loadPush(await insert({ outcome: "success", type: "sub_agent" }))).toBeNull();
        expect(await loadPush(await insert({ type: "tool_approval" }))).not.toBeNull();
        expect(await loadPush(await insert({ type: "ask_user" }))).not.toBeNull();
        expect(await loadPush(await insert({ type: "secret_request" }))).not.toBeNull();
        expect(await loadPush(await insert({ dedupeKey: "host_permission:stream-1:4", type: "tool_approval" }))).not.toBeNull();
        expect(await loadPush(await insert({ outcome: "failure", type: "task" }))).not.toBeNull();
        expect(await loadPush(await insert({ type: "daily_brief" }))).not.toBeNull();
    });

    it("sends nothing for a failure once failed is off, and nothing for a wait once input is off", async () => {
        await setSwitches({ pushFailedEnabled: false, pushInputEnabled: false });

        expect(await loadPush(await insert({ outcome: "failure", type: "trigger" }))).toBeNull();
        expect(await loadPush(await insert({ type: "tool_approval" }))).toBeNull();
        expect(await loadPush(await insert({ outcome: "success", type: "trigger" }))).not.toBeNull();
    });

    it("governs a task round that needs review by the needs-you switch, not the failed one", async () => {
        await setSwitches({ pushFailedEnabled: false });

        expect(await loadPush(await insert({ outcome: "failure", type: "task", waitsForPerson: true }))).not.toBeNull();
        expect(await loadPush(await insert({ outcome: "failure", type: "task" }))).toBeNull();

        await harness.run(async (ctx: any) => {
            const row = await ctx.db.userSettings.findFirst({ where: { userId: USER } });

            await ctx.db.patch("userSettings", row._id, { pushInputEnabled: false });
        });

        expect(await loadPush(await insert({ outcome: "failure", type: "task", waitsForPerson: true }))).toBeNull();
    });

    it("keeps the notification without an event whatever the switches say", async () => {
        await setSwitches({ pushFailedEnabled: false, pushFinishedEnabled: false, pushInputEnabled: false });

        for (const type of ["daily_brief", "usage_alert", "device_paired", "review_request", "connector_sign_in", "task_stuck", "data_export", "chat_import"]) {
            expect(await loadPush(await insert({ type }))).not.toBeNull();
        }
    });

    it("reads the recipient's own switches, never another account's", async () => {
        await harness.run(async (ctx: any) => await ctx.db.insert("userSettings", { pushFinishedEnabled: false, userId: OTHER }));

        expect(await loadPush(await insert({ outcome: "success", type: "task" }))).not.toBeNull();
    });
});
