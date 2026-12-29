/**
 * `runStreamingAgent` (`execute.ts`) when the provider rate-limits the model call: the run pauses on its
 * stream and resumes by itself at the provider's retry time, instead of failing.
 *
 * Real: the harness schema, the agent client saving real rows, the stream gate and claims
 * (`claimStreamRun`, `claimRunResume`), the pause and "Retry now" mutations, the stop.
 * Faked at the edges: the language model (the error it throws is the one `GatewayLanguageModel` throws, with its
 * `rateLimit` field), the jobs queue (what `enqueueJob` is asked is the assertion), and the reads of tables or keys
 * the harness cannot hold — the same edges as `execute.run.test.ts`.
 */
import { lunoraTest } from "@lunora/testing";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import { RetryError, tool } from "ai";
import { v } from "lunorash/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import { registeredApi, registerModule } from "../../test/registered-api";
import { internalQuery } from "../_generated/server";
import schema from "../schema";
import { runGroupTurn } from "./group/run";
import { scriptedModel, textStep, toolCallStep } from "./group/test-models";
import { RATE_LIMIT_RESUME_SLACK_MS } from "./lib/rate-limit-pause";

const { enqueued, modelState, registry } = vi.hoisted(() => {
    return {
        enqueued: [] as { args: Record<string, unknown>; delayMs: number | undefined }[],
        modelState: {
            builtAgents: 0,
            groupConfig: null as unknown,
            model: undefined as unknown,
            /** The tool context the run built its tools with, which it sets its turn on (`setRunTurn`). */
            toolCtx: undefined as { runTurn?: { systemContext?: ReadonlyArray<string> } } | undefined,
            /** The person's usage-limit settings, as the prefs read answers them (absent = the defaults). */
            usagePrefs: {} as { resumeAfterUsageLimit?: boolean; snoozeUntilUsageLimitReset?: boolean },
            /** The person's settings cannot be read: the shard read fails. */
            usagePrefsFail: false,
            withTools: false,
        },
        registry: new Map<string, unknown>(),
    };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

// The signed-in caller of the procedures under test, taken from the harness identity.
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

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: async () => undefined };
});

// The person's own shard answers their preferences. The harness is one database, so the read is faked; resumable runs stay off here.
vi.mock("../lib/cross-shard", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/cross-shard")>()),
        callOnShard: vi.fn(async () => {
            if (modelState.usagePrefsFail) {
                throw new Error("shard unreachable");
            }

            return { memoryEnabled: false, resumeInterruptedRuns: false, threadSummariesEnabled: false, ...modelState.usagePrefs };
        }),
    };
});

vi.mock("../lib/job-queue", () => {
    return {
        enqueueJob: vi.fn(async (_ref: unknown, args: Record<string, unknown>, options: { delayMs?: number } = {}) => {
            enqueued.push({ args, delayMs: options.delayMs });
        }),
        enqueueJobAfterCommit: vi.fn(async (_ctx: unknown, _ref: unknown, args: Record<string, unknown>) => {
            enqueued.push({ args, delayMs: 0 });
        }),
    };
});

vi.mock("../lib/services", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/services")>()),
        gatewayFetch: () => async () => {
            throw new Error("execute.rate-limit.test: the gateway binding must not be reached");
        },
    };
});

vi.mock("../usage/schedule", async (importOriginal) => {
    const original = await importOriginal<typeof import("../usage/schedule")>();

    return { ...original, scheduleReplyUsage: vi.fn(original.scheduleReplyUsage) };
});

vi.mock("../usage/run-analytics", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../usage/run-analytics")>()), reportRunEnd: vi.fn() };
});

vi.mock("./lib/agent-run", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("./lib/agent-run")>()),
        loadRunContext: vi.fn(async () => {
            return {
                botId: undefined,
                contextParts: [],
                contextPartsWithoutInstructions: [],
                knowledgeSources: [],
                memoryEnabled: false,
                prefs: { language: undefined, location: undefined, personalization: undefined, timezone: "Europe/Berlin" },
                projectInstructions: [],
                researchDepth: "balanced",
                retrievedMemories: [],
                systemContext: ["instructions"],
                threadSettings: null,
                userProviderKeys: undefined,
            };
        }),
        resolveRunModel: vi.fn(async () => {
            return { allowTools: modelState.withTools, customProvider: undefined };
        }),
    };
});

vi.mock("./lib/agent-tools", () => {
    return {
        buildAgentTools: vi.fn(async (ctx: { runTurn?: { systemContext?: ReadonlyArray<string> } }) => {
            modelState.toolCtx = ctx;

            return {
                mcpClients: [],
                mcpLabels: {},
                mcpServerNames: [],
                permissionKeys: {},
                tools: { echo: tool({ description: "Echo", execute: async () => "echoed", inputSchema: z.object({}) }) },
            };
        }),
    };
});

vi.mock("./group/run", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("./group/run")>()), runGroupTurn: vi.fn(async () => undefined) };
});

vi.mock("./lib/get-agent", () => {
    return {
        default: async (model: string, options: { maxSteps?: number; tools?: Record<string, never> }) => {
            modelState.builtAgents += 1;

            const { Agent } = await import("../agent/client");
            const { api } = await import("../_generated/api");

            return new Agent(api as never, {
                instructions: "Be brief.",
                languageModel: modelState.model as never,
                maxSteps: options.maxSteps ?? 5,
                name: model,
                tools: options.tools as never,
            });
        },
    };
});

const { scheduleReplyUsage } = await import("../usage/schedule");
const { reportRunEnd } = await import("../usage/run-analytics");
const { loadRunContext } = await import("./lib/agent-run");
const { runStreamingAgent } = await import("./execute");
const { pauseRunForRateLimit, retryPausedRunsNow, stopActiveForThread } = await import("./streaming/persistent/library");
const { cancelPauseRun, pauseRun } = await import("./run-pause");

type Harness = ReturnType<typeof lunoraTest>;

const OWNER = "owner-1";
const RETRY_IN_MS = 42_000;

let harness: Harness;
let ids: { messageId: string; streamId: string; threadId: string };

/** The error `GatewayLanguageModel` throws for a gateway-reported rate limit. */
const rateLimited = (retryInMs: number | undefined = RETRY_IN_MS) =>
    Object.assign(new Error("Gateway model proxy failed (502): rate limited"), {
        rateLimit: { provider: "anthropic", ...(retryInMs !== undefined && { retryAt: Date.now() + retryInMs }), status: 429 },
        statusCode: 502,
    });

/** A model whose calls play `plan` in order: an `Error` is thrown, a script step is streamed. The last entry repeats. */
const planned = (plan: (Error | ReturnType<typeof textStep>)[]) => {
    let call = 0;
    const scripts = plan.map((entry) => (entry instanceof Error ? undefined : scriptedModel([entry])));

    return new MockLanguageModelV3({
        doStream: async (options) => {
            const index = Math.min(call, plan.length - 1);
            const entry = plan[index];

            call += 1;

            if (entry instanceof Error) {
                throw entry;
            }

            return await scripts[index]!.doStream(options);
        },
    });
};

beforeAll(async () => {
    registerModule(registry, "organization_security_session_proof", await import("../organization-security/session-proof"));
    registerModule(registry, "agent_branches", await import("../agent/branches"));
    registerModule(registry, "agent_context_reset_read", await import("../agent/context-reset-read"));
    registerModule(registry, "agent_messages", await import("../agent/messages"));
    registerModule(registry, "agent_others_words_mark", await import("../agent/others-words-mark"));
    registerModule(registry, "agent_streams", await import("../agent/streams"));
    registerModule(registry, "agent_threads", await import("../agent/threads"));
    registerModule(registry, "chat_goals_internal", await import("./goals/internal"));
    registerModule(registry, "chat_streaming", await import("./streaming"));
    registerModule(registry, "chat_streaming_persistent_library", await import("./streaming/persistent/library"));
    registerModule(registry, "chat_streaming_persistent_interrupted", await import("./streaming/persistent/interrupted"));
    registerModule(registry, "chat_streaming_persistent_interrupted_watch", await import("./streaming/persistent/interrupted-watch"));

    // The person's sensitive terms are encrypted, and these tests save none: a run gets no mask.
    registry.set(
        "chat_sensitive_terms_store:getSensitiveTermsQuery",
        internalQuery
            .input({ userId: v.string() })
            .output(v.array(v.string()))
            .query(async () => []),
    );
    registry.set(
        "chat_group_functions:getGroupRunConfig",
        internalQuery
            .input({ organizationId: v.optional(v.string()), threadId: v.string(), userId: v.string() })
            .query(async () => modelState.groupConfig as never),
    );
    registry.set(
        "auth_functions:getAgentModulePreferencesQuery",
        internalQuery.input({ userId: v.string() }).query(async () => {
            return { autoDetectComplexity: false, autoMediaEnrichment: false, enableDatasource: false, enableKnowledge: false, enablePlanner: false };
        }),
    );
    registry.set(
        "skills_executor:resolveSkillsForRun",
        internalQuery
            .input({
                organizationId: v.optional(v.string()),
                rawArgs: v.optional(v.string()),
                skillSlug: v.optional(v.string()),
                threadId: v.optional(v.string()),
                userId: v.string(),
            })
            .query(async () => ({ enabledSkills: [], invocation: null }) as never),
    );
    registry.set(
        "chat_functions:generateFollowupSuggestionsForThread",
        internalQuery.input({ threadId: v.string(), userId: v.string() }).query(async () => null),
    );
}, 60_000);

