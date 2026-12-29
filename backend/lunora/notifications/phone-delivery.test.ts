/**
 * Phone push delivery: which phones a send goes to (a live session only), dropping
 * the ones Expo calls gone, the generic message and delivery. Expo's API
 * is mocked; its own suite is `expo-push.test.ts`.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { measureDb, warmGlobalDb } from "../../test/db-cost";
import { internal } from "../_generated/internal";
import schema from "../schema";
import { getExpoReceipts, sendExpoMessages } from "./expo-push";
import { registerPushDevice } from "./native-push";
import { isAndroidDataOnlyPushOn } from "./native-push-config";
import { hasPhone } from "./notify";
import {
    checkPushReceipts,
    deliverToPhones,
    HOST_PERMISSION_CATEGORY,
    HOST_PERMISSION_DENY_ONLY_CATEGORY,
    listPushDevicesForUser,
    phoneMessage,
    RECEIPT_DELAY_MS,
    RECEIPT_RETRY_DELAYS_MS,
    recordPushDeliveries,
    sendPhonePush,
} from "./phone-delivery";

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

vi.mock("./expo-push", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("./expo-push")>()), getExpoReceipts: vi.fn(), sendExpoMessages: vi.fn() };
});

const SECRET_TEXT = /rm -rf|the-secret-folder|customer-ledger|private-notes|the-secret-option|ShellRunner/u;
const USER = "user-a";
const OTHER = "user-b";
const PHONE = "ExponentPushToken[phone-a]";
const SECOND_PHONE = "ExponentPushToken[phone-b]";

let harness: ReturnType<typeof lunoraTest>;

/** Each user's live session, the one their calls carry. */
let sessions: Record<string, string>;

type Handler<R> = { handler: (ctx: object, args: Record<string, unknown>) => Promise<R> };

const call = async <R>(procedure: unknown, userId: string | null, args: Record<string, unknown>): Promise<R> =>
    await harness.run(
        async (ctx: object) =>
            await (procedure as Handler<R>).handler(
                { ...ctx, auth: { getIdentity: async () => (userId === null ? null : { sessionId: sessions[userId] }), userId } },
                args,
            ),
    );

type DeviceList = {
    ended: { id: string; lastSeenAt: number; sessionId: string }[];
    live: { id: string; platform: string; sessionId: string; token: string }[];
};

const listOf = async (userId: string) => await call<DeviceList>(listPushDevicesForUser, null, { userId });

/** The phones a send would go to. */
const devicesOf = async (userId: string) => {
    const { live } = await listOf(userId);

    return live;
};

const startSession = async (userId: string, expiresAt = Date.now() + 86_400_000) =>
    (await harness.run(
        async (ctx: any) => await ctx.db.insert("session", { createdAt: 1, expiresAt, token: `t-${userId}-${String(expiresAt)}`, updatedAt: 1, userId }),
    )) as string;

beforeEach(async () => {
    vi.stubEnv("EXPO_ACCESS_TOKEN", "expo-secret");
    harness = lunoraTest(schema as never);
    sessions = { [OTHER]: await startSession(OTHER), [USER]: await startSession(USER) };
});

afterEach(() => {
    harness.close();
    vi.unstubAllEnvs();
    vi.mocked(sendExpoMessages).mockReset();
    vi.mocked(getExpoReceipts).mockReset();
    vi.restoreAllMocks();
});

describe("phone push off", () => {
    it("sends nothing while the Expo access token is unset", async () => {
        vi.stubEnv("EXPO_ACCESS_TOKEN", "");
        const ctx = { log: { event: vi.fn() }, runMutation: vi.fn(), runQuery: vi.fn() };

        await deliverToPhones(ctx as never, USER, { notificationId: "n1", urgency: "high" });

        expect(ctx.runQuery).not.toHaveBeenCalled();
        expect(sendExpoMessages).not.toHaveBeenCalled();
    });
});

