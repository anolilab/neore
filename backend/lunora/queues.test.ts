import { describe, expect, it, vi } from "vitest";

import { JOB_DISPATCH_TIMEOUT_MS } from "./lib/job-queue-config";
import { jobs, jobsDeadLetters, lapseOfDeadJob } from "./queues";

const message = (id: string, run: () => Promise<unknown>) => {
    return {
        ack: vi.fn(),
        attempts: 1,
        body: { args: { id }, functionPath: "tasks_execute:runTaskRound", shardKey: "user-a" },
        id,
        retry: vi.fn(),
        run: vi.fn(run),
    };
};

describe("jobs consumer", () => {
    it("dispatches each job on its shard with the long timeout, acks the ones that ran, then rethrows a failure", async () => {
        const failure = Object.assign(new Error("Thread not found"), { code: "NOT_FOUND" });
        const ok = message("m1", async () => undefined);
        const failed = message("m2", async () => {
            throw failure;
        });

        await expect(jobs.handler?.({} as never, { messages: [ok, failed], queue: "neore-backend-jobs" } as never)).rejects.toBe(failure);

        expect(ok.run).toHaveBeenCalledWith(
            { __lunoraRef: "tasks_execute:runTaskRound" },
            { id: "m1" },
            { shardKey: "user-a", timeoutMs: JOB_DISPATCH_TIMEOUT_MS },
        );
        expect(ok.ack).toHaveBeenCalledOnce();
        expect(failed.ack).not.toHaveBeenCalled();
    });
});

const onceJob = (extra: Record<string, unknown> = {}) => {
    return {
        args: {
            args: { model: "m" },
            jobId: "job-1",
            onLapse: {
                args: JSON.stringify({ charge: { count: 1, key: "k", windowStart: 1 }, threadId: "t1", userId: "u1" }),
                target: "chat_media_abandon:failAbandonedMediaJob",
            },
            target: "chat_functions:generateImage",
            ...extra,
        },
        functionPath: "lib_job_once:runJobOnce",
        shardKey: "user-a",
    };
};

describe("jobs dead-letter consumer", () => {
    it("hands a once-job the queue gave up on to the guarded lapse, with the job's id, its handler and its owner", async () => {
        const dead = { ack: vi.fn(), body: onceJob(), id: "d1", run: vi.fn(async () => undefined) };

        await jobsDeadLetters.handler?.({} as never, { messages: [dead], queue: "neore-backend-jobs-dlq" } as never);

        expect(dead.run).toHaveBeenCalledWith(
            { __lunoraRef: "lib_job_once:lapseUnclaimedJob" },
            {
                jobId: "job-1",
                onLapse: {
                    args: JSON.stringify({ charge: { count: 1, key: "k", windowStart: 1 }, threadId: "t1", userId: "u1" }),
                    target: "chat_media_abandon:failAbandonedMediaJob",
                },
            },
            { shardKey: "user-a", timeoutMs: JOB_DISPATCH_TIMEOUT_MS },
        );
        expect(dead.ack).toHaveBeenCalledOnce();
    });

    it("acks a job it has nothing to run for, and retries one whose lapse dispatch failed instead of acking it", async () => {
        const plain = { ack: vi.fn(), body: { args: {}, functionPath: "tasks_execute:runTaskRound" }, id: "d2", retry: vi.fn(), run: vi.fn() };
        const failing = {
            ack: vi.fn(),
            body: onceJob(),
            id: "d3",
            retry: vi.fn(),
            run: vi.fn(async () => {
                throw new Error("down");
            }),
        };

        await jobsDeadLetters.handler?.({} as never, { messages: [plain, failing], queue: "neore-backend-jobs-dlq" } as never);

        expect(plain.run).not.toHaveBeenCalled();
        expect(plain.ack).toHaveBeenCalledOnce();
        expect(plain.retry).not.toHaveBeenCalled();
        expect(failing.retry).toHaveBeenCalledOnce();
        expect(failing.ack).not.toHaveBeenCalled();
    });

    it("reads nothing from a message that is not a well-formed once-job", () => {
        expect(lapseOfDeadJob(undefined)).toBeUndefined();
        expect(lapseOfDeadJob(onceJob({ jobId: 5 }) as never)).toBeUndefined();
        expect(lapseOfDeadJob(onceJob({ onLapse: undefined }) as never)).toBeUndefined();
        expect(lapseOfDeadJob(onceJob({ onLapse: { target: "x:y" } }) as never)?.args).toEqual({ jobId: "job-1", onLapse: { target: "x:y" } });
    });
});