beforeEach(async () => {
    vi.mocked(scheduleReplyUsage).mockClear();
    vi.mocked(reportRunEnd).mockClear();
    enqueued.length = 0;
    modelState.builtAgents = 0;
    modelState.withTools = false;
    modelState.groupConfig = null;
    modelState.usagePrefs = {};
    modelState.usagePrefsFail = false;
    vi.mocked(runGroupTurn).mockClear();
    modelState.model = scriptedModel([textStep("Hello there.")]);

    harness = lunoraTest(schema as never);

    ids = await harness.run(async (ctx: any) => {
        const threadId = await ctx.db.insert("threads", { status: "running", title: "Chat", userId: OWNER });
        const messageId = await ctx.db.insert("messages", {
            message: { content: "Say hello", role: "user" },
            order: 0,
            status: "success",
            stepOrder: 0,
            text: "Say hello",
            threadId,
            tool: false,
            userId: OWNER,
        });
        const streamId = await ctx.db.insert("persistentStreams", {
            expiresAt: Date.now() + 60_000,
            messageId,
            status: "pending",
            streamingConfig: { contentType: "text", model: "test-model" },
            threadId,
            userId: OWNER,
        });

        return { messageId: String(messageId), streamId: String(streamId), threadId: String(threadId) };
    });
});

afterEach(() => {
    harness.close();
});

const run = async (extra: { impersonated?: boolean; resume?: string; skill?: { rawArgs: string; slug: string }; systemContext?: string[] } = {}) =>
    await harness.action(
        async (ctx: any) =>
            await ctx.runAction(runStreamingAgent, {
                messageId: ids.messageId,
                streamId: ids.streamId,
                streamingConfig: { contentType: "text", model: "test-model" },
                threadId: ids.threadId,
                userId: OWNER,
                ...extra,
            }),
    );

interface RunState {
    chunkText: string;
    pause: { from: string; id: string; provider?: string; reason: string; retryAt: number; status: number } | undefined;
    /** Whether the person resumes the paused run (no resume is queued for it). */
    pauseAwaitsPerson: true | undefined;
    pausedSteps: string[] | undefined;
    rows: { id: string; order: number; parent: string | undefined; role: string; status: string; stepOrder: number }[];
    steers: { id: string; status: string; text?: string }[] | undefined;
    streamStatus: string | undefined;
    threadStatus: string | undefined;
}

const readState = async (): Promise<RunState> =>
    await harness.run(async (ctx: any) => {
        const thread = await ctx.db.get("threads", ids.threadId as never);
        const stream = await ctx.db.get("persistentStreams", ids.streamId as never);
        const chunks = await ctx.db
            .query("persistentChunks")
            .withIndex("by_streamId_seq", (q: any) => q.eq("streamId", ids.streamId))
            .collect();
        const rows = await ctx.db
            .query("messages")
            .withIndex("by_threadId_order_stepOrder", (q: any) => q.eq("threadId", ids.threadId))
            .collect();

        return {
            chunkText: chunks.map((chunk: { text: string }) => chunk.text).join(""),
            pause: stream?.pause,
            pauseAwaitsPerson: stream?.pauseAwaitsPerson,
            pausedSteps: stream?.pausedSteps,
            rows: rows.map((row: any) => {
                return {
                    id: String(row._id),
                    order: row.order,
                    parent: row.parentMessageId,
                    role: row.message?.role,
                    status: row.status,
                    stepOrder: row.stepOrder,
                };
            }),
            steers: stream?.steers,
            streamStatus: stream?.status,
            threadStatus: thread?.status,
        };
    });

describe("a provider rate limit on the first model call", () => {
    it("pauses the run instead of failing it, and queues its resume for the retry time", async () => {
        const before = Date.now();

        modelState.model = planned([rateLimited()]);

        await run();

        const state = await readState();

        // Still live: a stop, the live query and the expiry sweep see a run in progress.
        expect(["pending", "streaming"]).toContain(state.streamStatus);
        expect(state.threadStatus).toBe("running");
        expect(state.chunkText).not.toContain("Error:");
        expect(state.pause).toMatchObject({ provider: "anthropic", reason: "rate_limit", status: 429 });
        expect(state.pause!.retryAt).toBeGreaterThanOrEqual(before + RETRY_IN_MS);
        expect(state.pause!.retryAt).toBeLessThanOrEqual(Date.now() + RETRY_IN_MS);
        // The rejected step's empty placeholder is gone: nothing but the prompt is left in the thread.
        expect(state.rows.map((row) => row.role)).toStrictEqual(["user"]);
        expect(scheduleReplyUsage).not.toHaveBeenCalled();

        // Exactly one resume is queued: the same job, naming the pause, delayed to the retry time. Nothing waited here.
        expect(enqueued).toHaveLength(1);
        expect(enqueued[0]!.args).toMatchObject({ messageId: ids.messageId, resume: state.pause!.id, streamId: ids.streamId, userId: OWNER });
        // Queued a moment after the provider's time, so it does not land just before the limit lifts.
        expect(enqueued[0]!.delayMs).toBeGreaterThan(RETRY_IN_MS + RATE_LIMIT_RESUME_SLACK_MS - 5000);
        expect(enqueued[0]!.delayMs).toBeLessThanOrEqual(RETRY_IN_MS + RATE_LIMIT_RESUME_SLACK_MS);
        // The first test of the file pays for the lazy imports of the whole run; under the full suite's load (500 files in
        // one process pool) that outgrew the default 5 s once, though it takes ~0.5 s alone.
    }, 30_000);

    it("keeps the pause visible to the live query that drives the countdown", async () => {
        modelState.model = planned([rateLimited()]);

        await run();

        const { getActiveStreamForThread } = await import("./streaming");
        const active = (await harness
            .withIdentity({ userId: OWNER } as never)
            .query(getActiveStreamForThread as never, { threadId: ids.threadId } as never)) as {
            pause: object;
        };

        expect(active).toMatchObject({ pause: { provider: "anthropic", reason: "rate_limit", status: 429 }, streamId: ids.streamId });
        expect(active.pause).not.toHaveProperty("run");
    });

    it("waits the default when the provider gave no retry time", async () => {
        modelState.model = planned([rateLimited(undefined)]);

        await run();

        const { pause } = await readState();

        expect(pause).toBeDefined();
        expect(enqueued[0]!.delayMs).toBeGreaterThan(25_000);
    });

    it("continues the same run when the resume arrives: one reply, no failed rows, one charge", async () => {
        modelState.model = planned([rateLimited(), textStep("Hello there.")]);

        await run();

        const paused = await readState();

        await run({ resume: paused.pause!.id });

        const state = await readState();

        // The same rows an uninterrupted run leaves: the prompt and one successful reply.
        expect(state.rows.map((row) => [row.role, row.status])).toStrictEqual([
            ["user", "success"],
            ["assistant", "success"],
        ]);
        expect(state.chunkText).toContain("Hello there.");
        expect(state.chunkText).not.toContain("Error:");
        expect(state.streamStatus).toBe("done");
        expect(state.threadStatus).toBe("active");
        expect(state.pause).toBeUndefined();
        expect(scheduleReplyUsage).toHaveBeenCalledOnce();
    });

    it("finishes the paused reply as the one agent it was, even if the chat became a group chat meanwhile", async () => {
        modelState.model = planned([rateLimited(), textStep("Hello there.")]);

        await run();

        const paused = await readState();

        modelState.groupConfig = { participants: [] };

        await run({ resume: paused.pause!.id });

        const state = await readState();

        expect(runGroupTurn).not.toHaveBeenCalled();
        expect(state.rows.map((row) => [row.role, row.status])).toStrictEqual([
            ["user", "success"],
            ["assistant", "success"],
        ]);
        expect(scheduleReplyUsage).toHaveBeenCalledOnce();
    });

    it("resumes once when its job is delivered twice", async () => {
        modelState.model = planned([rateLimited(), textStep("Hello there.")]);

        await run();

        const { pause } = await readState();

        await run({ resume: pause!.id });
        await run({ resume: pause!.id });

        const state = await readState();

        // One agent for the first run, one for the resume; the second delivery claimed nothing and built nothing.
        expect(modelState.builtAgents).toBe(2);
        expect(state.rows.filter((row) => row.role === "assistant")).toHaveLength(1);
        expect(scheduleReplyUsage).toHaveBeenCalledOnce();
    });

    it("keeps a goal round's skill, and who sent the turn, on the resume it queues", async () => {
        modelState.model = planned([rateLimited()]);

        await run({ impersonated: true, skill: { rawArgs: "the thread", slug: "summarise" } });

        expect(enqueued).toHaveLength(1);
        // The resume re-enters with these arguments: without `impersonated` it would read as not known.
        expect(enqueued[0]!.args).toMatchObject({ impersonated: true, skill: { rawArgs: "the thread", slug: "summarise" } });
    });

    it("resumes with every system-prompt kind the first run had, though its source is gone by then", async () => {
        modelState.model = planned([rateLimited(), textStep("Hello there.")]);
        modelState.withTools = true;
        // The first run had memories in its system prompt; the owner turns them off before the resume.
        vi.mocked(loadRunContext).mockImplementationOnce(async (...args) => {
            const context = await vi.mocked(loadRunContext).getMockImplementation()!(...args);

            return { ...context, systemContext: ["instructions", "memories"] };
        });

        await run({ impersonated: false });

        expect(enqueued[0]!.args).toMatchObject({ systemContext: ["instructions", "memories"] });

        const { pause } = await readState();

        await run({ impersonated: false, resume: pause!.id, systemContext: enqueued[0]!.args.systemContext as string[] });

        expect(modelState.toolCtx?.runTurn?.systemContext).toStrictEqual(["instructions", "memories"]);
    });

    it("ignores a redelivery of the original job while the run is paused", async () => {
        modelState.model = planned([rateLimited(), textStep("Hello there.")]);

        await run();
        await run();

        expect(modelState.builtAgents).toBe(1);
        const { streamStatus } = await readState();

        expect(["pending", "streaming"]).toContain(streamStatus);
    });

    it("ignores a resume that names an earlier pause", async () => {
        modelState.model = planned([rateLimited(), textStep("Hello there.")]);

        await run();
        await run({ resume: "not-this-pause" });

        expect(modelState.builtAgents).toBe(1);
        const { pause } = await readState();

        expect(pause).toBeDefined();
    });
});