describe("the phones a send goes to", () => {
    it("drops the phones Expo calls gone, and leaves one another account took over while the send was out", async () => {
        await call(registerPushDevice, USER, { platform: "ios", token: PHONE });
        await call(registerPushDevice, USER, { platform: "ios", token: SECOND_PHONE });
        const devices = await devicesOf(USER);
        const first = devices.find((device) => device.token === PHONE)!;
        const second = devices.find((device) => device.token === SECOND_PHONE)!;

        // The send for USER is still out when OTHER signs in on the second phone.
        await call(registerPushDevice, OTHER, { platform: "ios", token: SECOND_PHONE });
        await call(recordPushDeliveries, null, {
            gone: [
                { id: first.id, sentAt: Date.now() + 1000, sessionId: first.sessionId, userId: USER },
                { id: second.id, sentAt: Date.now() + 1000, sessionId: second.sessionId, userId: USER },
            ],
        });

        expect(await devicesOf(USER)).toHaveLength(0);
        expect(await devicesOf(OTHER)).toMatchObject([{ token: SECOND_PHONE }]);
    });

    it("keeps a phone that registered again after the send Expo called it gone for, and stops sending to one that did not", async () => {
        vi.useFakeTimers({ now: 1_000_000, toFake: ["Date"] });

        try {
            await call(registerPushDevice, USER, { platform: "ios", token: PHONE });
            await call(registerPushDevice, USER, { platform: "ios", token: SECOND_PHONE });
            const devices = await devicesOf(USER);
            const sentAt = Date.now();

            // After the send, the first phone (reinstalled, same token) registers again.
            vi.setSystemTime(2_000_000);
            await call(registerPushDevice, USER, { platform: "ios", token: PHONE });
            await call(recordPushDeliveries, null, {
                gone: devices.map((device) => {
                    return { id: device.id, sentAt, sessionId: device.sessionId, userId: USER };
                }),
            });

            const kept = await devicesOf(USER);

            expect(kept.map((device) => device.token)).toStrictEqual([PHONE]);
        } finally {
            vi.useRealTimers();
        }
    });

    it("keeps a phone that registered again under a new sign-in in the same millisecond as the send", async () => {
        const newer = await startSession(USER);

        const id = await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("pushDevices", { createdAt: 5, lastSeenAt: 5, platform: "ios", sessionId: newer, token: PHONE, userId: USER }),
        );

        // Reported gone for the older sign-in, sent at the very millisecond the newer one registered.
        await call(recordPushDeliveries, null, { gone: [{ id, sentAt: 5, sessionId: sessions[USER], userId: USER }] });

        expect(await devicesOf(USER)).toMatchObject([{ token: PHONE }]);
    });

    it("stops sending to a phone whose session the server ended or let expire, and reports it to be dropped", async () => {
        const expired = await startSession(USER, Date.now() - 1);

        await harness.run(async (ctx: any) => {
            await ctx.db.insert("pushDevices", { createdAt: 1, lastSeenAt: 1, platform: "ios", sessionId: sessions[USER], token: PHONE, userId: USER });
            await ctx.db.insert("pushDevices", { createdAt: 2, lastSeenAt: 2, platform: "android", sessionId: expired, token: SECOND_PHONE, userId: USER });
        });

        const listed = await listOf(USER);

        expect(listed.live.map((device) => device.token)).toStrictEqual([PHONE]);
        expect(listed.ended).toHaveLength(1);

        // The first phone's session is revoked (signed out elsewhere): its row is gone from the session table.
        await harness.run(async (ctx: any) => {
            await ctx.db.delete("session", sessions[USER]);
        });

        const revoked = await listOf(USER);

        expect(revoked.live).toHaveLength(0);
        expect(revoked.ended).toHaveLength(2);

        await call(recordPushDeliveries, null, {
            gone: revoked.ended.map((row) => {
                return { id: row.id, sentAt: row.lastSeenAt, sessionId: row.sessionId, userId: USER };
            }),
        });

        const { ended } = await listOf(USER);

        expect(ended).toHaveLength(0);
    });

    it("classifies 10 phones sharing two sessions in order with one session read", async () => {
        const userSession = sessions[USER]!;
        const otherSession = sessions[OTHER]!;
        const liveTwo = await startSession(USER);
        const expired = await startSession(USER, Date.now() - 1);
        const revoked = await startSession(USER);

        await harness.run(async (ctx: any) => await ctx.db.delete("session", revoked));

        // Newest first: devices 0,1,2,4,5,8,9 share live sessions; 3 is expired, 6 is foreign and 7 was revoked.
        const sessionIds = [userSession, liveTwo, userSession, expired, liveTwo, userSession, otherSession, revoked, userSession, liveTwo];

        await harness.run(async (ctx: any) => {
            for (const [index, sessionId] of sessionIds.entries()) {
                await ctx.db.insert("pushDevices", {
                    createdAt: 1,
                    lastSeenAt: 1000 - index,
                    platform: "ios",
                    sessionId,
                    token: `ExponentPushToken[phone-${String(index)}]`,
                    userId: USER,
                });
            }
        });

        await warmGlobalDb(harness);

        const { cost, result } = await measureDb(async () => await listOf(USER));

        expect(result.live.map((device) => device.token)).toStrictEqual([0, 1, 2, 4, 5, 8, 9].map((index) => `ExponentPushToken[phone-${String(index)}]`));
        expect(
            result.ended.map(({ lastSeenAt, sessionId }) => {
                return { lastSeenAt, sessionId };
            }),
        ).toStrictEqual([
            { lastSeenAt: 997, sessionId: expired },
            { lastSeenAt: 994, sessionId: otherSession },
            { lastSeenAt: 993, sessionId: revoked },
        ]);
        expect(cost.global).toBe(2);
        expect(cost.byTable).toEqual({ pushDevices: 1, session: 1 });
    });

    it("deletes only still-matching phones once per eligible id with one device read", async () => {
        const userSession = sessions[USER]!;
        const otherSession = sessions[OTHER]!;
        const insertDevice = async (token: string, sessionId: string, userId: string, lastSeenAt: number) =>
            (await harness.run(
                async (ctx: any) => await ctx.db.insert("pushDevices", { createdAt: 1, lastSeenAt, platform: "ios", sessionId, token, userId }),
            )) as string;

        const matching = await insertDevice("ExponentPushToken[matching]", userSession, USER, 5);
        const missing = await insertDevice("ExponentPushToken[missing]", userSession, USER, 5);
        const reowned = await insertDevice("ExponentPushToken[reowned]", otherSession, OTHER, 5);
        const reregistered = await insertDevice("ExponentPushToken[reregistered]", userSession, USER, 100);

        await harness.run(async (ctx: any) => await ctx.db.delete("pushDevices", missing));

        const gone = [
            { id: matching, sentAt: 60, sessionId: userSession, userId: USER },
            { id: missing, sentAt: 60, sessionId: userSession, userId: USER },
            { id: reowned, sentAt: 60, sessionId: otherSession, userId: USER },
            { id: reregistered, sentAt: 60, sessionId: userSession, userId: USER },
            { id: matching, sentAt: 60, sessionId: userSession, userId: USER },
        ];

        await warmGlobalDb(harness);

        const { cost } = await measureDb(async () => await call(recordPushDeliveries, null, { gone }));

        expect(await devicesOf(USER)).toMatchObject([{ token: "ExponentPushToken[reregistered]" }]);
        expect(await devicesOf(OTHER)).toMatchObject([{ token: "ExponentPushToken[reowned]" }]);
        // One batched read plus the delete's read-before-write pair; the duplicate id is not deleted twice.
        expect(cost.byTable).toEqual({ pushDevices: 3 });
    });
});

