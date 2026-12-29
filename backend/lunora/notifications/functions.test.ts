/**
 * The notification inbox against the in-memory harness: the writer's dedupe and
 * sanitising, the bell's query, read state, ownership and retention.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { measureDb } from "../../test/db-cost";
import { LOCKED_THREAD_TITLE } from "../lib/thread-lock";
import schema from "../schema";
import {
    countUnread,
    createNotification,
    createNotifications,
    getNotificationInbox,
    markAllNotificationsRead,
    markNotificationRead,
    NOTIFICATION_RETENTION_MS,
    pruneOldNotifications,
    UNREAD_COUNT_CAP,
} from "./functions";
import { normalizeNotification, safeNotificationLink } from "./notify";
import { MAX_NOTIFICATIONS_PER_BATCH } from "./validators";

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, isAdmin: false, userId: context.auth.userId } : null,
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/rate-limiter")>()),
        rateLimitGuard: async () => undefined,
    };
});

const USER = "user-a";
const OTHER = "user-b";

type Harness = ReturnType<typeof lunoraTest>;

let harness: Harness;

const as = (userId: string) => harness.withIdentity({ userId } as never);

interface Inbox {
    items: { _id: string; body?: string; link?: string; read: boolean; title: string; type: string }[];
    unreadCount: number;
}

const inbox = async (userId: string): Promise<Inbox> => (await as(userId).query(getNotificationInbox as never, {} as never)) as Inbox;

const itemsOf = async (userId: string): Promise<Inbox["items"]> => {
    const { items } = await inbox(userId);

    return items;
};

const unreadOf = async (userId: string): Promise<number> => {
    const { unreadCount } = await inbox(userId);

    return unreadCount;
};

/** Internal procedures are unreachable from the harness's RPC boundary; call them the way a writer does. */
const runInternal = async (reference: unknown, args: Record<string, unknown>): Promise<unknown> =>
    await harness.run(async (ctx: any) => await ctx.runMutation(reference, args));

const write = async (args: Record<string, unknown>) => await runInternal(createNotification, { title: "Nightly build", type: "task", userId: USER, ...args });

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
    vi.useRealTimers();
});

describe("writing", () => {
    it("lists a new notification as unread, newest first", async () => {
        // Two writes inside one millisecond share a `createdAt`, and the inbox has
        // no order between equals — it is a tie, not a newer row. Step the clock so
        // the order under test exists.
        vi.useFakeTimers({ now: Date.UTC(2026, 0, 1), toFake: ["Date"] });
        await write({ title: "First" });
        vi.setSystemTime(Date.UTC(2026, 0, 1) + 1000);
        await write({ title: "Second" });

        const result = await inbox(USER);

        expect(result.unreadCount).toBe(2);
        expect(result.items.map((item) => item.title)).toEqual(["Second", "First"]);
        expect(result.items.every((item) => !item.read)).toBe(true);
    });

    it("writes one row per dedupe key, however often the writer is redelivered", async () => {
        await write({ dedupeKey: "task:t1:3" });
        await write({ dedupeKey: "task:t1:3" });
        await write({ dedupeKey: "task:t1:4" });

        await expect(itemsOf(USER)).resolves.toHaveLength(2);
    });

    it("writes nothing once the recipient's account deletion is underway", async () => {
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("gdprRequests", { requestedAt: 1, requestType: "deletion", status: "processing", userEmail: "a@example.com", userId: USER });
        });

        // A late writer (an import finishing after the deletion step ran) must not leave a row behind.
        await expect(write({ title: "Import finished" })).resolves.toBeNull();
        await expect(itemsOf(USER)).resolves.toHaveLength(0);
    });

    it("drops a link that is not an in-app path", async () => {
        await write({ link: "https://evil.example/phish" });

        const [item] = await itemsOf(USER);

        expect(item!.link).toBeUndefined();
    });
});