describe("the caps", () => {
    it("fails the run, as before, when the provider asks for more than ten minutes", async () => {
        modelState.model = planned([rateLimited(10 * 60 * 1000 + 60_000)]);

        await run();

        const state = await readState();

        expect(state.chunkText).toContain("Error:");
        expect(state.streamStatus).toBe("done");
        expect(state.threadStatus).toBe("error");
        expect(state.pause).toBeUndefined();
        expect(enqueued).toHaveLength(0);
    });

    it("pauses for exactly ten minutes", async () => {
        modelState.model = planned([rateLimited(10 * 60 * 1000 - 1000)]);

        await run();

        const { pause } = await readState();

        expect(pause).toBeDefined();
    });

    it("fails a step that is rate-limited again after its resume (one pause per step)", async () => {
        modelState.model = planned([rateLimited()]);

        await run();

        const { pause } = await readState();

        await run({ resume: pause!.id });

        const state = await readState();

        expect(state.chunkText).toContain("Error:");
        expect(state.streamStatus).toBe("done");
        expect(state.threadStatus).toBe("error");
        expect(enqueued).toHaveLength(1);
    });

    it("fails the run on a fourth pause", async () => {
        await harness.run(async (ctx: any) => await ctx.db.patch("persistentStreams", ids.streamId as never, { pausedSteps: ["step-a", "step-b", "step-c"] }));
        modelState.model = planned([rateLimited()]);

        await run();

        const state = await readState();

        expect(state.chunkText).toContain("Error:");
        expect(state.streamStatus).toBe("done");
        expect(state.threadStatus).toBe("error");
        expect(enqueued).toHaveLength(0);
    });

    it("allows the third pause", async () => {
        await harness.run(async (ctx: any) => await ctx.db.patch("persistentStreams", ids.streamId as never, { pausedSteps: ["step-a", "step-b"] }));
        modelState.model = planned([rateLimited()]);

        await run();

        const { pause } = await readState();

        expect(pause).toBeDefined();
    });

    it("never pauses on an error without the gateway's rateLimit field, whatever its text says", async () => {
        modelState.model = planned([Object.assign(new Error("Rate limit exceeded (429)"), { statusCode: 429 })]);

        await run();

        const state = await readState();

        expect(state.chunkText).toContain("Error:");
        expect(state.pause).toBeUndefined();
        expect(enqueued).toHaveLength(0);
    });
});

describe("Retry now", () => {
    it("queues the resume for now, and the delayed job that follows finds the pause claimed", async () => {
        modelState.model = planned([rateLimited(), textStep("Hello there.")]);

        await run();

        const { pause } = await readState();
        const resumed = await harness.run(async (ctx: any) => await ctx.runMutation(retryPausedRunsNow, { threadId: ids.threadId }));

        expect(resumed).toBe(true);
        expect(enqueued).toHaveLength(2);
        expect(enqueued[1]!.args).toMatchObject({ resume: pause!.id });
        expect(enqueued[1]!.delayMs).toBe(0);

        // The early job runs first; the delayed one, delivered at the retry time, claims nothing.
        await run({ resume: pause!.id });
        await run({ resume: pause!.id });

        const state = await readState();

        expect(modelState.builtAgents).toBe(2);
        expect(state.rows.filter((row) => row.role === "assistant")).toHaveLength(1);
        expect(state.streamStatus).toBe("done");
    });

    it("queues once however often it is asked", async () => {
        modelState.model = planned([rateLimited(), textStep("Hello there.")]);

        await run();
        await harness.run(async (ctx: any) => await ctx.runMutation(retryPausedRunsNow, { threadId: ids.threadId }));

        const again = await harness.run(async (ctx: any) => await ctx.runMutation(retryPausedRunsNow, { threadId: ids.threadId }));

        expect(again).toBe(false);
        expect(enqueued).toHaveLength(2);
    });

    it("is the procedure's job to check the caller: the owner resumes it, a stranger is refused and queues nothing", async () => {
        modelState.model = planned([rateLimited(), textStep("Hello there.")]);

        await run();

        const { retryRateLimitedRun } = await import("./rate-limit-retry");
        const as = (userId: string) => harness.withIdentity({ userId } as never);

        await expect(as("stranger-1").mutation(retryRateLimitedRun as never, { threadId: ids.threadId } as never)).rejects.toMatchObject({
            code: "UNAUTHORIZED",
            message: "Write access denied to this thread",
        });
        expect(enqueued).toHaveLength(1);

        expect(await as(OWNER).mutation(retryRateLimitedRun as never, { threadId: ids.threadId } as never)).toStrictEqual({ resumed: true });
        expect(enqueued).toHaveLength(2);
        expect(enqueued[1]!.delayMs).toBe(0);
    });

    it("does nothing for a thread that is not paused", async () => {
        const resumed = await harness.run(async (ctx: any) => await ctx.runMutation(retryPausedRunsNow, { threadId: ids.threadId }));

        expect(resumed).toBe(false);
        expect(enqueued).toHaveLength(0);
    });
});

describe("Stop during a pause", () => {
    it("ends the run cleanly: the stream is done, the thread is freed, and the resume does nothing", async () => {
        modelState.model = planned([rateLimited(), textStep("Hello there.")]);

        await run();

        const { pause } = await readState();
        const stopped = await harness.run(async (ctx: any) => await ctx.runMutation(stopActiveForThread, { threadId: ids.threadId }));

        expect(stopped).toBe(true);

        await run({ resume: pause!.id });

        const state = await readState();

        expect(modelState.builtAgents).toBe(1);
        expect(state.streamStatus).toBe("done");
        // The stop frees the thread (`abort`, then `active` a second later); a pause leaves nothing pending to fail.
        expect(state.threadStatus).toBe("abort");
        expect(state.rows.map((row) => row.role)).toStrictEqual(["user"]);
        expect(state.chunkText).not.toContain("Error:");
    });

    it("wins against a rate limit that arrives after it: the run does not pause a stopped stream", async () => {
        modelState.model = planned([rateLimited()]);
        await harness.run(async (ctx: any) => await ctx.runMutation(stopActiveForThread, { threadId: ids.threadId }));

        const outcome = await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(pauseRunForRateLimit, {
                    from: ids.messageId,
                    replyRowIds: [],
                    run: {
                        messageId: ids.messageId,
                        streamId: ids.streamId,
                        streamingConfig: { contentType: "text", model: "m" },
                        threadId: ids.threadId,
                        userId: OWNER,
                    },
                    status: 429,
                    stepsUsed: 0,
                    streamId: ids.streamId,
                }),
        );

        expect(outcome).toMatchObject({ paused: false, reason: "not_live" });
        expect(enqueued).toHaveLength(0);
    });
});

describe("a rate limit after earlier steps", () => {
    it("resumes under the last saved row: the reply stays one chain, with no failed row beside it", async () => {
        modelState.withTools = true;
        modelState.model = planned([toolCallStep("echo", "call-1"), rateLimited(), textStep("All done.")]);

        await run();

        const paused = await readState();

        // The tool step finished and was saved; the rejected second step left no row behind.
        expect(paused.pause).toBeDefined();
        expect(paused.rows.map((row) => [row.role, row.status])).toStrictEqual([
            ["user", "success"],
            ["assistant", "success"],
            ["tool", "success"],
        ]);
        expect(paused.pause!.from).toBe(paused.rows.at(-1)!.id);
        // Nothing is recorded yet: the reply is one reply, recorded when it ends.
        expect(scheduleReplyUsage).not.toHaveBeenCalled();

        await run({ resume: paused.pause!.id });

        const state = await readState();

        expect(state.rows.map((row) => [row.role, row.status])).toStrictEqual([
            ["user", "success"],
            ["assistant", "success"],
            ["tool", "success"],
            ["assistant", "success"],
        ]);
        // One order, one chain: the resumed step is a child of the tool result, not a sibling reply.
        expect(new Set(state.rows.map((row) => row.order)).size).toBe(1);
        expect(state.rows.at(-1)!.parent).toBe(state.rows[2]!.id);
        expect(state.chunkText).toContain("All done.");
        expect(state.streamStatus).toBe("done");
        // One reply, keyed on its first reply row, covering the steps from before the pause and the one after.
        expect(scheduleReplyUsage).toHaveBeenCalledOnce();
        expect(vi.mocked(scheduleReplyUsage).mock.calls[0]![1]).toMatchObject({ replyKey: state.rows[1]!.id, tokens: 16 });
    });
});

/** An empty assistant reply row under `parent`, as a rejected step leaves one. */
const seedEmptyReply = async (status: "failed" | "pending", parent: string, stepOrder: number) =>
    await harness.run(async (ctx: any) => {
        const id = await ctx.db.insert("messages", {
            message: { content: [], role: "assistant" },
            order: 0,
            parentMessageId: parent,
            status,
            stepOrder,
            threadId: ids.threadId,
            tool: false,
            userId: OWNER,
        });

        return String(id);
    });

describe("the placeholder a pause removes", () => {
    it("is this run's own: a sibling reply's failed row and another run's pending row stay", async () => {
        const failedSibling = await seedEmptyReply("failed", ids.messageId, 7);
        const pendingSibling = await seedEmptyReply("pending", ids.messageId, 8);

        modelState.model = planned([rateLimited()]);

        await run();

        const state = await readState();

        expect(state.pause).toBeDefined();
        expect(new Set(state.rows.map((row) => row.id))).toStrictEqual(new Set([failedSibling, ids.messageId, pendingSibling]));
    });
});