describe("the Android data-only switch", () => {
    it("is on unless ANDROID_DATA_ONLY_PUSH is off", () => {
        expect(isAndroidDataOnlyPushOn({})).toBe(true);
        expect(isAndroidDataOnlyPushOn({ ANDROID_DATA_ONLY_PUSH: "on" })).toBe(true);
        expect(isAndroidDataOnlyPushOn({ ANDROID_DATA_ONLY_PUSH: "off" })).toBe(false);
        expect(isAndroidDataOnlyPushOn({ ANDROID_DATA_ONLY_PUSH: "OFF" })).toBe(false);
    });
});

describe("phoneMessage", () => {
    it.each(["ios", "android"] as const)("gives a %s phone the generic alert, in the phone's language, with only ids as data", (platform) => {
        const message = phoneMessage({ language: "de-DE", platform, token: PHONE }, { notificationId: "n1", threadId: "t1", urgency: "high" });

        expect(message).toStrictEqual({
            body: "Du hast eine neue Benachrichtigung",
            data: { notificationId: "n1", threadId: "t1" },
            priority: "high",
            sound: "default",
            title: "Neore",
            to: PHONE,
            ttl: 86_400,
            ...(platform === "ios" && { mutableContent: true }),
        });
    });

    it("never makes a tool approval mutable, so the extension cannot rewrite it", () => {
        const message = phoneMessage(
            { platform: "ios", token: PHONE },
            { actionable: { approvalId: "a1", kind: "approval", teammate: "Mira", tool: "shell" }, notificationId: "n1", urgency: "high" },
        );

        expect(message).not.toHaveProperty("mutableContent");
    });

    it("gives an Android phone whose app builds the alert a data-only message: no text leaves us at all", () => {
        const message = phoneMessage(
            { buildsAlert: true, language: "de-DE", platform: "android", token: PHONE },
            { notificationId: "n1", threadId: "t1", urgency: "high" },
        );

        expect(message).toStrictEqual({ data: { notificationId: "n1", threadId: "t1" }, priority: "high", to: PHONE, ttl: 86_400 });
    });

    it("keeps a tool approval notification-style on an Android phone that builds its own alerts", () => {
        const message = phoneMessage(
            { buildsAlert: true, platform: "android", token: PHONE },
            { actionable: { approvalId: "a1", kind: "approval", teammate: "Mira", tool: "shell" }, notificationId: "n1", urgency: "high" },
        );

        expect(message).toMatchObject({ body: "Mira", title: "shell" });
    });

    it("keeps the generic alert for an Android phone whose build does not build it", () => {
        expect(phoneMessage({ platform: "android", token: PHONE }, { notificationId: "n1", urgency: "normal" })).toHaveProperty("title", "Neore");
    });

    it("falls back to English for a language without a placeholder", () => {
        expect(phoneMessage({ language: "sv", platform: "ios", token: PHONE }, { notificationId: "n1", urgency: "high" }).body).toBe(
            "You have a new notification",
        );
    });
});

