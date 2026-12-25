/**
 * `afterRun` awaits the reply's timing patch before it returns, so an action
 * does not end with the mutation in flight, and a failed patch never throws
 * into the run.
 */
import { describe, expect, it, vi } from "vitest";

import { internal } from "../../_generated/internal";
import { streamLogger } from "../../lib/logger";
import { runInShard } from "../../lib/shard-context";
import { afterRun } from "./agent-run";

const reply = { _id: "msg-1", message: { content: "Hello", role: "assistant" } };

const baseArgs = {
    extractMemory: false,
    firstTokenTime: 1050,
    prompt: "",
    savedMessages: [reply] as never,
    summarizeThread: true,
    threadId: "thread-1",
    timingStart: 1000,
    userId: "user-a",
};

describe(afterRun, () => {
    it("settles the timing patch after the other work is scheduled and before it returns", async () => {
        expect.assertions(4);

        const order: string[] = [];
        const patchGates: (() => void)[] = [];
        const ctx = {
            runMutation: vi.fn(async (ref: unknown) => {
                if (ref !== internal.agent.messages.patchMessageTiming) {
                    return;
                }

                order.push("patch:start");
                await new Promise<void>((resolve) => {
                    patchGates.push(resolve);
                });
                order.push("patch:done");
            }),
            scheduler: {
                runAfter: vi.fn(async () => {
                    order.push("schedule");

                    return "job";
                }),
            },
        };

        const done = (async () => {
            await afterRun(ctx as never, baseArgs);
            order.push("returned");
        })();

        // Still pending: the patch has not finished.
        await new Promise((resolve) => {
            setTimeout(resolve, 0);
        });

        expect(order).not.toContain("returned");

        for (const open of patchGates) {
            open();
        }

        await done;

        expect(order.indexOf("patch:start")).toBeLessThan(order.indexOf("schedule"));
        expect(order.indexOf("patch:done")).toBeLessThan(order.indexOf("returned"));
        expect(ctx.runMutation).toHaveBeenCalledWith(internal.agent.messages.patchMessageTiming, {
            durationMs: expect.any(Number),
            messageId: "msg-1",
            ttftMs: 50,
        });
    });

    it("does not throw when the timing patch fails", async () => {
        expect.assertions(1);

        const ctx = {
            runMutation: vi.fn(async () => {
                throw new Error("shard busy");
            }),
            scheduler: { runAfter: vi.fn(async () => "job") },
        };

        await expect(afterRun(ctx as never, baseArgs)).resolves.toBeUndefined();
    });

    it("does not throw when a runMutation throws before returning a promise", async () => {
        expect.assertions(1);

        const ctx = {
            runMutation: vi.fn(() => {
                throw new Error("sync failure");
            }),
            scheduler: { runAfter: vi.fn(async () => "job") },
        };

        await expect(afterRun(ctx as never, baseArgs)).resolves.toBeUndefined();
    });

    it("logs a rejected runAfter and still resolves", async () => {
        expect.assertions(3);

        const warn = vi.spyOn(streamLogger, "warn").mockImplementation(() => undefined);
        const failure = new Error("scheduler down");
        const ctx = {
            runMutation: vi.fn(async () => undefined),
            scheduler: {
                runAfter: vi.fn(async () => {
                    throw failure;
                }),
            },
        };

        await expect(afterRun(ctx as never, { ...baseArgs, extractMemory: true, prompt: "Hi" })).resolves.toBeUndefined();

        expect(ctx.scheduler.runAfter).toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith("[afterRun] Scheduling the post-run work failed:", failure);

        warn.mockRestore();
    });

    it("resolves only after the scheduling has settled", async () => {
        expect.assertions(2);

        const finishers: (() => void)[] = [];
        const ctx = {
            runMutation: vi.fn(async () => undefined),
            scheduler: {
                runAfter: vi.fn(
                    async () =>
                        await new Promise<string>((resolve) => {
                            finishers.push(() => resolve("job"));
                        }),
                ),
            },
        };
        let returned = false;
        const done = (async () => {
            await afterRun(ctx as never, { ...baseArgs, extractMemory: true, prompt: "Hi" });
            returned = true;
        })();

        await new Promise((resolve) => {
            setTimeout(resolve, 0);
        });

        expect(returned).toBe(false);

        for (const finish of finishers) {
            finish();
        }

        await done;

        expect(returned).toBe(true);
    });
});

