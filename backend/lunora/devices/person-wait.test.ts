/** A chat that needs its owner for a background command: marked only while one runs, told once per wait, and cleared with the last command. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { addMessagesHandler } from "../agent/messages";
import schema from "../schema";
import { NO_SUCH_JOB_ERROR, SHELL_JOB_OUTPUT_TOOL } from "./lib/constants";
import { recordJobResult, stopThreadJobs } from "./lib/jobs";
import { setPersonWait } from "./person-wait";

const OWNER = "user-owner";
const MINUTE = 60_000;

let harness: ReturnType<typeof lunoraTest>;
let deviceId: string;
let threadId: string;

const run = async <T>(work: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(work)) as T;

const wait = async (waiting: boolean, userId = OWNER): Promise<{ status: string }> =>
    await run(async (ctx) => await ctx.runMutation(setPersonWait, { threadId, userId, waiting }));

const thread = async (): Promise<Record<string, unknown>> => await run(async (ctx) => await ctx.db.get("threads", threadId));

const alerts = async (): Promise<Record<string, unknown>[]> =>
    await run(async (ctx) => {
        const { page } = await ctx.db.notifications.findMany({ where: { userId: OWNER } });

        return page as Record<string, unknown>[];
    });

/** A command left running on the computer until `endsAt`. */
const runningCommand = async (jobId: string, endsAt: number): Promise<any> =>
    await run(async (ctx) => {
        const callId = await ctx.db.insert("deviceCalls", {
            createdAt: Date.now(),
            deadline: Date.now(),
            deviceId,
            deviceName: "nova",
            envelope: "",
            input: '{"command":"npm login"}',
            jobExpiresAt: endsAt,
            jobId,
            signature: "",
            status: "completed",
            taintedBy: [],
            threadId,
            toolName: "shell_run",
            userId: OWNER,
        });

        return await ctx.db.get("deviceCalls", callId);
    });

describe("a background command that waits for the person", () => {
    beforeEach(async () => {
        harness = lunoraTest(schema as never);
        await run(async (ctx) => {
            deviceId = await ctx.db.insert("devices", { createdAt: 0, name: "nova", platform: "linux", userId: OWNER });
            threadId = await ctx.db.insert("threads", {
                model: "m",
                snoozedUntil: Date.now() + 60 * MINUTE,
                status: "running",
                title: "Publish the package",
                updatedAt: 1,
                userId: OWNER,
            });
        });
    });

    afterEach(() => {
        harness.close();
    });

    it("counts no command whose end is only waiting for the chat to be free", async () => {
        const call = await runningCommand("job-1", Date.now() + 5 * MINUTE);

        // The computer said it ended; its report waits for the chat, and its row stays shown until then.
        await run(async (ctx) => await ctx.db.patch("deviceCalls", call._id, { jobEndedAt: Date.now() - 1000, jobWake: true }));

        await expect(wait(true)).resolves.toStrictEqual({ status: "no_command" });
    });

    it("marks the chat until its last command must have ended, wakes it from a snooze, and tells the owner once", async () => {
        const soon = Date.now() + 5 * MINUTE;
        const later = Date.now() + 20 * MINUTE;

        await runningCommand("job-1", later);
        await runningCommand("job-2", soon);

        expect(await wait(true)).toEqual({ status: "marked" });
        expect(await wait(true)).toEqual({ status: "marked" });

        const marked = await thread();

        expect(marked).toMatchObject({ inputNeededUntil: later, status: "running" });
        expect(marked).not.toHaveProperty("snoozedUntil");
        expect(await alerts()).toMatchObject([{ link: `/chat/${threadId}`, title: "Publish the package", type: "input_needed" }]);

        expect(await wait(false)).toEqual({ status: "done" });
        expect(await thread()).not.toHaveProperty("inputNeededUntil");
    });

    it("marks nothing without a running command, and nothing in another person's chat", async () => {
        expect(await wait(true)).toEqual({ status: "no_command" });

        await runningCommand("job-1", Date.now() + MINUTE);

        expect(await wait(true, "someone-else")).toEqual({ status: "not_allowed" });
        expect(await thread()).not.toHaveProperty("inputNeededUntil");
        expect(await alerts()).toEqual([]);
    });

    it("clears the mark when the last command ends, not when one of two does", async () => {
        await runningCommand("job-1", Date.now() + 20 * MINUTE);
        await runningCommand("job-2", Date.now() + 20 * MINUTE);
        await wait(true);

        const ended = async (jobId: string): Promise<void> => {
            await run(async (ctx) => {
                const call = { createdAt: Date.now(), deviceId, input: JSON.stringify({ jobId }), threadId, toolName: SHELL_JOB_OUTPUT_TOOL };

                await recordJobResult(ctx, call as never, { error: NO_SUCH_JOB_ERROR, status: "failed" }, Date.now());
            });
        };

        await ended("job-1");
        expect(await thread()).toHaveProperty("inputNeededUntil");

        await ended("job-2");
        expect(await thread()).not.toHaveProperty("inputNeededUntil");
    });

    it("clears the mark when the owner writes in the chat again, not when someone else does", async () => {
        const say = async (userId: string): Promise<void> => {
            await run(
                async (ctx) =>
                    await addMessagesHandler(ctx, {
                        fromUser: true,
                        messages: [{ message: { content: "Done, I signed in", role: "user" } }],
                        threadId: threadId as never,
                        userId,
                    } as never),
            );
        };

        await runningCommand("job-1", Date.now() + 20 * MINUTE);
        await wait(true);
        await say("collaborator");
        expect(await thread()).toHaveProperty("inputNeededUntil");

        await say(OWNER);
        expect(await thread()).not.toHaveProperty("inputNeededUntil");
    });

    it("clears the mark when the person stops the reply", async () => {
        await runningCommand("job-1", Date.now() + 20 * MINUTE);
        await wait(true);
        await run(async (ctx) => await stopThreadJobs(ctx, threadId as never, Date.now()));

        expect(await thread()).not.toHaveProperty("inputNeededUntil");
    });
});