describe("one reply, however many pauses", () => {
    const stepsCalled = () => (modelState.model as MockLanguageModelV3).doStreamCalls.length;

    it("gives the resume only the steps the run has left", async () => {
        modelState.withTools = true;
        // Two tool steps, a rejection, then tool steps for as long as the model is asked: the cap of five steps is for the run.
        modelState.model = planned([toolCallStep("echo", "call-1"), toolCallStep("echo", "call-2"), rateLimited(), toolCallStep("echo", "call-3")]);

        await run();

        const paused = await readState();

        await run({ resume: paused.pause!.id });

        // 2 steps + the rejected call, then the 3 steps that were left: 6 calls, not 2 + 1 + 5.
        expect(stepsCalled()).toBe(6);
    });

    it("pauses a second time on a later step, and records the reply once when it ends", async () => {
        modelState.withTools = true;
        modelState.model = planned([toolCallStep("echo", "call-1"), rateLimited(), toolCallStep("echo", "call-2"), rateLimited(), textStep("All done.")]);

        await run();

        const first = await readState();

        await run({ resume: first.pause!.id });

        const second = await readState();

        // A different step (it continues from the row the first resume saved), so it may pause too.
        expect(second.pause).toBeDefined();
        expect(second.pause!.id).not.toBe(first.pause!.id);
        expect(second.pause!.from).not.toBe(first.pause!.from);
        expect(second.pausedSteps).toHaveLength(2);
        expect(enqueued).toHaveLength(2);
        expect(scheduleReplyUsage).not.toHaveBeenCalled();

        await run({ resume: second.pause!.id });

        const state = await readState();

        expect(state.rows.map((row) => row.role)).toStrictEqual(["user", "assistant", "tool", "assistant", "tool", "assistant"]);
        expect(new Set(state.rows.map((row) => row.order)).size).toBe(1);
        expect(state.streamStatus).toBe("done");
        expect(scheduleReplyUsage).toHaveBeenCalledOnce();
        expect(vi.mocked(scheduleReplyUsage).mock.calls[0]![1]).toMatchObject({ replyKey: state.rows[1]!.id, tokens: 24 });
        // One run for product analytics too, however often it paused.
        expect(vi.mocked(reportRunEnd).mock.calls.map((call) => call[2])).toMatchObject([{ outcome: "completed", tokens: 24 }]);
    });

    it("still records the whole reply when the resumed run fails after saving a step", async () => {
        modelState.withTools = true;
        modelState.model = planned([toolCallStep("echo", "call-1"), rateLimited(), toolCallStep("echo", "call-2"), new Error("the provider fell over")]);

        await run();

        const paused = await readState();

        await run({ resume: paused.pause!.id });

        const state = await readState();
        const { calls } = vi.mocked(scheduleReplyUsage).mock;

        // The resume saved the second tool step, then failed on the next call (its row is the failed one at the end).
        expect(state.rows.map((row) => [row.role, row.status])).toStrictEqual([
            ["user", "success"],
            ["assistant", "success"],
            ["tool", "success"],
            ["assistant", "success"],
            ["tool", "success"],
            ["assistant", "failed"],
        ]);
        expect(calls).toHaveLength(1);
        // One reply keyed on the row it began with, counting the step saved before the pause and the one saved after it.
        expect(calls[0]![1]).toMatchObject({ replyKey: paused.rows[1]!.id, tokens: 16 });
        expect(vi.mocked(reportRunEnd).mock.calls.map((call) => call[2])).toMatchObject([{ outcome: "failed", tokens: 16 }]);
    });

    it("records the finished steps once when the run is stopped after its resume", async () => {
        modelState.withTools = true;
        modelState.model = planned([toolCallStep("echo", "call-1"), rateLimited(), rateLimited()]);

        await run();

        const paused = await readState();

        // The resumed step is rejected again, which fails the run (one pause per step) through the stop path.
        await run({ resume: paused.pause!.id });

        expect(scheduleReplyUsage).toHaveBeenCalledOnce();
        expect(vi.mocked(scheduleReplyUsage).mock.calls[0]![1]).toMatchObject({ replyKey: paused.rows[1]!.id });
    });
});

describe("Retry now and the step's one pause", () => {
    it("lets a step that Retry now cut short pause once more when the limit has not lifted", async () => {
        modelState.model = planned([rateLimited(), rateLimited(), textStep("Hello there.")]);

        await run();

        const first = await readState();

        await harness.run(async (ctx: any) => await ctx.runMutation(retryPausedRunsNow, { threadId: ids.threadId }));
        await run({ resume: first.pause!.id });

        const second = await readState();

        expect(second.streamStatus).not.toBe("done");
        expect(second.pause).toBeDefined();
        expect(second.pause!.id).not.toBe(first.pause!.id);

        // Only once: the second resume was not cut short, so a third rejection fails the run.
        await run({ resume: second.pause!.id });

        const third = await readState();

        expect(third.rows.map((row) => row.role)).toStrictEqual(["user", "assistant"]);
        expect(third.streamStatus).toBe("done");
        expect(third.chunkText).toContain("Hello there.");
    });

    it("does not give the allowance to a resume that waited out the whole pause", async () => {
        modelState.model = planned([rateLimited()]);

        await run();

        const { pause } = await readState();

        await run({ resume: pause!.id });

        const state = await readState();

        expect(state.streamStatus).toBe("done");
        expect(state.threadStatus).toBe("error");
    });
});

describe("a pause whose resume never came", () => {
    const overdueBy = async (ms: number) =>
        await harness.run(async (ctx: any) => {
            const stream = await ctx.db.get("persistentStreams", ids.streamId as never);

            await ctx.db.patch("persistentStreams", ids.streamId as never, { pause: { ...stream.pause, retryAt: Date.now() - ms } });
        });

    it("can be resumed with Retry now once it is more than 30 seconds overdue, and that is not an early resume", async () => {
        modelState.model = planned([rateLimited(), rateLimited()]);

        await run();
        await overdueBy(60_000);

        const resumed = await harness.run(async (ctx: any) => await ctx.runMutation(retryPausedRunsNow, { threadId: ids.threadId }));
        const { pause } = await readState();

        expect(resumed).toBe(true);
        expect(enqueued).toHaveLength(2);
        expect(enqueued[1]!.delayMs).toBe(0);

        await run({ resume: pause!.id });

        // The wait had run out, so this was not cut short: a rejection now fails the run.
        const { streamStatus } = await readState();

        expect(streamStatus).toBe("done");
    });

    it("is left alone while the resume that was queued may still be on its way", async () => {
        modelState.model = planned([rateLimited()]);

        await run();
        await overdueBy(5000);

        const resumed = await harness.run(async (ctx: any) => await ctx.runMutation(retryPausedRunsNow, { threadId: ids.threadId }));

        expect(resumed).toBe(false);
        expect(enqueued).toHaveLength(1);
    });
});