describe("the idle-thread summary job", () => {
    const summaryJobs = (runAfter: ReturnType<typeof vi.fn>) =>
        runAfter.mock.calls.filter((call: unknown[]) => call[1] === internal.agent.thread_summaries.runThreadSummary);

    const run = async (rows: { _id: string; order: number; stepOrder: number }[], summarizeThread = true) => {
        const runAfter = vi.fn(async (_delayMs: number, _target: unknown, _args?: unknown) => "job");

        await afterRun({ runMutation: vi.fn(async () => undefined), scheduler: { runAfter } } as never, {
            ...baseArgs,
            savedMessages: rows.map((row) => {
                return { ...row, message: { content: "x", role: "assistant" } };
            }) as never,
            summarizeThread,
        });

        return runAfter;
    };

    it("is scheduled a few minutes after a reply in a long-running thread, naming the reply's last row", async () => {
        expect.assertions(3);

        const runAfter = await run([
            { _id: "user-row", order: 40, stepOrder: 0 },
            { _id: "tool-row", order: 40, stepOrder: 1 },
            { _id: "last-row", order: 40, stepOrder: 2 },
        ]);
        const [job] = summaryJobs(runAfter);

        expect(summaryJobs(runAfter)).toHaveLength(1);
        expect(job?.[0]).toBe(5 * 60 * 1000);
        expect(job?.[2]).toStrictEqual({ afterMessageId: "last-row", threadId: "thread-1" });
    });

    it("is not scheduled for a thread of only a few turns", async () => {
        expect.assertions(1);

        expect(summaryJobs(await run([{ _id: "last-row", order: 3, stepOrder: 1 }]))).toHaveLength(0);
    });

    it("is not scheduled for a user who has not switched summaries on, so an opted-out reply costs no job", async () => {
        expect.assertions(1);

        expect(summaryJobs(await run([{ _id: "last-row", order: 40, stepOrder: 1 }], false))).toHaveLength(0);
    });

    it("moves with each reply: a second reply schedules its own job for its own last row", async () => {
        expect.assertions(2);

        const first = summaryJobs(await run([{ _id: "reply-1", order: 40, stepOrder: 1 }]));
        const second = summaryJobs(await run([{ _id: "reply-2", order: 41, stepOrder: 1 }]));

        expect(first[0]?.[2].afterMessageId).toBe("reply-1");
        expect(second[0]?.[2].afterMessageId).toBe("reply-2");
    });
});