describe("reading and read state", () => {
    it("shows a user only their own notifications", async () => {
        await write({ userId: OTHER });

        expect(await inbox(USER)).toEqual({ items: [], unreadCount: 0 });
        await expect(unreadOf(OTHER)).resolves.toBe(1);
    });

    it("marks one read, and refuses silently to touch another user's", async () => {
        await write({});
        await write({ userId: OTHER });

        const [mine] = await itemsOf(USER);
        const [theirs] = await itemsOf(OTHER);

        await as(USER).mutation(markNotificationRead as never, { notificationId: mine!._id } as never);
        await as(USER).mutation(markNotificationRead as never, { notificationId: theirs!._id } as never);

        await expect(unreadOf(USER)).resolves.toBe(0);
        await expect(unreadOf(OTHER)).resolves.toBe(1);
    });

    it("marks all read", async () => {
        await write({ title: "One" });
        await write({ title: "Two" });

        await expect(as(USER).mutation(markAllNotificationsRead as never, {} as never)).resolves.toEqual({ hasMore: false });
        await expect(unreadOf(USER)).resolves.toBe(0);
    });

    it("redacts a notification whose chat was locked after the row was written", async () => {
        await harness.run(async (ctx: any) => {
            const threadId = await ctx.db.insert("threads", { status: "regular", title: "Salary", userId: USER });

            await ctx.db.insert("notifications", {
                body: "reply text",
                createdAt: 1,
                link: `/chat/${threadId}`,
                title: "Salary",
                type: "task",
                userId: USER,
            });
            await ctx.db.patch("threads", threadId, { lockedAt: 2 });
        });

        const [item] = await itemsOf(USER);

        expect(item).toMatchObject({ title: LOCKED_THREAD_TITLE });
        expect(item!.body).toBeUndefined();
    });

    it("caps the unread count at 100 and still marks more than 100 read", async () => {
        await harness.run(async (ctx: any) => {
            for (let index = 0; index < UNREAD_COUNT_CAP + 1; index += 1) {
                await ctx.db.insert("notifications", { createdAt: index + 1, title: `Row ${String(index)}`, type: "task", userId: USER });
            }
        });

        await expect(unreadOf(USER)).resolves.toBe(UNREAD_COUNT_CAP);
        await expect(as(USER).mutation(markAllNotificationsRead as never, {} as never)).resolves.toEqual({ hasMore: false });
        await expect(unreadOf(USER)).resolves.toBe(0);
    });

    it("costs one thread batch and one count instead of a read per chat or unread row", async () => {
        await harness.run(async (ctx: any) => {
            const now = Date.now();

            for (let index = 0; index < 70; index += 1) {
                await ctx.db.insert("notifications", { createdAt: now + index, title: `Row ${String(index)}`, type: "task", userId: USER });
            }

            for (let index = 0; index < 30; index += 1) {
                const threadId = await ctx.db.insert("threads", { status: "regular", title: `Chat ${String(index)}`, userId: USER });

                await ctx.db.insert("notifications", {
                    createdAt: now + 100 + index,
                    link: `/chat/${threadId}`,
                    title: `Chat ${String(index)}`,
                    type: "task",
                    userId: USER,
                });
            }
        });

        const { cost, result } = await measureDb(async () => await inbox(USER));
        const counted = await measureDb(async () => await harness.run(async (ctx: any) => await countUnread(ctx, USER)));

        expect(result.unreadCount).toBe(UNREAD_COUNT_CAP);
        // The recent page, the count and one thread batch — not a guarded `get` (2 statements) per chat-linked row (~62).
        expect(cost.statements, JSON.stringify(cost.byTable)).toBeLessThanOrEqual(4);
        expect(cost.rowsRead).toBeLessThanOrEqual(70);
        // The count reads one row, not the 100 unread rows the old capped read loaded.
        expect(counted.cost).toMatchObject({ rowsRead: 1, statements: 1 });
    });
});

describe("retention", () => {
    it("prunes notifications older than 30 days and keeps the rest", async () => {
        vi.useFakeTimers({ now: Date.UTC(2026, 0, 1), toFake: ["Date"] });
        await write({ title: "Old" });
        vi.setSystemTime(Date.UTC(2026, 0, 1) + NOTIFICATION_RETENTION_MS + 60_000);
        await write({ title: "New" });

        await runInternal(pruneOldNotifications, {});

        const items = await itemsOf(USER);

        expect(items.map((item) => item.title)).toEqual(["New"]);
    });
});

describe("createNotifications", () => {
    const batch = (size: number) =>
        Array.from({ length: size }, (_, index) => {
            return { dedupeKey: `batch:${index}`, title: "Alert", type: "usage_alert", userId: USER };
        });

    /** Every row, unlike the inbox, which lists only its newest {@link INBOX_LIMIT}. */
    const stored = async (): Promise<number> => {
        const { page } = await harness.run(async (ctx: any) => await ctx.db.notifications.findMany({ where: { userId: USER } }));

        return page.length;
    };

    it("writes a full batch in one call", async () => {
        await runInternal(createNotifications, { notifications: batch(MAX_NOTIFICATIONS_PER_BATCH) });

        await expect(stored()).resolves.toBe(MAX_NOTIFICATIONS_PER_BATCH);
    });

    it("refuses a batch past the cap and writes none of it", async () => {
        await expect(runInternal(createNotifications, { notifications: batch(MAX_NOTIFICATIONS_PER_BATCH + 1) })).rejects.toMatchObject({
            code: "VALIDATION_ERROR",
            message: expect.stringContaining("args.notifications"),
        });

        await expect(stored()).resolves.toBe(0);
    });
});

describe("normalizeNotification", () => {
    it("clamps text and keeps optional fields absent", () => {
        const row = normalizeNotification({ body: " ".repeat(3), title: "t".repeat(500), type: "eval", userId: USER });

        expect(row.title).toHaveLength(200);
        expect(row).not.toHaveProperty("body");
        expect(row).not.toHaveProperty("link");
    });

    it.each(["/chat/abc", "/tasks", "/dashboard?tab=1"])("accepts the in-app path %s", (link) => {
        expect(safeNotificationLink(link)).toBe(link);
    });

    it.each([
        "https://evil.example",
        "//evil.example",
        String.raw`/\evil.example`,
        // eslint-disable-next-line no-script-url -- the scheme under test
        "javascript:alert(1)",
        "chat/abc",
        "/a\nb",
    ])("refuses %s", (link) => {
        expect(safeNotificationLink(link)).toBeUndefined();
    });
});
