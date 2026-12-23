/**
 * `enqueueJob(ref, args, { once })` routes a job through `runJobOnce`, which
 * claims the stamped `jobId` before the target runs. Media generation relies on
 * it: every delivery would otherwise be a second paid provider call.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { internal } from "../_generated/internal";
import schema from "../schema";
import { jobsQueueMessages } from "../../test/stubs/cloudflare-workers";
import { claimKey, completeKey, releaseKey } from "./claim-once";
import { JOB_LEASE_MS, JOB_SCOPE, lapseUnclaimedJob, runJobOnce } from "./job-once";
import { enqueueJob } from "./job-queue";

const NOW = 1_800_000_000_000;

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    jobsQueueMessages.length = 0;
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
    vi.useRealTimers();
});

/** An action ctx whose `runAction` records (or fails) the target call. */
const actionContext = (target: (path: string, args: unknown) => unknown = () => {}) => {
    const ran: { args: unknown; path: string }[] = [];
    const ctx = {
        runAction: async (reference: { __lunoraRef: string }, args: unknown) => {
            ran.push({ args, path: reference.__lunoraRef });

            return target(reference.__lunoraRef, args);
        },
        runMutation: async (reference: unknown, args: unknown) => {
            const registered =
                { [internal.lib.claim_once.claimKey.__lunoraRef]: claimKey, [internal.lib.claim_once.releaseKey.__lunoraRef]: releaseKey }[
                    (reference as { __lunoraRef: string }).__lunoraRef
                ] ?? completeKey;

            return await harness.run(async (inner: any) => await inner.runMutation(registered, args));
        },
    };

    return { ctx, ran };
};

const deliver = async (ctx: unknown, jobId = "job-1") =>
    await (runJobOnce as unknown as { handler: (ctx: unknown, args: unknown) => Promise<unknown> }).handler(ctx, {
        args: { prompt: "a cat" },
        jobId,
        target: "chat_functions:generateImage",
        userId: "u1",
    });

describe("enqueueJob with once", () => {
    it("stamps a jobId and wraps the target in runJobOnce", async () => {
        await enqueueJob(
            internal.chat.functions.generateAudio,
            { model: "m", prompt: "p", threadId: "t", userId: "u1" },
            {
                once: { onLapse: { args: { threadId: "t" }, ref: internal.chat.media_abandon.failAbandonedMediaJob }, userId: "u1" },
            },
        );

        const body = jobsQueueMessages[0]?.body as { args: Record<string, unknown>; functionPath: string };

        expect(body.functionPath).toBe("lib_job_once:runJobOnce");
        expect(body.args).toStrictEqual({
            args: { model: "m", prompt: "p", threadId: "t", userId: "u1" },
            jobId: expect.any(String),
            onLapse: { args: JSON.stringify({ threadId: "t" }), target: "chat_media_abandon:failAbandonedMediaJob" },
            target: "chat_functions:generateAudio",
            userId: "u1",
        });
    });
});

describe("runJobOnce", () => {
    it("runs the target for the first delivery only", async () => {
        const { ctx, ran } = actionContext();

        await deliver(ctx);
        await deliver(ctx);

        // The target gets the claim key as `jobId`, to stamp on what it creates.
        expect(ran).toStrictEqual([{ args: { jobId: "job-1", prompt: "a cat" }, path: "chat_functions:generateImage" }]);
    });

    it("completes the claim when the target throws, so the queue's retry is a no-op", async () => {
        const failing = actionContext(() => {
            throw new Error("provider down");
        });

        await expect(deliver(failing.ctx)).rejects.toThrow("provider down");

        vi.setSystemTime(NOW + JOB_LEASE_MS + 1);

        const retry = actionContext();

        await deliver(retry.ctx);
        expect(retry.ran).toHaveLength(0);
    });

    it("gives the claim back when the target answers skipped, so the same job id can run once the work is allowed", async () => {
        const skipping = actionContext(() => {
            return { skipped: true };
        });

        await deliver(skipping.ctx);

        const again = actionContext();

        await deliver(again.ctx);
        expect(again.ran).toHaveLength(1);

        // Once it ran for real, the claim stands: a redelivery does nothing.
        const late = actionContext();

        await deliver(late.ctx);
        expect(late.ran).toHaveLength(0);
    });

    it("keeps the claim for a target that returns anything else, null included", async () => {
        await deliver(actionContext(() => null).ctx);

        const again = actionContext();

        await deliver(again.ctx);
        expect(again.ran).toHaveLength(0);
    });

    it("never re-runs a job whose delivery died mid-run — a late redelivery is refused too", async () => {
        // A delivery that claimed and then vanished: the lease is taken, never completed.
        await harness.run(
            async (inner: any) => await inner.runMutation(claimKey, { key: "job-1", leaseMs: JOB_LEASE_MS, scope: "job", ttlMs: 24 * 60 * 60 * 1000 }),
        );

        vi.setSystemTime(NOW + JOB_LEASE_MS + 1);

        const late = actionContext();

        await deliver(late.ctx);
        expect(late.ran).toHaveLength(0);
    });
});

describe("lapseUnclaimedJob (the dead-letter consumer's lapse)", () => {
    const onLapse = { args: JSON.stringify({ threadId: "t1", userId: "u1" }), target: "chat_media_abandon:failAbandonedMediaJob" };
    const lapse = async (jobId = "job-1"): Promise<boolean> =>
        await harness.run(async (inner: any) => await inner.runMutation(lapseUnclaimedJob, { jobId, onLapse, userId: "u1" }));
    const scheduledFor = (jobId: string) => harness.scheduler.list().filter((job: any) => job.args?.claimKey === jobId);

    it("runs the job's own lapse handler, with the job's id as its claim key, when no delivery ever claimed it", async () => {
        await expect(lapse()).resolves.toBe(true);

        const [job] = scheduledFor("job-1");

        expect(job?.args).toEqual({ claimKey: "job-1", threadId: "t1", userId: "u1" });
    });

    it("leaves a job a delivery holds to the lease reaper: nothing is failed or refunded under a job that may still be running", async () => {
        // A delivery claimed it and is still running.
        const claimed = await harness.run(
            async (inner: any) => await inner.runMutation(claimKey, { key: "job-1", leaseMs: JOB_LEASE_MS, scope: JOB_SCOPE, ttlMs: 60_000, userId: "u1" }),
        );

        expect(claimed).toBe(true);
        await expect(lapse()).resolves.toBe(false);
        expect(scheduledFor("job-1")).toEqual([]);
    });

    it("takes the claim, so a delivery that arrives later runs nothing, and a second lapse does nothing", async () => {
        await expect(lapse()).resolves.toBe(true);
        await expect(lapse()).resolves.toBe(false);

        const { ctx, ran } = actionContext();

        await deliver(ctx);

        expect(ran).toEqual([]);
        expect(scheduledFor("job-1")).toHaveLength(1);
    });
});