describe("the learned-procedure capture", () => {
    const CANARY = "zx-canary-7731";
    const toolRow = (toolName: string, output: Record<string, unknown>) => {
        return {
            _id: `tool-${toolName}`,
            message: {
                content: [
                    { input: { q: CANARY }, toolCallId: "c", toolName, type: "tool-call" },
                    { output, toolCallId: "c", toolName, type: "tool-result" },
                ],
                role: "tool",
            },
            tool: true,
        };
    };
    const longRun = [
        ...["webSearch", "webSearch", `mcp_deploy__${CANARY}`, "webSearch"].map((name) => toolRow(name, { type: "text", value: CANARY })),
        { _id: "reply", message: { content: `Done: ${CANARY}`, role: "assistant" } },
    ];
    const captureArgs = {
        ...baseArgs,
        extractMemory: true,
        learnedSkills: true,
        prompt: `Release the web app, then tag it\n\n[attached page: ${CANARY}]`,
        promptMessageId: "prompt-1",
        quotablePrompt: "Release the web app, then tag it",
        savedMessages: longRun as never,
        steered: [{ notTyped: true, sentAt: 1, text: `from the extension ${CANARY}` }],
        summarizeThread: false,
    };
    const scheduledCapture = async (args: Record<string, unknown>) => {
        const ctx = { runMutation: vi.fn(async () => undefined), scheduler: { runAfter: vi.fn(async () => "job") } };

        await afterRun(ctx as never, args as never);

        return ctx.scheduler.runAfter.mock.calls
            .filter((call) => (call as unknown[])[1] === internal.skills.learned_capture.captureLearnedProcedure)
            .map((call) => (call as unknown[])[2] as Record<string, unknown>);
    };

    it("is scheduled for the owner's finished reply with the typed words and the step kinds, nothing else of the run", async () => {
        const [job, ...rest] = await scheduledCapture(captureArgs);

        expect(rest).toEqual([]);
        expect(job).toStrictEqual({
            private: false,
            promptMessageId: "prompt-1",
            steps: [
                { kind: "webSearch", ok: true },
                { kind: "webSearch", ok: true },
                { kind: "mcp", ok: true },
                { kind: "webSearch", ok: true },
            ],
            threadId: "thread-1",
            typed: "Release the web app, then tag it",
            typedSteers: 0,
            userId: "user-a",
        });
        expect(JSON.stringify(job)).not.toContain(CANARY);
    });

    it("carries the run's bot or project", async () => {
        const [inBot] = await scheduledCapture({ ...captureArgs, botId: "bot-1" });
        const [inProject] = await scheduledCapture({ ...captureArgs, projectId: "project-1" });

        expect(inBot).toMatchObject({ botId: "bot-1" });
        expect(inProject).toMatchObject({ projectId: "project-1" });
    });

    it("is not scheduled when the setting is off or not passed, memory is not extracted, or the reply has no prompt of its own", async () => {
        expect(await scheduledCapture({ ...captureArgs, learnedSkills: false })).toEqual([]);
        expect(await scheduledCapture({ ...captureArgs, learnedSkills: undefined })).toEqual([]);
        expect(await scheduledCapture({ ...captureArgs, extractMemory: false })).toEqual([]);
        expect(await scheduledCapture({ ...captureArgs, promptMessageId: undefined })).toEqual([]);
    });

    it("is not scheduled for a privacy marker anywhere in the turn, a steer the owner did not type included", async () => {
        expect(await scheduledCapture({ ...captureArgs, steered: [{ notTyped: true, sentAt: 1, text: "keep this [private]" }] })).toEqual([]);
        expect(await scheduledCapture({ ...captureArgs, prompt: "🔒 Release the web app" })).toEqual([]);
    });

    it("is not scheduled for a collaborator's reply in a chat the owner shared", async () => {
        expect(await runInShard("user-owner", async () => await scheduledCapture(captureArgs))).toEqual([]);
    });

    it("is not scheduled for a short run nobody steered, or a turn with no typed words", async () => {
        expect(await scheduledCapture({ ...captureArgs, savedMessages: longRun.slice(1) as never })).toEqual([]);
        expect(await scheduledCapture({ ...captureArgs, quotablePrompt: "" })).toEqual([]);
    });

    it("keeps a typed steer whole after a prompt that fills the typed text, cutting the prompt instead", async () => {
        const [job] = await scheduledCapture({
            ...captureArgs,
            quotablePrompt: "Release the web app. ".repeat(400),
            steered: [{ sentAt: 1, text: "actually, tag it as staging first" }],
        });
        const typed = String(job?.typed);

        expect(typed).toHaveLength(4000);
        expect(typed.endsWith("\n\nactually, tag it as staging first")).toBe(true);
    });

    it("is not scheduled for a secret or a health detail in a part of the typed text the cut leaves out", async () => {
        const longSteers = [{ sentAt: 1, text: "c".repeat(4100) }];
        const token = ["gh", "p_", "Zq8LmV2xR7tYw4KpN3bC9dF6hJ1sA5gE0uIo"].join("");

        expect(await scheduledCapture({ ...captureArgs, quotablePrompt: `Push with ${token} then tag`, steered: longSteers })).toEqual([]);
        expect(await scheduledCapture({ ...captureArgs, quotablePrompt: "I have diabetes. Release the web app", steered: longSteers })).toEqual([]);
    });

    it("keeps the end of typed steers longer than the whole typed text, the newest correction", async () => {
        const [job] = await scheduledCapture({
            ...captureArgs,
            steered: [
                { sentAt: 1, text: "a".repeat(2100) },
                { sentAt: 2, text: `${"b".repeat(2100)} tag it as staging` },
            ],
        });
        const typed = String(job?.typed);

        expect(typed).toHaveLength(4000);
        expect(typed.endsWith("b tag it as staging")).toBe(true);
    });

    it("carries a typed steer and counts it, so a short steered run is drafted from", async () => {
        const [job] = await scheduledCapture({
            ...captureArgs,
            savedMessages: longRun.slice(2) as never,
            steered: [{ sentAt: 1, text: "use the staging tag" }],
        });

        expect(job).toMatchObject({ typed: "Release the web app, then tag it\n\nuse the staging tag", typedSteers: 1 });
    });
});

