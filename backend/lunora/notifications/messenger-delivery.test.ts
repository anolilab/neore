/**
 * Announcing a finished run in the owner's paired chat: what text can leave (a locked chat's run is never named, the
 * result never is), that a redelivered run sends once, that a failed send is logged by its reason and retried once, and
 * that nothing is queued for a connection that cannot receive it. The send itself is `messenger/outbound.test.ts`.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { mappedReferences } from "../../test/registered-api";

vi.mock("../_generated/api", async (importOriginal) => mappedReferences(await importOriginal(), (reference) => reference.__lunoraRef));
vi.mock("../_generated/internal", async (importOriginal) => mappedReferences(await importOriginal(), (reference) => reference.__lunoraRef));

vi.mock("../env", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../env")>()), SITE_URL: "https://app.example" };
});

const state = vi.hoisted(() => {
    return {
        claimed: new Set<string>(),
        deleting: false,
        rateOk: true,
        sendOutcome: { status: "sent" } as { reason?: string; status: string },
        sent: [] as string[],
        /** What the routine or task names right now, and whether the owner's erasure has begun (`readDeliveryTarget`). */
        target: { connectionId: "conn-1" as null | string, deleting: false },
    };
});

vi.mock("../gdpr/deletion-guard", () => {
    return { isAccountDeletionUnderway: async () => state.deleting };
});

vi.mock("../lib/claim-once", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/claim-once")>()),
        claimFence: async (_ctx: unknown, scope: string, key: string) => {
            const id = `${scope}:${key}`;

            if (state.claimed.has(id)) {
                return null;
            }

            state.claimed.add(id);

            return 1;
        },
        releaseClaim: async (_ctx: unknown, scope: string, key: string) => {
            state.claimed.delete(`${scope}:${key}`);
        },
    };
});

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/rate-limiter")>()),
        checkRateLimit: async () => {
            return { ok: state.rateOk };
        },
    };
});

vi.mock("../messenger/outbound", () => {
    return {
        sendToPairedChat: async (_ctx: unknown, _target: unknown, text: string) => {
            state.sent.push(text);

            return state.sendOutcome;
        },
    };
});

const { announceRun, deliveryText, queueMessengerDelivery } = await import("./messenger-delivery");

const OWNER = "user-a";
const CONNECTION = { _id: "conn-1", direct: true, platform: "telegram", platformChatId: "555", platformUserId: "555", status: "active", userId: OWNER };
const RUN = {
    connectionId: "conn-1" as never,
    kind: "trigger" as const,
    name: "Morning brief",
    runKey: "exec-1",
    sourceId: "trigger-1",
    threadId: "thread-1",
    userId: OWNER,
};

let connection: Record<string, unknown> | null;
let scheduled: { args: Record<string, unknown>; delay: number; options?: Record<string, unknown>; path: string }[];

const scheduler = {
    runAfter: async (delay: number, path: string, args: Record<string, unknown>, options?: Record<string, unknown>) => {
        scheduled.push({ args, delay, options, path });
    },
};

const mutationCtx = () => ({ db: { get: async () => connection }, scheduler }) as never;

beforeEach(() => {
    connection = { ...CONNECTION };
    scheduled = [];
    state.claimed.clear();
    state.deleting = false;
    state.rateOk = true;
    state.sendOutcome = { status: "sent" };
    state.sent = [];
    state.target = { connectionId: "conn-1", deleting: false };
});

afterEach(() => {
    vi.restoreAllMocks();
});

describe("deliveryText", () => {
    it("is generic: the name, that there is a result, and a link", () => {
        expect(deliveryText("Morning brief", "https://app.example/chat/t1")).toBe('"Morning brief" has a result.\nhttps://app.example/chat/t1');
    });

    it("names nothing when no name is given, and keeps line breaks out of a name", () => {
        expect(deliveryText(undefined, "https://app.example/chat/t1")).toBe("A run has a result.\nhttps://app.example/chat/t1");
        expect(deliveryText(`a\nb${decodeURIComponent("%E2%80%A8")}c`, "u")).toBe('"a b c" has a result.\nu');
    });
});

