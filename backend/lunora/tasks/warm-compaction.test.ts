/**
 * Compacting a kept thread right after a task's run, against the real tables with a fake model: who gets it, that it is claimed and
 * charged once, and that a run whose thread or schedule does not fit asks the model nothing.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import type { ModelRequest } from "../chat/lib/last-model-request";
import { eraseUserThreadSummaries } from "../agent/thread-summaries";
import schema from "../schema";
import { cancelModelRequests } from "../agent/model-requests";
import { compactWhileWarm } from "./warm-compaction";

const { registry, rules, terms } = vi.hoisted(() => {
    return { registry: new Map<string, unknown>(), rules: { value: {} as Record<string, unknown> }, terms: { value: [] as { id: string; term: string }[] } };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../chat/lib/policy-space", async (importOriginal) => {
    return {
        ...(await importOriginal<Record<string, unknown>>()),
        threadPolicySpace: async () => {
            return { organizationId: null };
        },
    };
});
vi.mock("../chat/lib/model-filter-rules", () => {
    return { loadModelFilterRules: async () => rules.value };
});
vi.mock("../chat/lib/sensitive-terms-read", async () => {
    const { createSensitiveTermMask } = await vi.importActual<typeof import("../chat/lib/sensitive-terms")>("../chat/lib/sensitive-terms");

    return { readSensitiveTermMask: async () => (terms.value.length > 0 ? createSensitiveTermMask(terms.value) : undefined) };
});
vi.mock("../chat/lib/shared-thread-mask", () => {
    return { sharedBatchMaskFor: async () => undefined };
});
vi.mock("../auth/lib/better-auth-queries", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth/lib/better-auth-queries")>()),
        getMembersByUserId: async () => [],
        getUser: async (_ctx: unknown, userId: string) => {
            return { _id: userId };
        },
    };
});

const USER = "user-a";
const MODEL = "anthropic/claude-sonnet-5.6";
const HOUR = 3_600_000;
const TURN = "x".repeat(40_000);

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;
let taskId: string;
let runId: string;
let messageId: string;
let doGenerate: ReturnType<typeof vi.fn>;

const usage = { inputTokens: { cacheRead: 48_000, cacheWrite: 2000, total: 50_000 }, outputTokens: { total: 1000 } };
const answerOf = (text: string) => {
    return { content: [{ text, type: "text" }], finishReason: { raw: "stop", unified: "stop" }, usage, warnings: [] };
};

const patch = async (table: string, id: string, fields: Record<string, unknown>): Promise<void> => {
    await harness.run(async (ctx: any) => await ctx.db.patch(table, id, fields));
};

const setSettings = async (fields: Record<string, unknown>): Promise<void> => {
    await harness.run(async (ctx: any) => await ctx.db.insert("userSettings", { userId: USER, ...fields }));
};

const afterRun = async ({ cacheRead = 48_000, ...extra }: { cacheRead?: number; model?: string } = {}): Promise<void> => {
    const request = {
        answer: { ...answerOf("Report 5"), usage: { ...usage, inputTokens: { cacheRead, cacheWrite: 2000, total: cacheRead + 2000 } } },
        at: Date.now(),
        model: { doGenerate },
        options: { prompt: [{ content: [{ text: "Report", type: "text" }], role: "user" }] },
    } as unknown as ModelRequest;

    await harness.action(
        async (ctx: any) =>
            await compactWhileWarm(ctx, { lastRequest: { messageId, request }, model: MODEL, runId: runId as never, threadId, userId: USER, ...extra }),
    );
};

const rowsOf = async (table: string): Promise<any[]> => await harness.run(async (ctx: any) => await ctx.db.query(table).collect());
const summaries = async (): Promise<any[]> => await rowsOf("threadContextSummaries");
const charges = async (): Promise<any[]> => await rowsOf("rateLimits");

beforeAll(async () => {
    registerModule(registry, "agent_thread_summaries", await import("../agent/thread-summaries"));
    registerModule(registry, "tasks_warm_compaction", await import("./warm-compaction"));
    registerModule(registry, "lib_claim_once", await import("../lib/claim-once"));
});

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    rules.value = {};
    terms.value = [];
    doGenerate = vi.fn(async () => answerOf("Notes on the first reports"));

    await harness.run(async (ctx: any) => {
        threadId = await ctx.db.insert("threads", { createdAt: 1, status: "active", title: "T", updatedAt: 1, userId: USER });

        for (let index = 0; index < 10; index += 1) {
            messageId = await ctx.db.insert("messages", {
                message: { content: TURN, role: index % 2 === 0 ? "user" : "assistant" },
                order: Math.floor(index / 2),
                status: "success",
                stepOrder: index % 2,
                text: TURN,
                threadId,
                tool: false,
                userId: USER,
            });
        }

        taskId = await ctx.db.insert("tasks", {
            attemptCount: 0,
            createdAt: 1,
            cronExpression: "0 9 * * *",
            dependsOn: [],
            instructions: "Report",
            lastRunThreadId: threadId,
            maxRepairRounds: 2,
            nextRunAt: Date.now() + 20 * HOUR,
            recurring: true,
            runDestination: "continue_thread",
            status: "done",
            title: "Report",
            updatedAt: 1,
            userId: USER,
        });
        runId = await ctx.db.insert("taskRuns", { cycle: "c1", origin: "schedule", round: 0, startedAt: 1, status: "passed", taskId, threadId, userId: USER });
    });
});

afterEach(() => {
    harness.close();
});

describe("a kept thread after a run", () => {
    it("is compacted by one call that continues the run's request, and no message changes", async () => {
        await setSettings({ threadSummariesEnabled: true });

        const before = await rowsOf("messages");

        await afterRun();

        const [summary, ...others] = await summaries();

        expect(others).toStrictEqual([]);
        expect(summary).toMatchObject({ kind: "compact", summary: "Notes on the first reports", threadId, userId: USER });
        // The last two exchanges stay: the cut ends at the third one's reply.
        expect(summary.coveredUpToMessageId).toBe(before.find((row) => row.order === 2 && row.stepOrder === 1)._id);
        expect(await rowsOf("messages")).toStrictEqual(before);
        expect(doGenerate).toHaveBeenCalledTimes(1);
        expect(doGenerate.mock.calls[0]![0].prompt[0]).toStrictEqual({ content: [{ text: "Report", type: "text" }], role: "user" });
    });

    it("gives its call a signal that ends it before the thread's claim lapses", async () => {
        await setSettings({ threadSummariesEnabled: true });
        await afterRun();

        const { abortSignal } = doGenerate.mock.calls[0]![0];

        expect(abortSignal).toBeInstanceOf(AbortSignal);
        expect(abortSignal.aborted).toBe(false);
    });

    it("stores nothing, and leaves no claim, when a path that closes the chat cancels it while the call is out", async () => {
        await setSettings({ threadSummariesEnabled: true });
        doGenerate.mockImplementationOnce(async () => {
            await harness.run(async (ctx: any) => await cancelModelRequests(ctx, threadId as never));

            return answerOf("Notes nobody reads");
        });
        await afterRun();

        expect(await summaries()).toStrictEqual([]);
        const claims = await rowsOf("idempotencyClaims");

        expect(claims.filter((claim) => claim.scope === "thread-fold" || claim.scope === "thread-cut")).toStrictEqual([]);
    });

    it("is claimed and charged once, also when the round is delivered again", async () => {
        await setSettings({ threadSummariesEnabled: true });
        // Two deliveries at once: the claim lets one through.
        await Promise.all([afterRun(), afterRun()]);

        const charged = await charges();

        await afterRun();

        expect(doGenerate).toHaveBeenCalledTimes(1);
        expect(charged).toHaveLength(1);
        expect(await charges()).toStrictEqual(charged);
        expect(await summaries()).toHaveLength(1);
    });

    it("is left alone unless its owner asked for summaries, or for auto-compact at a size it has passed", async () => {
        await afterRun();
        expect(doGenerate).not.toHaveBeenCalled();

        const smallWindow = "anthropic/claude-haiku-4.5";

        await setSettings({ autoCompactThreshold: 50 });
        await afterRun({ model: smallWindow });
        expect(doGenerate).not.toHaveBeenCalled();

        await afterRun({ cacheRead: 110_000, model: smallWindow });
        expect(doGenerate).toHaveBeenCalledTimes(1);
    });

    it("loses the notes its setting asked for when that is switched off, but not a compaction the owner asked for", async () => {
        await setSettings({ threadSummariesEnabled: true });

        const rows = await rowsOf("messages");

        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("threadContextSummaries", {
                    coveredCount: 2,
                    coveredUpToMessageId: rows.find((row) => row.order === 0 && row.stepOrder === 1)._id,
                    createdAt: 1,
                    kind: "compact",
                    summary: "Asked for",
                    taintedBy: [],
                    threadId,
                    userId: USER,
                }),
        );
        await afterRun();
        expect(await summaries()).toMatchObject([{ summary: "Asked for" }, { bySetting: true, summary: "Notes on the first reports" }]);

        await harness.run(async (ctx: any) => await ctx.runMutation(eraseUserThreadSummaries, { before: Date.now(), userId: USER }));

        expect(await summaries()).toMatchObject([{ summary: "Asked for" }]);
    });

    it("stores nothing when the setting went off while the model wrote", async () => {
        await setSettings({ threadSummariesEnabled: true });
        doGenerate.mockImplementationOnce(async () => {
            const [settings] = await rowsOf("userSettings");

            await patch("userSettings", settings._id, { threadSummariesEnabled: false });

            return answerOf("Notes");
        });
        await afterRun();

        expect(await summaries()).toStrictEqual([]);
    });

    it("covers no turn the run was not sent: more rows than its window since the last compaction", async () => {
        await setSettings({ threadSummariesEnabled: true });
        await harness.run(async (ctx: any) => {
            const rows = await ctx.db.query("messages").collect();

            await ctx.db.insert("threadContextSummaries", {
                coveredCount: 1,
                coveredUpToMessageId: rows.find((row: any) => row.order === 0 && row.stepOrder === 0)._id,
                createdAt: 1,
                kind: "compact",
                summary: "Asked for",
                taintedBy: [],
                threadId,
                userId: USER,
            });

            for (let index = 0; index < 100; index += 1) {
                await ctx.db.insert("messages", {
                    message: { content: "step", role: "assistant" },
                    order: 1,
                    status: "success",
                    stepOrder: 2 + index,
                    text: "step",
                    threadId,
                    tool: false,
                    userId: USER,
                });
            }
        });
        await afterRun();

        expect(doGenerate).not.toHaveBeenCalled();
    });

    it("puts the owner's own sensitive terms back into the notes", async () => {
        await setSettings({ threadSummariesEnabled: true });
        terms.value = [{ id: "0a1b2c3d", term: "Project Falcon" }];

        const { placeholderFor } = await import("../chat/lib/sensitive-terms");

        doGenerate.mockResolvedValue(answerOf(`Notes on ${placeholderFor(terms.value as never, "Project Falcon")}`));
        await afterRun();

        expect(await summaries()).toMatchObject([{ summary: "Notes on Project Falcon" }]);
    });

    it("keeps its context, and can be compacted later, when the call fails or answers with a tool call", async () => {
        await setSettings({ threadSummariesEnabled: true });
        doGenerate.mockRejectedValueOnce(new Error("offline"));
        await afterRun();
        expect(await summaries()).toStrictEqual([]);

        doGenerate.mockResolvedValueOnce({ ...answerOf("Let me"), finishReason: { raw: "tool_use", unified: "tool-calls" } });
        await afterRun();
        expect(await summaries()).toStrictEqual([]);

        await afterRun();
        expect(await summaries()).toHaveLength(1);
    });
});

describe("a run that asks the model nothing", () => {
    beforeEach(async () => {
        await setSettings({ threadSummariesEnabled: true });
    });

    it.each<[string, () => Promise<void>]>([
        ["the thread is locked", async () => await patch("threads", threadId, { lockedAt: 1 })],
        ["the thread is temporary", async () => await patch("threads", threadId, { isTemporary: true })],
        ["the thread is deleted", async () => await patch("threads", threadId, { deleted: true })],
        ["the thread runs on a computer", async () => await patch("threads", threadId, { runner: "host" })],
        ["the thread is another person's", async () => await patch("threads", threadId, { userId: "user-b" })],
        ["the next run starts afresh", async () => await patch("tasks", taskId, { runDestination: "fresh_context" })],
        ["the next run comes within the cache's lifetime", async () => await patch("tasks", taskId, { nextRunAt: Date.now() + 4 * 60_000 })],
        ["there is no next run", async () => await patch("tasks", taskId, { nextRunAt: null })],
        ["a repair round is under way", async () => await patch("tasks", taskId, { activeCycle: "c1", status: "running" })],
        ["the task moved on to another thread", async () => await patch("tasks", taskId, { lastRunThreadId: "other" })],
        [
            "a reply is running",
            async () => {
                await harness.run(
                    async (ctx: any) =>
                        await ctx.db.insert("persistentStreams", { createdAt: 1, expiresAt: Date.now() + HOUR, status: "streaming", threadId, userId: USER }),
                );
            },
        ],
        [
            "the thread went on after the run",
            async () => {
                await harness.run(
                    async (ctx: any) =>
                        await ctx.db.insert("messages", {
                            message: { content: "And?", role: "user" },
                            order: 9,
                            status: "success",
                            stepOrder: 0,
                            text: "And?",
                            threadId,
                            tool: false,
                            userId: USER,
                        }),
                );
            },
        ],
        [
            "the model is no longer allowed",
            async () => {
                rules.value = { blockedModels: [MODEL] };
            },
        ],
    ])("when %s", async (_name, change) => {
        await change();
        await afterRun();

        expect(doGenerate).not.toHaveBeenCalled();
        expect(await summaries()).toStrictEqual([]);
    });

    it("when the model's provider does not keep the whole request", async () => {
        await afterRun({ model: "openai/gpt-5" });

        expect(doGenerate).not.toHaveBeenCalled();
    });
});