describe("afterRun and a connector to sign in to again", () => {
    const connectorStates = [{ kind: "signed_out" as const, name: "Notion", slug: "notion" }];
    const scheduled = async (args: Parameters<typeof afterRun>[1]) => {
        const runAfter = vi.fn<(delayMs: number, target: unknown, args?: unknown) => Promise<string>>(async () => "job");

        await afterRun({ runMutation: vi.fn(async () => null), scheduler: { runAfter } } as never, args);

        return runAfter.mock.calls.filter(([, target]) => (target as unknown) === internal.chat.connector_state.recordConnectorState);
    };

    it("leaves the note on the reply's first row, for the person the run was for", async () => {
        const calls = await scheduled({ ...baseArgs, connectorStates });

        expect(calls).toHaveLength(1);
        expect(calls[0]?.[2]).toStrictEqual({ connectors: connectorStates, messageId: "msg-1", userId: "user-a" });
    });

    it("schedules nothing for a run that could use every connector, or that saved no reply", async () => {
        await expect(scheduled(baseArgs)).resolves.toHaveLength(0);
        await expect(scheduled({ ...baseArgs, connectorStates: [] })).resolves.toHaveLength(0);
        await expect(scheduled({ ...baseArgs, connectorStates, savedMessages: [] })).resolves.toHaveLength(0);
    });
});

describe("afterRun's memory job and the run's organization", () => {
    const extractionJob = async (ctxFlags: Record<string, unknown>): Promise<Record<string, unknown> | undefined> => {
        const runAfter = vi.fn(async () => "job");

        await afterRun({ runMutation: vi.fn(async () => null), scheduler: { runAfter }, ...ctxFlags } as never, {
            ...baseArgs,
            extractMemory: true,
            prompt: "I live in Lisbon",
            promptAt: 0,
            quotablePrompt: "I live in Lisbon",
            savedMessages: [{ _id: "msg-1", message: { content: "Nice city.", role: "assistant" }, order: 1, stepOrder: 0 }] as never,
            steered: [],
            summarizeThread: false,
        });

        const call = runAfter.mock.calls.find((args) => (args as unknown[])[1] === internal.memory.extract.extractMemories) as unknown[] | undefined;

        return call?.[2] as Record<string, unknown> | undefined;
    };

    it("tells the job that the session's organization could not be confirmed, so a chat with none of its own learns nothing", async () => {
        expect(await extractionJob({ sessionOrganizationUnknown: true })).toMatchObject({ sessionOrganizationUnknown: true });
    });

    it("sends no such mark for a run whose organization was confirmed", async () => {
        expect(await extractionJob({})).not.toHaveProperty("sessionOrganizationUnknown");
    });
});