/** An action ctx whose `runQuery` answers the device list. */
const actionCtx = (devices: object[]) => {
    return {
        log: { event: vi.fn() },
        runMutation: vi.fn(async () => null),
        runQuery: vi.fn(async (): Promise<{ ended: object[]; live: object[] }> => {
            return { ended: [], live: devices };
        }),
        scheduler: { runAfter: vi.fn(async () => "job") },
    };
};

describe("deliverToPhones", () => {
    beforeEach(() => {
        vi.stubEnv("EXPO_ACCESS_TOKEN", "expo-secret");
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
    });

    it("never fails the send when the receipt check cannot be scheduled: a retry would send the alert again", async () => {
        const ctx = actionCtx([{ id: "d1", platform: "ios", sessionId: "s1", token: PHONE }]);

        vi.mocked(sendExpoMessages).mockResolvedValueOnce([{ id: "r1", status: "ok" }]);
        ctx.scheduler.runAfter.mockRejectedValueOnce(new Error("scheduler unavailable") as never);

        await expect(deliverToPhones(ctx as never, USER, { notificationId: "n1", urgency: "normal" })).resolves.toBeUndefined();
        expect(ctx.log.event).toHaveBeenCalledWith("notifications.native_push", { delivered: 1, failed: 0, gone: 0 });
    });

    it("sends an Android phone that builds its own alert the generic alert while the switch is off", async () => {
        vi.stubEnv("ANDROID_DATA_ONLY_PUSH", "off");
        const ctx = actionCtx([{ buildsAlert: true, id: "d2", platform: "android", sessionId: "s1", token: SECOND_PHONE }]);

        vi.mocked(sendExpoMessages).mockResolvedValueOnce([{ id: "r2", status: "ok" }]);

        await deliverToPhones(ctx as never, USER, { notificationId: "n1", urgency: "normal" });

        expect(sendExpoMessages).toHaveBeenCalledWith("expo-secret", [expect.objectContaining({ body: expect.any(String), title: "Neore", to: SECOND_PHONE })]);
    });

    it("sends that same phone only its ids while the switch is on", async () => {
        const ctx = actionCtx([{ buildsAlert: true, id: "d2", platform: "android", sessionId: "s1", token: SECOND_PHONE }]);

        vi.mocked(sendExpoMessages).mockResolvedValueOnce([{ id: "r2", status: "ok" }]);

        await deliverToPhones(ctx as never, USER, { notificationId: "n1", urgency: "normal" });

        const messages = vi.mocked(sendExpoMessages).mock.calls[0]?.[1];

        expect(messages).toStrictEqual([expect.objectContaining({ data: { notificationId: "n1" }, to: SECOND_PHONE })]);
        expect(messages?.[0]).not.toHaveProperty("title");
    });

    it("checks no receipt for a ticket that came back without an id", async () => {
        const ctx = actionCtx([{ id: "d1", platform: "ios", sessionId: "s1", token: PHONE }]);

        vi.mocked(sendExpoMessages).mockResolvedValueOnce([{ status: "ok" }]);

        await deliverToPhones(ctx as never, USER, { notificationId: "n1", urgency: "normal" });

        expect(ctx.scheduler.runAfter).not.toHaveBeenCalled();
    });

    it("logs what Expo answered even when dropping a gone phone fails", async () => {
        const ctx = actionCtx([{ id: "d1", platform: "ios", sessionId: "s1", token: PHONE }]);

        vi.mocked(sendExpoMessages).mockResolvedValueOnce([{ error: "DeviceNotRegistered", message: "gone", status: "error" }]);
        ctx.runMutation.mockRejectedValueOnce(new Error("D1 unavailable"));

        await deliverToPhones(ctx as never, USER, { notificationId: "n1", urgency: "normal" });

        expect(ctx.log.event).toHaveBeenCalledWith("notifications.native_push", { delivered: 0, failed: 0, gone: 1 });
    });

    it("drops the phones Expo calls gone at once, keeps a failed one, and checks the receipts of the rest later", async () => {
        const ctx = actionCtx([
            { id: "d1", platform: "ios", sessionId: "s1", token: PHONE },
            { id: "d2", platform: "android", sessionId: "s1", token: SECOND_PHONE },
            { id: "d3", platform: "ios", sessionId: "s1", token: "ExponentPushToken[c]" },
        ]);

        vi.mocked(sendExpoMessages).mockResolvedValueOnce([
            { error: "DeviceNotRegistered", message: "gone", status: "error" },
            { id: "r2", status: "ok" },
            { error: "MessageRateExceeded", message: "slow", status: "error" },
        ]);

        await deliverToPhones(ctx as never, USER, { notificationId: "n1", threadId: "t1", urgency: "high" });

        expect(sendExpoMessages).toHaveBeenCalledWith("expo-secret", [
            expect.objectContaining({ data: { notificationId: "n1", threadId: "t1" }, title: "Neore", to: PHONE }),
            expect.objectContaining({ data: { notificationId: "n1", threadId: "t1" }, title: "Neore", to: SECOND_PHONE }),
            expect.objectContaining({ to: "ExponentPushToken[c]" }),
        ]);
        expect(ctx.runMutation).toHaveBeenCalledWith(internal.notifications.phone_delivery.recordPushDeliveries, {
            gone: [{ id: "d1", sentAt: expect.any(Number), sessionId: "s1", userId: USER }],
        });
        expect(ctx.scheduler.runAfter).toHaveBeenCalledWith(RECEIPT_DELAY_MS, internal.notifications.phone_delivery.checkPushReceipts, {
            attempt: 0,
            entries: [{ deviceId: "d2", receiptId: "r2", sentAt: expect.any(Number), sessionId: "s1", userId: USER }],
        });
        expect(ctx.log.event).toHaveBeenCalledWith("notifications.native_push", { delivered: 1, failed: 1, gone: 1 });
    });

    it("sends nothing to a phone whose session ended, and has it dropped", async () => {
        const ctx = actionCtx([]);

        ctx.runQuery.mockResolvedValueOnce({ ended: [{ id: "d9", lastSeenAt: 7, sessionId: "s9" }], live: [] });

        await deliverToPhones(ctx as never, USER, { notificationId: "n1", urgency: "normal" });

        expect(sendExpoMessages).not.toHaveBeenCalled();
        expect(ctx.runMutation).toHaveBeenCalledWith(internal.notifications.phone_delivery.recordPushDeliveries, {
            gone: [{ id: "d9", sentAt: 7, sessionId: "s9", userId: USER }],
        });
    });

    it("still sends to the live phones when dropping an ended one fails", async () => {
        const ctx = actionCtx([]);

        ctx.runQuery.mockResolvedValueOnce({
            ended: [{ id: "d9", lastSeenAt: 7, sessionId: "s9" }],
            live: [{ id: "d1", platform: "ios", sessionId: "s1", token: PHONE }],
        });
        ctx.runMutation.mockRejectedValueOnce(new Error("D1 unavailable"));
        vi.mocked(sendExpoMessages).mockResolvedValueOnce([{ id: "r1", status: "ok" }]);

        await deliverToPhones(ctx as never, USER, { notificationId: "n1", urgency: "normal" });

        expect(sendExpoMessages).toHaveBeenCalledWith("expo-secret", [expect.objectContaining({ to: PHONE })]);
    });

    it("keeps every phone when Expo cannot be reached", async () => {
        const ctx = actionCtx([{ id: "d1", platform: "ios", token: PHONE }]);

        vi.mocked(sendExpoMessages).mockRejectedValueOnce(new Error("Expo push API answered 503"));

        await deliverToPhones(ctx as never, USER, { notificationId: "n1", urgency: "normal" });

        expect(ctx.runMutation).not.toHaveBeenCalled();
        expect(ctx.log.event).toHaveBeenCalledWith("notifications.native_push", { delivered: 0, failed: 1, gone: 0 });
    });
});