describe("queueMessengerDelivery", () => {
    it("schedules one send for the paired chat of the owner's own connection", async () => {
        await queueMessengerDelivery(mutationCtx(), RUN);

        expect(scheduled).toHaveLength(1);
        expect(scheduled[0]).toMatchObject({
            args: {
                connectionId: "conn-1",
                kind: "trigger",
                name: "Morning brief",
                platform: "telegram",
                platformChatId: "555",
                platformUserId: "555",
                sourceId: "trigger-1",
                threadId: "thread-1",
                userId: OWNER,
            },
            delay: 0,
            path: "notifications_messenger_delivery:sendMessengerDelivery",
        });
    });

    it("schedules the send on the owner's shard, named, where the setting, the connection and the keys live", async () => {
        await queueMessengerDelivery(mutationCtx(), RUN);

        expect(scheduled[0]?.options).toEqual({ shardKey: OWNER });
    });

    it("sends a redelivered run once", async () => {
        await queueMessengerDelivery(mutationCtx(), RUN);
        await queueMessengerDelivery(mutationCtx(), RUN);

        expect(scheduled).toHaveLength(1);
    });

    it.each([
        ["another owner's connection", { userId: "user-b" }],
        ["a group chat", { direct: undefined }],
        ["a paused connection", { status: "paused" }],
        ["a connection still stopping its announcements", { deliveryClearing: true }],
        ["an unpaired connection", { platformChatId: null, platformUserId: null }],
        ["a platform with no rule for it", { platform: "discord" }],
    ])("queues nothing for %s", async (_name, changes) => {
        connection = { ...CONNECTION, ...changes };

        await queueMessengerDelivery(mutationCtx(), RUN);

        expect(scheduled).toEqual([]);
    });

    it("queues nothing for a connection that is gone, an owner over their cap, or an account being deleted", async () => {
        connection = null;
        await queueMessengerDelivery(mutationCtx(), RUN);

        connection = { ...CONNECTION };
        state.rateOk = false;
        await queueMessengerDelivery(mutationCtx(), { ...RUN, runKey: "exec-2" });

        state.rateOk = true;
        state.deleting = true;
        await queueMessengerDelivery(mutationCtx(), { ...RUN, runKey: "exec-3" });

        expect(scheduled).toEqual([]);
    });

    it("never fails the run it reports on, and a schedule that throws gives its claim back so a redelivery can try again", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});

        const failing = {
            db: { get: async () => CONNECTION },
            scheduler: {
                runAfter: async () => {
                    throw new Error("queue down");
                },
            },
        } as never;

        await expect(queueMessengerDelivery(failing, RUN)).resolves.toBe("failed");
        expect(state.claimed.size).toBe(0);

        await expect(queueMessengerDelivery(mutationCtx(), RUN)).resolves.toBe("queued");
        await expect(queueMessengerDelivery(mutationCtx(), RUN)).resolves.toBe("skipped");
        expect(scheduled).toHaveLength(1);
    });
});

describe("announceRun", () => {
    const announcement = { ...RUN, platform: "telegram" as const, platformChatId: "555", platformUserId: "555" };
    const withLock = (lock: string) =>
        ({
            runQuery: async (path: string) => (path === "notifications_messenger_delivery:readDeliveryTarget" ? state.target : lock),
            scheduler,
        }) as never;

    it("names the routine while its chat is open", async () => {
        await announceRun(withLock("open"), announcement);

        expect(state.sent).toEqual(['"Morning brief" has a result.\nhttps://app.example/chat/thread-1']);
    });

    it.each(["locked", "missing"])("never carries the name when the chat is %s", async (lock) => {
        await announceRun(withLock(lock), announcement);

        expect(state.sent).toEqual(["A run has a result.\nhttps://app.example/chat/thread-1"]);
        expect(state.sent.join(" ")).not.toContain("Morning brief");
    });

    it("logs a failed send by its reason, retries a transient one once, and does not throw", async () => {
        const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

        state.sendOutcome = { reason: "http_429", status: "retry" };
        await announceRun(withLock("open"), announcement);
        await announceRun(withLock("open"), { ...announcement, attempt: 1 });

        expect(scheduled).toHaveLength(1);
        expect(scheduled[0]).toMatchObject({ args: { attempt: 1 }, delay: 30_000, options: { shardKey: OWNER } });
        expect(warn).toHaveBeenCalledWith("[messenger-delivery] telegram message not sent (http_429)");
    });

    it.each([
        ["the owner turned delivery off", { connectionId: null, deleting: false }],
        ["the owner chose another chat", { connectionId: "conn-2", deleting: false }],
        ["the owner's erasure has begun", { connectionId: "conn-1", deleting: true }],
    ])("sends nothing when %s after it was queued, on the first attempt or a delayed retry", async (_name, target) => {
        state.target = target;

        await announceRun(withLock("open"), announcement);
        await announceRun(withLock("open"), { ...announcement, attempt: 1 });

        expect(state.sent).toEqual([]);
    });

    it("a delayed retry stops when the owner opted out after the first attempt failed", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        state.sendOutcome = { reason: "http_429", status: "retry" };

        await announceRun(withLock("open"), announcement);
        expect(state.sent).toHaveLength(1);

        state.target = { connectionId: null, deleting: false };
        await announceRun(withLock("open"), { ...announcement, attempt: 1 });

        expect(state.sent).toHaveLength(1);
    });

    it("does not retry a final failure or a refusal", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});

        for (const status of ["failed", "refused"]) {
            state.sendOutcome = { reason: "x", status };
            await announceRun(withLock("open"), announcement);
        }

        expect(scheduled).toEqual([]);
    });
});