describe("a pause that never resumes", () => {
    it("Stop records the steps that finished, once", async () => {
        modelState.withTools = true;
        modelState.model = planned([toolCallStep("echo", "call-1"), rateLimited(), textStep("All done.")]);

        await run();

        const paused = await readState();

        await harness.run(async (ctx: any) => await ctx.runMutation(stopActiveForThread, { threadId: ids.threadId }));
        await run({ resume: paused.pause!.id });

        expect(scheduleReplyUsage).toHaveBeenCalledOnce();
        expect(vi.mocked(scheduleReplyUsage).mock.calls[0]![1]).toMatchObject({ replyKey: paused.rows[1]!.id, tokens: 8 });
        expect(vi.mocked(reportRunEnd).mock.calls.map((call) => call[2])).toMatchObject([{ feature: "chat", outcome: "stopped", tokens: 8 }]);
    });

    it("a regenerate that moved the conversation on ends the paused run and frees the thread", async () => {
        modelState.withTools = true;
        modelState.model = planned([toolCallStep("echo", "call-1"), rateLimited(), textStep("All done.")]);

        await run();

        const paused = await readState();

        // A follow-up typed during the pause is still queued on the stream, and nothing will ever take it.
        await harness.run(async (ctx: any) => {
            await ctx.db.patch("persistentStreams", ids.streamId, { steers: [{ id: "steer-1", status: "queued", text: "also add a joke" }] });
        });
        // A later reply to the same prompt got its own stream, and has finished since.
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("persistentStreams", {
                expiresAt: Date.now() + 60_000,
                messageId: ids.messageId,
                status: "done",
                streamingConfig: { contentType: "text", model: "test-model" },
                threadId: ids.threadId,
                userId: OWNER,
            });
        });
        await run({ resume: paused.pause!.id });

        const state = await readState();

        expect(modelState.builtAgents).toBe(1);
        expect(state.streamStatus).toBe("done");
        expect(state.threadStatus).toBe("active");
        expect(state.rows.map((row) => row.role)).toStrictEqual(["user", "assistant", "tool"]);
        expect(state.chunkText).not.toContain("All done.");
        expect(state.steers).toStrictEqual([{ id: "steer-1", status: "queued" }]);
        expect(scheduleReplyUsage).toHaveBeenCalledOnce();
    });

    it("an edit that streamed during the pause supersedes it: the old reply does not resume beside the edit's", async () => {
        modelState.model = planned([rateLimited(), textStep("Hello there.")]);

        await run();

        const paused = await readState();

        // An edit streams through `streamingMessages`, not a persistent stream, and leaves the paused run's anchor row in place.
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("streamingMessages", {
                order: 1,
                state: { endedAt: Date.now(), kind: "finished" },
                stateKind: "finished",
                stepOrder: 0,
                threadId: ids.threadId,
                userId: OWNER,
            });
        });
        await run({ resume: paused.pause!.id });

        const state = await readState();

        expect(modelState.builtAgents).toBe(1);
        expect(state.streamStatus).toBe("done");
        expect(state.chunkText).not.toContain("Hello there.");
    });

    it("keeps the thread running when the edit that superseded the pause is still streaming", async () => {
        modelState.model = planned([rateLimited(), textStep("Hello there.")]);

        await run();

        const paused = await readState();

        await harness.run(async (ctx: any) => {
            await ctx.db.insert("streamingMessages", {
                order: 1,
                state: { kind: "streaming", lastHeartbeat: Date.now() },
                stateKind: "streaming",
                stepOrder: 0,
                threadId: ids.threadId,
                userId: OWNER,
            });
        });
        await run({ resume: paused.pause!.id });

        const state = await readState();

        expect(modelState.builtAgents).toBe(1);
        expect(state.streamStatus).toBe("done");
        expect(state.threadStatus).toBe("running");
    });

    it("leaves the thread to the newer run that is still live", async () => {
        modelState.model = planned([rateLimited(), textStep("Hello there.")]);

        await run();

        const paused = await readState();

        await harness.run(async (ctx: any) => {
            await ctx.db.insert("persistentStreams", {
                expiresAt: Date.now() + 60_000,
                messageId: ids.messageId,
                status: "streaming",
                streamingConfig: { contentType: "text", model: "test-model" },
                threadId: ids.threadId,
                userId: OWNER,
            });
        });
        await run({ resume: paused.pause!.id });

        const state = await readState();

        expect(modelState.builtAgents).toBe(1);
        expect(state.streamStatus).toBe("done");
        expect(state.threadStatus).toBe("running");
    });

    const seedStreams = async (count: number, status: string) =>
        await harness.run(async (ctx: any) => {
            for (let index = 0; index < count; index += 1) {
                await ctx.db.insert("persistentStreams", {
                    expiresAt: Date.now() + 60_000,
                    messageId: ids.messageId,
                    status,
                    streamingConfig: { contentType: "text", model: "test-model" },
                    threadId: ids.threadId,
                    userId: OWNER,
                });
            }
        });

    it("still finds the newer stream behind many older ones", async () => {
        modelState.model = planned([rateLimited(), textStep("Hello there.")]);
        // Four turns before this one, already finished.
        await harness.run(async (ctx: any) => {
            await ctx.db.delete("persistentStreams", ids.streamId as never);
        });
        await seedStreams(4, "done");
        // The paused run's stream is created later, as it would be: a stream made in the same millisecond cannot be ordered.
        await new Promise((resolve) => {
            setTimeout(resolve, 5);
        });
        ids.streamId = await harness.run(async (ctx: any) =>
            String(
                await ctx.db.insert("persistentStreams", {
                    expiresAt: Date.now() + 60_000,
                    messageId: ids.messageId,
                    status: "pending",
                    streamingConfig: { contentType: "text", model: "test-model" },
                    threadId: ids.threadId,
                    userId: OWNER,
                }),
            ),
        );

        await run();

        const paused = await readState();

        await new Promise((resolve) => {
            setTimeout(resolve, 5);
        });
        await seedStreams(1, "done");
        await run({ resume: paused.pause!.id });

        expect(modelState.builtAgents).toBe(1);
        const { streamStatus } = await readState();

        expect(streamStatus).toBe("done");
    });

    it("resumes when only older streams exist, however many", async () => {
        modelState.model = planned([rateLimited(), textStep("Hello there.")]);
        await harness.run(async (ctx: any) => {
            await ctx.db.delete("persistentStreams", ids.streamId as never);
        });
        await seedStreams(5, "done");
        // The paused run's stream is created later, as it would be: a stream made in the same millisecond cannot be ordered.
        await new Promise((resolve) => {
            setTimeout(resolve, 5);
        });
        ids.streamId = await harness.run(async (ctx: any) =>
            String(
                await ctx.db.insert("persistentStreams", {
                    expiresAt: Date.now() + 60_000,
                    messageId: ids.messageId,
                    status: "pending",
                    streamingConfig: { contentType: "text", model: "test-model" },
                    threadId: ids.threadId,
                    userId: OWNER,
                }),
            ),
        );

        await run();

        const paused = await readState();

        await run({ resume: paused.pause!.id });

        const state = await readState();

        expect(modelState.builtAgents).toBe(2);
        expect(state.rows.map((row) => row.role)).toStrictEqual(["user", "assistant"]);
    });

    it("the expiry sweep records the finished steps of a pause that was never resumed, once", async () => {
        modelState.withTools = true;
        modelState.model = planned([toolCallStep("echo", "call-1"), rateLimited(), textStep("All done.")]);

        await run();

        const paused = await readState();

        await harness.run(async (ctx: any) => await ctx.db.patch("persistentStreams", ids.streamId as never, { expiresAt: Date.now() - 1000 }));

        const { cleanupExpiredStreams } = await import("./streaming/persistent/crons");

        await harness.run(async (ctx: any) => await ctx.runMutation(cleanupExpiredStreams, {}));
        await harness.run(async (ctx: any) => await ctx.runMutation(cleanupExpiredStreams, {}));
        await run({ resume: paused.pause!.id });

        const { streamStatus } = await readState();

        expect(streamStatus).toBe("timeout");
        expect(vi.mocked(reportRunEnd).mock.calls.map((call) => call[2].outcome)).toEqual(["failed"]);
        expect(scheduleReplyUsage).toHaveBeenCalledOnce();
        expect(vi.mocked(scheduleReplyUsage).mock.calls[0]![1]).toMatchObject({ replyKey: paused.rows[1]!.id, tokens: 8 });
    });

    it("ends the paused run when the row it continues from was deleted", async () => {
        modelState.withTools = true;
        modelState.model = planned([toolCallStep("echo", "call-1"), rateLimited(), textStep("All done.")]);

        await run();

        const paused = await readState();

        await harness.run(async (ctx: any) => await ctx.db.delete("messages", paused.pause!.from as never));
        await run({ resume: paused.pause!.id });

        const state = await readState();

        expect(modelState.builtAgents).toBe(1);
        expect(state.streamStatus).toBe("done");
        expect(state.threadStatus).toBe("active");
    });
});

describe("how the model fails", () => {
    it("pauses when the error comes in the middle of a reply, and resumes it cleanly", async () => {
        let calls = 0;

        modelState.model = new MockLanguageModelV3({
            doStream: async () => {
                calls += 1;

                if (calls > 1) {
                    return { stream: simulateReadableStream({ chunkDelayInMs: null, chunks: textStep("Hello there."), initialDelayInMs: null }) };
                }

                return {
                    stream: new ReadableStream({
                        start(controller) {
                            controller.enqueue({ type: "stream-start", warnings: [] });
                            controller.enqueue({ id: "t", type: "text-start" });
                            controller.enqueue({ delta: "Hel", id: "t", type: "text-delta" });
                            controller.error(rateLimited());
                        },
                    }),
                };
            },
        });

        await run();

        const paused = await readState();

        expect(paused.pause).toBeDefined();
        expect(paused.chunkText).not.toContain("Error:");
        expect(paused.rows.map((row) => row.role)).toStrictEqual(["user"]);

        await run({ resume: paused.pause!.id });

        const state = await readState();

        expect(state.rows.map((row) => [row.role, row.status])).toStrictEqual([
            ["user", "success"],
            ["assistant", "success"],
        ]);
        expect(state.streamStatus).toBe("done");
    });

    it("finds the rate limit through the AI SDK's retry wrapper", async () => {
        const wrapped = new RetryError({ errors: [new Error("overloaded"), rateLimited()], message: "Failed after 3 attempts", reason: "maxRetriesExceeded" });

        modelState.model = planned([wrapped, textStep("Hello there.")]);

        await run();

        const paused = await readState();

        expect(wrapped.lastError).toBeDefined();
        expect(paused.pause).toMatchObject({ provider: "anthropic", status: 429 });
    });
});