describe("whether notify() schedules a phone push", () => {
    const reachable = async () => await harness.run(async (ctx: any) => await hasPhone(ctx, USER));

    it("schedules one for a user with a phone, none without one or while phone push is off", async () => {
        expect(await reachable()).toBe(false);

        await call(registerPushDevice, USER, { platform: "ios", token: PHONE });

        expect(await reachable()).toBe(true);

        vi.stubEnv("EXPO_ACCESS_TOKEN", "");

        expect(await reachable()).toBe(false);
    });
});

describe("sendPhonePush", () => {
    it("sends the generic alert with the notification's ids and urgency, and nothing for a notification that is gone", async () => {
        const runQuery = vi.fn(async (reference: unknown) =>
            reference === internal.notifications.push.loadPushNotification
                ? { link: "/chat/t1", title: "Release run", type: "tool_approval" }
                : { ended: [], live: [{ id: "d1", platform: "ios", sessionId: "s1", token: PHONE }] },
        );
        const ctx = { log: { event: vi.fn() }, runMutation: vi.fn(async () => null), runQuery, scheduler: { runAfter: vi.fn(async () => "job") } };

        vi.mocked(sendExpoMessages).mockResolvedValueOnce([{ id: "r1", status: "ok" }]);

        await (sendPhonePush as unknown as Handler<null>).handler(ctx, { notificationId: "n1", userId: USER });

        expect(sendExpoMessages).toHaveBeenCalledWith("expo-secret", [
            expect.objectContaining({ body: "You have a new notification", data: { notificationId: "n1", threadId: "t1" }, priority: "high", title: "Neore" }),
        ]);

        runQuery.mockResolvedValueOnce(null as never);
        vi.mocked(sendExpoMessages).mockClear();
        await (sendPhonePush as unknown as Handler<null>).handler(ctx, { notificationId: "n2", userId: USER });

        expect(sendExpoMessages).not.toHaveBeenCalled();
    });

    // The phone leaves the alert out while that chat is on screen, so only what its screen shows may say so.
    it.each([
        [{ outcome: "success", type: "task" }, true],
        [{ outcome: "success", type: "sub_agent" }, true],
        [{ dedupeKey: "host_permission:stream-1:4", type: "ask_user" }, true],
        [{ outcome: "failure", type: "trigger" }, false],
        [{ outcome: "success", type: "coding_agent" }, false],
        [{ dedupeKey: "ask_user:a1", type: "ask_user" }, false],
        [{ type: "secret_request" }, false],
        [{ type: "tool_approval" }, false],
        [{ type: "input_needed" }, false],
        [{ type: "teammate_message" }, false],
        [{ type: "pull_request_watch" }, false],
    ])("tells the phone whether the chat itself shows what %o is about: %s", async (row, isShown) => {
        const runQuery = vi.fn(async (reference: unknown) =>
            reference === internal.notifications.push.loadPushNotification
                ? { link: "/chat/t1", title: "Release run", ...row }
                : { ended: [], live: [{ id: "d1", platform: "ios", sessionId: "s1", token: PHONE }] },
        );
        const ctx = { log: { event: vi.fn() }, runMutation: vi.fn(async () => null), runQuery, scheduler: { runAfter: vi.fn(async () => "job") } };

        vi.mocked(sendExpoMessages).mockClear();
        vi.mocked(sendExpoMessages).mockResolvedValueOnce([{ id: "r1", status: "ok" }]);
        await (sendPhonePush as unknown as Handler<null>).handler(ctx, { notificationId: "n1", userId: USER });

        expect(vi.mocked(sendExpoMessages).mock.calls[0]?.[1]?.[0]?.data).toStrictEqual({
            notificationId: "n1",
            threadId: "t1",
            ...(isShown && { shownInChat: "true" }),
        });
    });

    describe("a host-run thread's permission pause", () => {
        const KEY = "host_permission:stream-1:4";

        /** The phone job against a host row: the notification it reads, and what the host-request loader answers. */
        const sendFor = async (found: unknown, row?: Record<string, unknown>) => {
            const notification = row ?? { dedupeKey: KEY, link: "/chat/t1", title: "Release run", type: "tool_approval" };
            const runQuery = vi.fn(async (reference: unknown) => {
                if (reference === internal.notifications.push.loadPushNotification) {
                    return notification;
                }

                return reference === internal.notifications.phone_content.loadHostPermissionForPush
                    ? found
                    : { ended: [], live: [{ id: "d1", language: "en", platform: "ios", sessionId: "s1", token: PHONE }] };
            });
            const ctx = { log: { event: vi.fn() }, runMutation: vi.fn(async () => null), runQuery, scheduler: { runAfter: vi.fn(async () => "job") } };

            vi.mocked(sendExpoMessages).mockResolvedValueOnce([{ id: "r1", status: "ok" }]);

            await (sendPhonePush as unknown as Handler<null>).handler(ctx, { notificationId: "n1", userId: USER });

            return { ctx, sent: vi.mocked(sendExpoMessages).mock.calls[0]?.[1]?.[0] };
        };

        it("offers Approve and Deny for a request that can be allowed, naming the teammate under a fixed title in the phone's language", async () => {
            const { ctx, sent } = await sendFor({ canApprove: true, requestId: "req-1", teammate: "Ada" });

            expect(ctx.runQuery).toHaveBeenCalledWith(internal.notifications.phone_content.loadHostPermissionForPush, {
                streamId: "stream-1",
                threadId: "t1",
                userId: USER,
            });
            expect(sent).toMatchObject({
                body: "Ada",
                categoryId: HOST_PERMISSION_CATEGORY,
                data: { hostRequestId: "req-1", notificationId: "n1", shownInChat: "true", threadId: "t1" },
                title: "A tool",
            });
            // A cloud approval's id is never claimed: the phone must not answer this one through `respondToToolApproval`.
            expect(sent?.data).not.toHaveProperty("approvalId");
        });

        it("offers Deny alone for a request that can only be declined from the phone", async () => {
            const { sent } = await sendFor({ canApprove: false, requestId: "req-1", teammate: "Ada" });

            expect(sent?.categoryId).toBe(HOST_PERMISSION_DENY_ONLY_CATEGORY);
        });

        it("sends nothing once no request is pending, or for a chat that is foreign, gone or archived (the loader answers null)", async () => {
            const { sent } = await sendFor(null);

            expect(sent).toBeUndefined();
        });

        it("sends the generic alert for a locked chat, which names no request", async () => {
            const { sent } = await sendFor({ locked: true });

            expect(sent).toMatchObject({ body: "You have a new notification", data: { notificationId: "n1", threadId: "t1" }, title: "Neore" });
            expect(sent?.categoryId).toBeUndefined();
            expect(sent?.data).not.toHaveProperty("hostRequestId");
        });

        it("sends the generic alert for a pause whose request cannot be read, which names no request", async () => {
            const { sent } = await sendFor({ generic: true });

            expect(sent).toMatchObject({ body: "You have a new notification", data: { notificationId: "n1", threadId: "t1" }, title: "Neore" });
            expect(sent?.categoryId).toBeUndefined();
            expect(sent?.data).not.toHaveProperty("hostRequestId");
        });

        it.each([
            ["a key that is not this shape", { dedupeKey: "host_permission:stream-1", link: "/chat/t1", title: "Run", type: "tool_approval" }],
            ["a key of another kind of row", { dedupeKey: "something-else:stream-1:4", link: "/chat/t1", title: "Run", type: "tool_approval" }],
            ["a row with no key", { link: "/chat/t1", title: "Run", type: "tool_approval" }],
            ["a row that links to no chat", { dedupeKey: KEY, link: "/tasks", title: "Run", type: "tool_approval" }],
            ["another type of row with such a key", { dedupeKey: KEY, link: "/chat/t1", title: "Run", type: "task_complete" }],
        ])("keeps the generic alert for %s, and reads no request", async (_name, row) => {
            const { ctx, sent } = await sendFor({ canApprove: true, requestId: "req-1", teammate: "Ada" }, row);

            expect(ctx.runQuery).not.toHaveBeenCalledWith(internal.notifications.phone_content.loadHostPermissionForPush, expect.anything());
            expect(sent).toMatchObject({ body: "You have a new notification", title: "Neore" });
            expect(sent?.data).not.toHaveProperty("hostRequestId");
        });

        it("carries nothing the agent wrote about the request, though the inbox row's title and body hold it", async () => {
            const { sent } = await sendFor(
                { canApprove: true, requestId: "req-1", teammate: "Ada" },
                {
                    body: "customer-ledger in private-notes",
                    dedupeKey: KEY,
                    link: "/chat/t1",
                    title: "ShellRunner: rm -rf the-secret-folder",
                    type: "tool_approval",
                },
            );

            expect(sent?.categoryId).toBe("host_permission");
            expect(JSON.stringify(sent)).not.toMatch(SECRET_TEXT);
        });
    });
});

