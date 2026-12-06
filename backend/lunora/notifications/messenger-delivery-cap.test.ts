/**
 * The owner's hourly cap on announcements, with the real limiter and the real claim: a schedule that fails gives back the one
 * unit it took (so a scheduler outage and a redelivered settlement cannot spend the cap on nothing), a reached cap still skips
 * and keeps the run's claim, and a schedule that works spends exactly one.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { hasClaim } from "../lib/claim-once";
import { createRatelimit } from "../lib/rate-limiter";
import schema from "../schema";
import { queueMessengerDelivery } from "./messenger-delivery";

vi.mock("../env", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../env")>()), SITE_URL: "https://app.example" };
});

const OWNER = "user-owner";
const CAP = 30;

let harness: ReturnType<typeof lunoraTest>;

const run = (runKey: string) => {
    return { connectionId: "" as never, kind: "trigger" as const, name: "Daily", runKey, sourceId: "trigger-1", threadId: "thread-1", userId: OWNER };
};

/** Queues `runKey` against a scheduler that works, or one that throws, and says what was left of the cap. */
const attempt = async (runKey: string, schedulerWorks: boolean): Promise<{ claimed: boolean; outcome: string; remaining: number }> =>
    await harness.run(async (ctx: any) => {
        const connection = await ctx.db.query("messengerConnections").first();
        const connectionId = connection._id;
        const scheduler = {
            runAfter: async () => {
                if (!schedulerWorks) {
                    throw new Error("the scheduler is down");
                }

                return "job";
            },
        };
        const outcome = await queueMessengerDelivery({ db: ctx.db, scheduler } as never, { ...run(runKey), connectionId });
        const { remaining } = await createRatelimit("messenger/delivery:free", ctx.db).getRemaining(OWNER);

        return { claimed: await hasClaim(ctx, "messenger-delivery", `trigger:${runKey}`), outcome, remaining };
    });

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("messengerConnections", {
                connectedAt: 1,
                direct: true,
                platform: "telegram",
                platformChatId: "chat-1",
                platformUserId: "contact-1",
                status: "active",
                userId: OWNER,
            }),
    );
});

afterEach(() => {
    harness.close();
    vi.restoreAllMocks();
});

describe("the owner's cap on announcements", () => {
    it("spends exactly one unit on a schedule that works", async () => {
        expect(await attempt("exec-1", true)).toEqual({ claimed: true, outcome: "queued", remaining: CAP - 1 });
    });

    it("leaves the budget as it was when the scheduler keeps failing and the settlement is redelivered", async () => {
        const first = await attempt("exec-1", false);

        expect(first).toEqual({ claimed: false, outcome: "failed", remaining: CAP });

        for (let redelivery = 0; redelivery < CAP + 5; redelivery += 1) {
            expect(await attempt("exec-1", false)).toEqual({ claimed: false, outcome: "failed", remaining: CAP });
        }

        // The scheduler is back: the same run queues, and costs the one unit.
        expect(await attempt("exec-1", true)).toEqual({ claimed: true, outcome: "queued", remaining: CAP - 1 });
    });

    it("gives back only its own unit, never another run's", async () => {
        await attempt("exec-1", true);
        await attempt("exec-2", true);

        expect(await attempt("exec-3", false)).toEqual({ claimed: false, outcome: "failed", remaining: CAP - 2 });
    });

    it("still skips a run once the cap is reached, and keeps its claim", async () => {
        for (let index = 0; index < CAP; index += 1) {
            const queued = await attempt(`exec-${String(index)}`, true);

            expect(queued.outcome).toBe("queued");
        }

        expect(await attempt("exec-over", true)).toEqual({ claimed: true, outcome: "skipped", remaining: 0 });
    });
});