describe("the usage-limit settings of a rate-limited run", () => {
    /** The thread's snooze, as the owner's active list reads it. */
    const snoozedUntil = async (): Promise<number | undefined> =>
        await harness.run(async (ctx: any) => {
            const thread = await ctx.db.get("threads", ids.threadId as never);

            return thread?.snoozedUntil;
        });

    it("resumes by itself and leaves the chat alone when both settings are absent", async () => {
        modelState.model = planned([rateLimited()]);

        await run();

        const { pause, pauseAwaitsPerson } = await readState();

        expect(pause).toBeDefined();
        expect(pauseAwaitsPerson).toBeUndefined();
        expect(enqueued).toHaveLength(1);
        expect(await snoozedUntil()).toBeUndefined();
    });

    it("with resuming after a limit off, queues no resume: the run waits, and the chat shows it waiting for the person", async () => {
        modelState.usagePrefs = { resumeAfterUsageLimit: false };
        modelState.model = planned([rateLimited(), textStep("Hello there.")]);

        await run();

        const { pause, pauseAwaitsPerson, streamStatus, threadStatus } = await readState();

        // Still live and paused, with the same reset time the pause always has.
        expect(["pending", "streaming"]).toContain(streamStatus);
        expect(threadStatus).toBe("running");
        expect(pauseAwaitsPerson).toBe(true);
        expect(pause).toMatchObject({ reason: "rate_limit", status: 429 });
        expect(enqueued).toHaveLength(0);

        const { getActiveStreamForThread } = await import("./streaming");
        const active = (await harness
            .withIdentity({ userId: OWNER } as never)
            .query(getActiveStreamForThread as never, { threadId: ids.threadId } as never)) as { pause: object };

        expect(active.pause).toMatchObject({ awaitsPerson: true, reason: "rate_limit" });
    });

    it("with resuming after a limit off, Retry now resumes the run at once after its reset, though no resume was queued", async () => {
        modelState.usagePrefs = { resumeAfterUsageLimit: false };
        modelState.model = planned([rateLimited(), textStep("Hello there.")]);

        await run();

        // The reset has passed by five seconds: an automatic resume would still be given its overdue grace.
        await harness.run(async (ctx: any) => {
            const stream = await ctx.db.get("persistentStreams", ids.streamId as never);

            await ctx.db.patch("persistentStreams", ids.streamId as never, { pause: { ...stream.pause, retryAt: Date.now() - 5000 } });
        });

        const resumed = await harness.run(async (ctx: any) => await ctx.runMutation(retryPausedRunsNow, { threadId: ids.threadId }));
        const { pause } = await readState();

        expect(resumed).toBe(true);
        expect(enqueued).toHaveLength(1);
        expect(enqueued[0]!.delayMs).toBe(0);

        await run({ resume: pause!.id });

        const state = await readState();

        expect(state.streamStatus).toBe("done");
        expect(state.rows.filter((row) => row.role === "assistant")).toHaveLength(1);
    });

    it("with snoozing on and the provider's reset time given, the chat is snoozed until that reset, and still resumes by itself", async () => {
        modelState.usagePrefs = { snoozeUntilUsageLimitReset: true };
        modelState.model = planned([rateLimited()]);

        await run();

        const { pause } = await readState();

        expect(await snoozedUntil()).toBe(pause!.retryAt);
        expect(enqueued).toHaveLength(1);
        expect(enqueued[0]!.delayMs).toBeGreaterThan(RETRY_IN_MS);
    });

    it("with snoozing on and no reset time from the provider, the chat is not snoozed, and the default wait still resumes it", async () => {
        modelState.usagePrefs = { snoozeUntilUsageLimitReset: true };
        // A 429 with no retry time: `rateLimited(undefined)` would take the parameter's default, so the error is built without one.
        modelState.model = planned([
            Object.assign(new Error("Gateway model proxy failed (502): rate limited"), {
                rateLimit: { provider: "anthropic", status: 429 },
                statusCode: 502,
            }),
        ]);

        await run();

        const { pause } = await readState();

        expect(pause).toBeDefined();
        expect(await snoozedUntil()).toBeUndefined();
        // The default wait (30 s) and the resume slack, not the reset the other tests give.
        expect(enqueued[0]!.delayMs).toBeGreaterThan(25_000);
        expect(enqueued[0]!.delayMs).toBeLessThan(35_000);
    });

    it("with both settings on, the chat is snoozed to the reset and the run waits for the person", async () => {
        modelState.usagePrefs = { resumeAfterUsageLimit: false, snoozeUntilUsageLimitReset: true };
        modelState.model = planned([rateLimited()]);

        await run();

        const { pause, pauseAwaitsPerson } = await readState();

        expect(pauseAwaitsPerson).toBe(true);
        expect(await snoozedUntil()).toBe(pause!.retryAt);
        expect(enqueued).toHaveLength(0);
    });

    it("never shortens a snooze the owner chose for a later time", async () => {
        const later = Date.now() + 2 * 60 * 60 * 1000;

        await harness.run(async (ctx: any) => await ctx.db.patch("threads", ids.threadId as never, { snoozeChosenAt: Date.now() - 1000, snoozedUntil: later }));

        modelState.usagePrefs = { snoozeUntilUsageLimitReset: true };
        modelState.model = planned([rateLimited()]);

        await run();

        expect(await snoozedUntil()).toBe(later);
    });

    it("does not stamp the owner's choice order on the snooze it puts on the chat", async () => {
        modelState.usagePrefs = { snoozeUntilUsageLimitReset: true };
        modelState.model = planned([rateLimited()]);

        await run();

        const thread = await harness.run(async (ctx: any) => await ctx.db.get("threads", ids.threadId as never));

        expect(thread.snoozedUntil).toBeDefined();
        expect(thread.snoozeChosenAt).toBeUndefined();
    });

    it("an early Retry now lifts the snooze the pause put on the chat", async () => {
        modelState.usagePrefs = { snoozeUntilUsageLimitReset: true };
        modelState.model = planned([rateLimited(), textStep("Hello there.")]);

        await run();

        expect(await snoozedUntil()).toBeDefined();

        const resumed = await harness.run(async (ctx: any) => await ctx.runMutation(retryPausedRunsNow, { threadId: ids.threadId }));

        expect(resumed).toBe(true);
        expect(await snoozedUntil()).toBeUndefined();
    });

    it("Stop lifts the snooze the pause put on the chat", async () => {
        modelState.usagePrefs = { snoozeUntilUsageLimitReset: true };
        modelState.model = planned([rateLimited()]);

        await run();

        expect(await snoozedUntil()).toBeDefined();

        await harness.run(async (ctx: any) => await ctx.runMutation(stopActiveForThread, { threadId: ids.threadId }));

        expect(await snoozedUntil()).toBeUndefined();
    });

    it("an early Retry now keeps a snooze the owner chose for another time", async () => {
        const later = Date.now() + 2 * 60 * 60 * 1000;

        await harness.run(async (ctx: any) => await ctx.db.patch("threads", ids.threadId as never, { snoozeChosenAt: Date.now() - 1000, snoozedUntil: later }));

        modelState.usagePrefs = { snoozeUntilUsageLimitReset: true };
        modelState.model = planned([rateLimited(), textStep("Hello there.")]);

        await run();
        await harness.run(async (ctx: any) => await ctx.runMutation(retryPausedRunsNow, { threadId: ids.threadId }));

        expect(await snoozedUntil()).toBe(later);
    });

    it("tells the chat when the provider gave no reset time, and only then", async () => {
        const { getActiveStreamForThread } = await import("./streaming");
        const activePause = async () =>
            (await harness.withIdentity({ userId: OWNER } as never).query(getActiveStreamForThread as never, { threadId: ids.threadId } as never)) as {
                pause: object;
            };

        modelState.model = planned([
            Object.assign(new Error("Gateway model proxy failed (502): rate limited"), {
                rateLimit: { provider: "anthropic", status: 429 },
                statusCode: 502,
            }),
        ]);

        await run();

        expect(await activePause()).toMatchObject({ pause: { resetUnreported: true } });
    });

    it("does not call the wait an unreported reset when the provider gave one", async () => {
        const { getActiveStreamForThread } = await import("./streaming");

        modelState.model = planned([rateLimited()]);

        await run();

        const active = (await harness
            .withIdentity({ userId: OWNER } as never)
            .query(getActiveStreamForThread as never, { threadId: ids.threadId } as never)) as { pause: object };

        expect(active.pause).not.toHaveProperty("resetUnreported");
    });

    it("an early Retry now gives back the owner's own snooze, which was shorter than the reset", async () => {
        const ownerUntil = Date.now() + 10_000;

        await harness.run(async (ctx: any) => await ctx.db.patch("threads", ids.threadId as never, { snoozedUntil: ownerUntil }));

        modelState.usagePrefs = { snoozeUntilUsageLimitReset: true };
        modelState.model = planned([rateLimited(), textStep("Hello there.")]);

        await run();

        // The pause extended the snooze to the reset; the owner's own is what an early Retry now gives back.
        expect(await snoozedUntil()).not.toBe(ownerUntil);

        await harness.run(async (ctx: any) => await ctx.runMutation(retryPausedRunsNow, { threadId: ids.threadId }));

        expect(await snoozedUntil()).toBe(ownerUntil);
    });

    /** A second paused reply on the same chat, waiting for the same reset (the reply `messageId` "other-message"). */
    const addSecondPausedReply = async (retryAt: number) =>
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("persistentStreams", {
                    expiresAt: Date.now() + 60_000,
                    messageId: "other-message",
                    pause: {
                        from: ids.messageId,
                        id: "other-pause",
                        reason: "rate_limit",
                        retryAt,
                        run: {
                            messageId: "other-message",
                            streamId: "other-stream",
                            streamingConfig: { contentType: "text", model: "test-model" },
                            threadId: ids.threadId,
                            userId: OWNER,
                        },
                        status: 429,
                    },
                    status: "pending",
                    streamingConfig: { contentType: "text", model: "test-model" },
                    threadId: ids.threadId,
                    userId: OWNER,
                }),
        );

    it("a Retry now that resumes both paused replies of a chat leaves the chat visible", async () => {
        modelState.usagePrefs = { snoozeUntilUsageLimitReset: true };
        modelState.model = planned([rateLimited(), textStep("Hello there.")]);

        await run();

        const { pause } = await readState();

        await addSecondPausedReply(pause!.retryAt);

        const resumed = await harness.run(async (ctx: any) => await ctx.runMutation(retryPausedRunsNow, { threadId: ids.threadId }));

        expect(resumed).toBe(true);
        expect(await snoozedUntil()).toBeUndefined();
    });

    it("stopping the reply that set the snooze hands it to the other paused reply, which lifts it when it ends", async () => {
        modelState.usagePrefs = { snoozeUntilUsageLimitReset: true };
        modelState.model = planned([rateLimited()]);

        await run();

        const { pause } = await readState();

        await addSecondPausedReply(pause!.retryAt);
        await harness.run(
            async (ctx: any) => await ctx.runMutation(stopActiveForThread, { messageId: ids.messageId, onlyNamed: true, threadId: ids.threadId }),
        );

        expect(await snoozedUntil()).toBeDefined();

        await harness.run(
            async (ctx: any) => await ctx.runMutation(stopActiveForThread, { messageId: "other-message", onlyNamed: true, threadId: ids.threadId }),
        );

        expect(await snoozedUntil()).toBeUndefined();
    });

    /** A second reply on the chat, live and not yet paused, paused through the pause mutation: its reset is `minutes` away. */
    const pauseSecondReply = async (minutes: number, resumeAfterLimit?: boolean) => {
        const streamId = await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("persistentStreams", {
                    expiresAt: Date.now() + 60_000,
                    messageId: "other-message",
                    status: "pending",
                    streamingConfig: { contentType: "text", model: "test-model" },
                    threadId: ids.threadId,
                    userId: OWNER,
                }),
        );

        return await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(pauseRunForRateLimit, {
                    from: ids.messageId,
                    replyRowIds: [],
                    retryAt: Date.now() + minutes * 60_000,
                    run: {
                        messageId: "other-message",
                        streamId: String(streamId),
                        streamingConfig: { contentType: "text", model: "test-model" },
                        threadId: ids.threadId,
                        userId: OWNER,
                    },
                    ...(resumeAfterLimit !== undefined && { resumeAfterLimit }),
                    snoozeUntilReset: true,
                    status: 429,
                    stepsUsed: 0,
                    streamId,
                }),
        );
    };

    it("stopping the first reply leaves a snooze a later pause extended to its own reset, and that reply lifts it", async () => {
        modelState.usagePrefs = { snoozeUntilUsageLimitReset: true };
        modelState.model = planned([rateLimited()]);

        await run();

        const first = await readState();

        // The second reply extends the snooze to its later reset.
        expect(await pauseSecondReply(5)).toMatchObject({ paused: true });

        const later = await snoozedUntil();

        expect(later).toBeGreaterThan(first.pause!.retryAt);

        await harness.run(
            async (ctx: any) => await ctx.runMutation(stopActiveForThread, { messageId: ids.messageId, onlyNamed: true, threadId: ids.threadId }),
        );

        // The first reply's snooze is no longer the chat's: stopping it must not hand its snooze on or change the chat's.
        expect(await snoozedUntil()).toBe(later);

        await harness.run(
            async (ctx: any) => await ctx.runMutation(stopActiveForThread, { messageId: "other-message", onlyNamed: true, threadId: ids.threadId }),
        );

        expect(await snoozedUntil()).toBeUndefined();
    });

    it("stopping the earlier of two paused replies leaves the later reply's own snooze marker alone, and stopping the later one clears the chat", async () => {
        modelState.usagePrefs = { snoozeUntilUsageLimitReset: true };
        modelState.model = planned([rateLimited()]);

        await run();

        await readState();

        expect(await pauseSecondReply(5)).toMatchObject({ paused: true });

        const later = await snoozedUntil();
        const laterMarker = async () =>
            await harness.run(async (ctx: any) => {
                const row = await ctx.db.persistentStreams.findFirst({ where: { messageId: "other-message" } });

                return row.pauseSnooze;
            });
        const markerBefore = await laterMarker();

        expect(markerBefore?.until).toBe(later);

        await harness.run(
            async (ctx: any) => await ctx.runMutation(stopActiveForThread, { messageId: ids.messageId, onlyNamed: true, threadId: ids.threadId }),
        );

        expect(await snoozedUntil()).toBe(later);
        expect(await laterMarker()).toEqual(markerBefore);

        await harness.run(
            async (ctx: any) => await ctx.runMutation(stopActiveForThread, { messageId: "other-message", onlyNamed: true, threadId: ids.threadId }),
        );

        expect(await snoozedUntil()).toBeUndefined();
    });

    it("stopping the reply that set the snooze, with a second paused reply that has an earlier reset, then stopping that one, leaves the chat visible", async () => {
        modelState.usagePrefs = { snoozeUntilUsageLimitReset: true };
        modelState.model = planned([rateLimited()]);

        await run();

        const first = await readState();

        // The second reply's reset is earlier, so it extends nothing and stores no snooze record of its own.
        expect(await pauseSecondReply(0.5)).toMatchObject({ paused: true });
        expect(await snoozedUntil()).toBe(first.pause!.retryAt);

        await harness.run(
            async (ctx: any) => await ctx.runMutation(stopActiveForThread, { messageId: ids.messageId, onlyNamed: true, threadId: ids.threadId }),
        );

        // The record hands on to the paused reply, which now holds the snooze for the first reply's reset.
        expect(await snoozedUntil()).toBe(first.pause!.retryAt);

        await harness.run(
            async (ctx: any) => await ctx.runMutation(stopActiveForThread, { messageId: "other-message", onlyNamed: true, threadId: ids.threadId }),
        );

        expect(await snoozedUntil()).toBeUndefined();
    });

    it("a Retry now that resumes both replies, where the later pause extended the snooze, leaves the chat visible", async () => {
        modelState.usagePrefs = { snoozeUntilUsageLimitReset: true };
        modelState.model = planned([rateLimited(), textStep("Hello there.")]);

        await run();

        expect(await pauseSecondReply(5)).toMatchObject({ paused: true });

        const resumed = await harness.run(async (ctx: any) => await ctx.runMutation(retryPausedRunsNow, { threadId: ids.threadId }));

        expect(resumed).toBe(true);
        expect(await snoozedUntil()).toBeUndefined();
    });

    it("a Retry now over two paused replies whose restore chain names the earlier reset still leaves the chat visible", async () => {
        modelState.usagePrefs = { snoozeUntilUsageLimitReset: true };
        modelState.model = planned([rateLimited()]);

        await run();

        const first = await readState();

        expect(await pauseSecondReply(5)).toMatchObject({ paused: true });

        // The later reply's restore value is the earlier reply's reset (the state the review describes). Lifting in stream order would
        // then restore that earlier reset after the earlier reply's lift had found nothing to match, leaving the chat snoozed.
        await harness.run(async (ctx: any) => {
            const later = await ctx.db.persistentStreams.findFirst({ where: { messageId: "other-message" } });

            await ctx.db.patch("persistentStreams", later._id, {
                pauseSnooze: { previousUntil: first.pause!.retryAt, until: later.pauseSnooze.until },
            });
        });

        await harness.run(async (ctx: any) => await ctx.runMutation(retryPausedRunsNow, { threadId: ids.threadId }));

        expect(await snoozedUntil()).toBeUndefined();
    });

    it("stopping the whole chat with two paused replies in one call leaves it visible", async () => {
        modelState.usagePrefs = { snoozeUntilUsageLimitReset: true };
        modelState.model = planned([rateLimited()]);

        await run();

        expect(await pauseSecondReply(5)).toMatchObject({ paused: true });

        await harness.run(async (ctx: any) => await ctx.runMutation(stopActiveForThread, { threadId: ids.threadId }));

        expect(await snoozedUntil()).toBeUndefined();
    });

    it("stopping the reply that holds the snooze hands it on, and the last paused reply lifts it", async () => {
        modelState.usagePrefs = { snoozeUntilUsageLimitReset: true };
        modelState.model = planned([rateLimited()]);

        await run();

        expect(await pauseSecondReply(5)).toMatchObject({ paused: true });

        // The later reply holds the chat's snooze; stopping it leaves the first, still paused, to hold it.
        await harness.run(
            async (ctx: any) => await ctx.runMutation(stopActiveForThread, { messageId: "other-message", onlyNamed: true, threadId: ids.threadId }),
        );

        expect(await snoozedUntil()).toBeDefined();

        await harness.run(
            async (ctx: any) => await ctx.runMutation(stopActiveForThread, { messageId: ids.messageId, onlyNamed: true, threadId: ids.threadId }),
        );

        expect(await snoozedUntil()).toBeUndefined();
    });

    it("a manual Resume that names its reply resumes that reply only, not the chat's other waits", async () => {
        modelState.model = planned([rateLimited(), rateLimited(), textStep("Hello there.")]);

        await run();

        await pauseSecondReply(5);

        const before = enqueued.length;
        const resumed = await harness.run(async (ctx: any) => await ctx.runMutation(retryPausedRunsNow, { streamId: ids.streamId, threadId: ids.threadId }));

        expect(resumed).toBe(true);
        expect(enqueued).toHaveLength(before + 1);
        expect(enqueued[before]!.args).toMatchObject({ streamId: ids.streamId });
    });

    it("the reply that took over a stopped reply's snooze lifts it when it resumes by itself", async () => {
        const { claimRunResume } = await import("./streaming/persistent/library");

        // The first reply holds the chat's snooze; the second, with an earlier reset, holds none of its own.
        modelState.model = planned([rateLimited()]);

        await run();

        await pauseSecondReply(0.5);
        await harness.run(
            async (ctx: any) => await ctx.runMutation(stopActiveForThread, { messageId: ids.messageId, onlyNamed: true, threadId: ids.threadId }),
        );

        expect(await snoozedUntil()).toBeDefined();

        const waiting = await harness.run(async (ctx: any) => {
            const streams = await ctx.db.query("persistentStreams").collect();

            return streams.find((stream: any) => stream.messageId === "other-message");
        });

        const claim = await harness.run(async (ctx: any) => await ctx.runMutation(claimRunResume, { pauseId: waiting.pause.id, streamId: waiting._id }));

        expect(claim).not.toBeNull();
        expect(await snoozedUntil()).toBeUndefined();
    });

    it("a new reply on the chat ends the manual wait it moves past, instead of leaving it waiting", async () => {
        const { createStream } = await import("./streaming/persistent/library");

        modelState.usagePrefs = { resumeAfterUsageLimit: false };
        modelState.model = planned([rateLimited()]);

        await run();

        const waiting = await readState();

        expect(waiting.pauseAwaitsPerson).toBe(true);

        await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(createStream, {
                    messageId: ids.messageId,
                    streamingConfig: { contentType: "text", model: "test-model" },
                    threadId: ids.threadId,
                    userId: OWNER,
                }),
        );

        const after = await readState();

        expect(after.streamStatus).toBe("done");
    });

    it("a Retry now that resumes both replies, when the earlier-created reply holds the later reset, leaves the chat visible", async () => {
        // The first reply, created first, holds the snooze to its later reset; the second, with an earlier reset, holds none.
        modelState.usagePrefs = { snoozeUntilUsageLimitReset: true };
        modelState.model = planned([rateLimited(5 * 60_000)]);

        await run();

        await pauseSecondReply(0.5);

        const resumed = await harness.run(async (ctx: any) => await ctx.runMutation(retryPausedRunsNow, { threadId: ids.threadId }));

        expect(resumed).toBe(true);
        expect(await snoozedUntil()).toBeUndefined();
    });

    it("a failed settings read resumes a rate-limited reply as an absent setting does, with no snooze", async () => {
        modelState.usagePrefsFail = true;
        modelState.model = planned([rateLimited()]);

        await run();

        const state = await readState();

        expect(state.pauseAwaitsPerson).toBeUndefined();
        expect(enqueued).toHaveLength(1);
        expect(await snoozedUntil()).toBeUndefined();
    });

    it("a new reply ends every manual wait it moves past, including one that took over a snooze", async () => {
        const { createStream } = await import("./streaming/persistent/library");

        // Both replies wait for the person. The first holds the chat's snooze; the second, with an earlier reset, takes it over when the first ends.
        modelState.usagePrefs = { resumeAfterUsageLimit: false, snoozeUntilUsageLimitReset: true };
        modelState.model = planned([rateLimited()]);

        await run();
        await pauseSecondReply(0.5, false);

        await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(createStream, {
                    messageId: ids.messageId,
                    streamingConfig: { contentType: "text", model: "test-model" },
                    threadId: ids.threadId,
                    userId: OWNER,
                }),
        );

        const first = await readState();

        expect(first.streamStatus).toBe("done");
        expect(await snoozedUntil()).toBeUndefined();

        const second = await harness.run(async (ctx: any) => {
            const streams = await ctx.db.query("persistentStreams").collect();

            return streams.find((stream: any) => stream.messageId === "other-message");
        });

        expect(second.status).toBe("done");
    });
});