describe("checkPushReceipts", () => {
    beforeEach(() => {
        vi.stubEnv("EXPO_ACCESS_TOKEN", "expo-secret");
        vi.spyOn(console, "warn").mockImplementation(() => undefined);
    });

    const receiptCtx = () => {
        return { log: { event: vi.fn() }, runMutation: vi.fn(async () => null), scheduler: { runAfter: vi.fn(async () => "job") } };
    };
    const entry = (index: number) => {
        return { deviceId: `d${String(index)}`, receiptId: `r${String(index)}`, sentAt: 5, sessionId: "s1", userId: USER };
    };

    it("deletes a phone only on DeviceNotRegistered; another receipt error keeps it, and one not there yet is asked for again", async () => {
        const ctx = receiptCtx();

        vi.mocked(getExpoReceipts).mockResolvedValueOnce({
            r1: { error: "DeviceNotRegistered", message: "gone", status: "error" },
            r2: { error: "InvalidCredentials", message: "bad key", status: "error" },
            r3: { status: "ok" },
        });

        await (checkPushReceipts as unknown as Handler<null>).handler(ctx, { attempt: 0, entries: [entry(1), entry(2), entry(3), entry(4)] });

        expect(getExpoReceipts).toHaveBeenCalledWith("expo-secret", ["r1", "r2", "r3", "r4"]);
        expect(ctx.runMutation).toHaveBeenCalledTimes(1);
        expect(ctx.runMutation).toHaveBeenCalledWith(internal.notifications.phone_delivery.recordPushDeliveries, {
            gone: [{ id: "d1", sentAt: 5, sessionId: "s1", userId: USER }],
        });
        expect(ctx.scheduler.runAfter).toHaveBeenCalledWith(RECEIPT_RETRY_DELAYS_MS[0], internal.notifications.phone_delivery.checkPushReceipts, {
            attempt: 1,
            entries: [entry(4)],
        });
    });

    it("drops a known-dead phone even when the next check cannot be scheduled", async () => {
        const ctx = receiptCtx();

        vi.mocked(getExpoReceipts).mockResolvedValueOnce({ r1: { error: "DeviceNotRegistered", message: "gone", status: "error" } });
        ctx.scheduler.runAfter.mockRejectedValueOnce(new Error("scheduler unavailable") as never);

        await expect((checkPushReceipts as unknown as Handler<null>).handler(ctx, { attempt: 0, entries: [entry(1), entry(2)] })).rejects.toThrow(
            "scheduler unavailable",
        );
        expect(ctx.runMutation).toHaveBeenCalledWith(internal.notifications.phone_delivery.recordPushDeliveries, {
            gone: [{ id: "d1", sentAt: 5, sessionId: "s1", userId: USER }],
        });
    });

    it("still schedules the next check when dropping a gone phone fails", async () => {
        const ctx = receiptCtx();

        vi.mocked(getExpoReceipts).mockResolvedValueOnce({ r1: { error: "DeviceNotRegistered", message: "gone", status: "error" } });
        ctx.runMutation.mockRejectedValueOnce(new Error("D1 unavailable") as never);

        await (checkPushReceipts as unknown as Handler<null>).handler(ctx, { attempt: 0, entries: [entry(1), entry(2)] });

        expect(ctx.scheduler.runAfter).toHaveBeenCalledWith(RECEIPT_RETRY_DELAYS_MS[0], internal.notifications.phone_delivery.checkPushReceipts, {
            attempt: 1,
            entries: [entry(2)],
        });
    });

    it("asks again for every receipt when Expo does not answer, and gives up after the last retry", async () => {
        const ctx = receiptCtx();

        vi.mocked(getExpoReceipts).mockRejectedValue(new Error("Expo push API answered 503"));

        await (checkPushReceipts as unknown as Handler<null>).handler(ctx, { attempt: 1, entries: [entry(1)] });

        expect(ctx.scheduler.runAfter).toHaveBeenCalledWith(RECEIPT_RETRY_DELAYS_MS[1], internal.notifications.phone_delivery.checkPushReceipts, {
            attempt: 2,
            entries: [entry(1)],
        });

        ctx.scheduler.runAfter.mockClear();
        await (checkPushReceipts as unknown as Handler<null>).handler(ctx, { attempt: RECEIPT_RETRY_DELAYS_MS.length, entries: [entry(1)] });

        expect(ctx.scheduler.runAfter).not.toHaveBeenCalled();
        expect(ctx.runMutation).not.toHaveBeenCalled();
    });
});