describe("a person pauses the reply", () => {
    const asOwner = () => harness.withIdentity({ userId: OWNER } as never);
    const askPause = async () => (await asOwner().mutation(pauseRun as never, { threadId: ids.threadId } as never)) as { result: string };
    const heldFlags = async () =>
        await harness.run(async (ctx: any) => {
            const stream = await ctx.db.get("persistentStreams", ids.streamId as never);

            return { held: stream?.pauseHeld, requested: stream?.pauseRequestedAt };
        });

    const resume = async () => {
        const { retryRateLimitedRun } = await import("./rate-limit-retry");

        return await asOwner().mutation(retryRateLimitedRun as never, { streamId: ids.streamId, threadId: ids.threadId } as never);
    };

    beforeEach(() => {
        modelState.withTools = true;
    });

    it("stops after the current step, keeps it, and continues on resume without running the tool again", async () => {
        const model = planned([toolCallStep("echo", "call-1"), textStep("Done.")]);

        modelState.model = model;

        await expect(askPause()).resolves.toStrictEqual({ result: "requested" });
        await run();

        const paused = await readState();

        expect(["pending", "streaming"]).toContain(paused.streamStatus);
        expect(paused.threadStatus).toBe("running");
        expect(paused.pauseAwaitsPerson).toBe(true);
        expect(await heldFlags()).toStrictEqual({ held: true, requested: undefined });
        // The tool's step is saved whole, and nothing is queued to resume it.
        expect(paused.rows.map((row) => row.role)).toStrictEqual(["user", "assistant", "tool"]);
        expect(model.doStreamCalls).toHaveLength(1);
        expect(enqueued).toHaveLength(0);
        expect(scheduleReplyUsage).not.toHaveBeenCalled();

        await expect(resume()).resolves.toStrictEqual({ resumed: true });
        await run({ resume: enqueued[0]!.args.resume as string });

        const state = await readState();

        expect(state.streamStatus).toBe("done");
        expect(state.chunkText).toContain("Done.");
        expect(state.rows.filter((row) => row.role === "tool")).toHaveLength(1);
        expect(await heldFlags()).toStrictEqual({ held: undefined, requested: undefined });
        expect(scheduleReplyUsage).toHaveBeenCalledOnce();
    }, 30_000);

    it("lets a reply that has nothing left to do finish", async () => {
        modelState.model = planned([textStep("Hello there.")]);

        await askPause();
        await run();

        const state = await readState();

        expect(state.streamStatus).toBe("done");
        expect(state.pause).toBeUndefined();
    });

    it("runs on when the request is taken back first", async () => {
        const model = planned([toolCallStep("echo", "call-1"), textStep("Done.")]);

        modelState.model = model;

        await askPause();
        await asOwner().mutation(cancelPauseRun as never, { threadId: ids.threadId } as never);
        await run();

        expect(model.doStreamCalls).toHaveLength(2);
        await expect(readState()).resolves.toMatchObject({ streamStatus: "done" });
    });

    it("turns a rate-limit wait into a wait for the person, so the queued resume does nothing", async () => {
        modelState.model = planned([rateLimited()]);

        await run();

        const queued = enqueued[0]!.args.resume as string;

        await expect(askPause()).resolves.toStrictEqual({ result: "paused" });

        modelState.builtAgents = 0;
        await run({ resume: queued });

        expect(modelState.builtAgents).toBe(0);
        await expect(readState()).resolves.toMatchObject({ pauseAwaitsPerson: true });
    });

    it("leaves a paused reply paused when another reply's wait is ended for the thread", async () => {
        modelState.model = planned([toolCallStep("echo", "call-1"), textStep("Done.")]);

        await askPause();
        await run();

        await expect(harness.run(async (ctx: any) => await ctx.runMutation(retryPausedRunsNow, { threadId: ids.threadId }))).resolves.toBe(false);
    });

    it("keeps the reset time of a limit wait it pauses, so resuming early and hitting the limit again pauses instead of failing", async () => {
        modelState.model = planned([rateLimited(), rateLimited(), textStep("Hello there.")]);

        await run();

        const { pause } = await readState();
        const limited = pause!;

        await askPause();

        await expect(readState()).resolves.toMatchObject({ pause: { retryAt: limited.retryAt } });
        await expect(resume()).resolves.toStrictEqual({ resumed: true });
        await run({ resume: enqueued.at(-1)!.args.resume as string });

        const state = await readState();

        expect(["pending", "streaming"]).toContain(state.streamStatus);
        expect(state.chunkText).not.toContain("Error:");
        expect(state.pause).toBeDefined();
    }, 30_000);

    it("tells a collaborator they cannot resume it, and does not hold their send off", async () => {
        const { ownerRequestOpen } = await import("./lib/owner-run-guard");
        const open = async () =>
            await harness.run(async (ctx: any) => await ownerRequestOpen(ctx, await ctx.db.get("threads", ids.threadId as never), Date.now()));

        await harness.run(async (ctx: any) => {
            await ctx.db.insert("threadAccess", {
                grantedAt: 0,
                grantedBy: OWNER,
                ownerId: OWNER,
                permission: "write",
                threadId: ids.threadId,
                userId: "guest-1",
            });
        });
        modelState.model = planned([toolCallStep("echo", "call-1"), textStep("Done.")]);
        await askPause();
        await run();

        await expect(open()).resolves.toBe(false);

        const { retryRateLimitedRun } = await import("./rate-limit-retry");

        await expect(
            harness
                .withIdentity({ userId: "guest-1" } as never)
                .mutation(retryRateLimitedRun as never, { streamId: ids.streamId, threadId: ids.threadId } as never),
        ).rejects.toThrow("can resume it");
    }, 30_000);

    it("holds nothing when a newer reply took the thread before the step ended", async () => {
        const script = scriptedModel([toolCallStep("echo", "call-1"), textStep("Done.")], async () => {
            await harness.run(async (ctx: any) => {
                const streams = await ctx.db
                    .query("persistentStreams")
                    .withIndex("by_threadId", (q: any) => q.eq("threadId", ids.threadId))
                    .collect();

                if (streams.length === 1) {
                    await ctx.db.insert("persistentStreams", {
                        expiresAt: Date.now() + 60_000,
                        messageId: "newer",
                        status: "pending",
                        streamingConfig: { contentType: "text", model: "test-model" },
                        threadId: ids.threadId,
                        userId: OWNER,
                    });
                }
            });
        });

        modelState.model = script;
        await askPause();
        await run();

        await expect(heldFlags()).resolves.toMatchObject({ held: undefined });
        await expect(readState()).resolves.toMatchObject({ streamStatus: "done" });
    }, 30_000);

    it("offers no Pause on a continuation after an approval", async () => {
        const { getActiveStreamForThread } = await import("./streaming");
        const active = async () => await asOwner().query(getActiveStreamForThread as never, { threadId: ids.threadId } as never);

        await expect(active()).resolves.not.toHaveProperty("pausable");

        await harness.run(async (ctx: any) => {
            await ctx.db.insert("toolApprovalRuns", { status: "approved", streamId: ids.streamId, threadId: ids.threadId, userId: OWNER } as never);
        });

        await expect(active()).resolves.toMatchObject({ pausable: false });
        await expect(askPause()).resolves.toStrictEqual({ result: "unsupported" });
    });

    it("ignores a click that names a reply or a pause that is no longer the current one", async () => {
        modelState.model = planned([rateLimited()]);

        await run();

        const staleClick = { streamId: "another-reply", threadId: ids.threadId };

        await expect(asOwner().mutation(pauseRun as never, staleClick as never)).resolves.toStrictEqual({ result: "idle" });
        await askPause();
        enqueued.length = 0;

        const { retryRateLimitedRun } = await import("./rate-limit-retry");
        const stale = { pauseId: "an-earlier-pause", streamId: ids.streamId, threadId: ids.threadId };

        await expect(asOwner().mutation(retryRateLimitedRun as never, stale as never)).resolves.toStrictEqual({ resumed: false });
        expect(enqueued).toHaveLength(0);
    });

    it("keeps the reset time of a paused limit wait while its early resume is still queued", async () => {
        modelState.model = planned([rateLimited()]);

        await run();

        const { pause } = await readState();

        await askPause();
        await resume();

        await expect(readState()).resolves.toMatchObject({ pause: { retryAt: pause!.retryAt } });
        await expect(harness.run(async (ctx: any) => await ctx.db.get("persistentStreams", ids.streamId as never))).resolves.toMatchObject({
            pauseHeld: true,
        });
    });

    it("cancels the queued run in the person's Stop itself, without starting it", async () => {
        modelState.model = planned([toolCallStep("echo", "call-1"), textStep("Done.")]);
        await askPause();
        await run();

        const runId = await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("subAgentRuns", {
                    createdAt: Date.now() + 1000,
                    depth: 1,
                    mode: "worker",
                    parentThreadId: ids.threadId,
                    status: "queued",
                    task: "T",
                    updatedAt: Date.now(),
                    userId: OWNER,
                }),
        );

        enqueued.length = 0;
        await harness.run(async (ctx: any) => await ctx.runMutation(stopActiveForThread, { refuseOwnerRunFor: OWNER, threadId: ids.threadId }));

        await expect(harness.run(async (ctx: any) => await ctx.db.get("subAgentRuns", runId))).resolves.toMatchObject({ status: "cancelled" });
        expect(enqueued).toHaveLength(0);
    });

    it("leaves a coding agent's turn alone: its usage limit has its own offer, so it gets no Pause and no pause notice", async () => {
        const { getActiveStreamForThread } = await import("./streaming");

        await harness.run(async (ctx: any) => await ctx.db.patch("persistentStreams", ids.streamId as never, { producer: "host" }));

        await expect(askPause()).resolves.toStrictEqual({ result: "unsupported" });

        const active = await asOwner().query(getActiveStreamForThread as never, { threadId: ids.threadId } as never);

        expect(active).toMatchObject({ pausable: false });
        expect(active).not.toHaveProperty("pause");
    });

    it("refuses a collaborator pausing the owner's reply", async () => {
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("threadAccess", {
                grantedAt: 0,
                grantedBy: OWNER,
                ownerId: OWNER,
                permission: "write",
                threadId: ids.threadId,
                userId: "guest-1",
            });
        });

        await expect(
            harness.withIdentity({ userId: "guest-1" } as never).mutation(pauseRun as never, { threadId: ids.threadId } as never),
        ).rejects.toMatchObject({ code: "CONFLICT", message: "The owner's reply is running. Only they can stop it." });
        await expect(heldFlags()).resolves.toMatchObject({ requested: undefined });
    });
});
