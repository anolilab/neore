/**
 * `runStreamingAgent` (`execute.ts`): the action that runs, and bills, every turn.
 *
 * Real: the harness schema, the agent client saving real rows through the real
 * `agent/messages` procedures, the stream gate (`streamRunThread`), the claim
 * (`claimStreamRun`), `persistentChunks`, `afterRun` and `failRun`.
 *
 * Faked at the edges only:
 * - the language model (`ai/test`'s mock), chosen in `get-agent.ts`;
 * - `loadRunContext` / `resolveRunModel` (preference, memory and key reads);
 * - the reads whose tables are D1 or encrypted (group config, skills, preferences);
 * - `runGroupTurn`, which has its own suite (`group/run.test.ts`);
 * - `gatewayFetch`: the gateway binding the harness does not build. A model call
 *   that reached the real one would fail, so the suite cannot bill by accident.
 */
import { lunoraTest } from "@lunora/testing";
import { enabledModelOf, MODEL_REGISTRY } from "@neore/ai/models";
import { buildLearnedProceduresContext, buildMemoryContext } from "@neore/ai/prompts";
import { jsonSchema } from "ai";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import { v } from "lunorash/server";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import { jobsQueueMessages } from "../../test/stubs/cloudflare-workers";
import { internalQuery } from "../_generated/server";
import schema from "../schema";
import { scriptedModel, textStep, toolCallStep } from "./group/test-models";
import { CAP_WRAP_UP_INSTRUCTION } from "./lib/cap-wrap-up";
import { REFUSED_SERVERS_NOTE } from "./lib/system-context-kinds";

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** The env flag, off unless a suite turns it on. */
const teammateSteering = vi.hoisted(() => {
    return { on: false };
});

vi.mock("../env", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../env")>()),
        get TEAMMATE_STEERING() {
            return teammateSteering.on;
        },
    };
});

const { autoState, groupState, modelState, prefsState, registry, skillState, toolsState } = vi.hoisted(() => {
    return {
        /** What `resolveAutoModel` was asked, and the organization the plan read was made for. */
        autoState: { answer: undefined as { effort?: number; model: string } | undefined, plans: [] as unknown[], requests: 0 },
        /** What `getGroupRunConfig` answers, and how often it was asked. */
        groupState: { calls: 0, config: null as unknown },
        /** The model `getAgent` hands out; `builtAgents` counts the runs that got as far as generating, `tools` names the last one's tools. */
        modelState: { builtAgents: 0, model: undefined as unknown, tools: [] as string[] },
        /** Whether the agent-module preference read reports a failure. */
        prefsState: { readFailed: false },
        registry: new Map<string, unknown>(),
        /** What `resolveSkillsForRun` is asked, and its answer. */
        skillState: { answer: undefined as unknown, calls: [] as { skillSlug?: string }[] },
        /** Whether the model may use tools, and the options `buildAgentTools` was last given. */
        /**
         * Whether the model may use tools, and the options `buildAgentTools` was last given.
         * `removesInstructionRead`: the tools' own gates (the cap, a bot's selection, the permissions) removed it.
         */
        toolsState: {
            allowTools: false,
            /** The action ctx the tools were built with: the tools get it as their `ToolCtx`. */
            ctx: undefined as { runTurn?: unknown } | undefined,
            options: undefined as { impersonated?: boolean; untrustedContext?: Promise<boolean> | boolean } | undefined,
            /** The tools left out a saved server whose address carries a login. */
            refusedServers: false,
            removesInstructionRead: false,
            /** The tools' own gates removed `procedure_read`. */
            removesProcedureRead: false,
            /** The connectors the tools could not use, as `buildAgentTools` reports them. */
            signedOut: undefined as { kind: "error" | "signed_out"; name: string; slug: string }[] | undefined,
            /** When set, the tools the run is given, in place of the rule-file tool. */
            tools: undefined as Record<string, unknown> | undefined,
        },
    };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

vi.mock("../lib/services", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/services")>()),
        gatewayFetch: () => async () => {
            throw new Error("execute.run.test: the gateway binding must not be reached");
        },
    };
});

// The one place `afterRun` hands a finished run's usage on: wrapped, so the real arguments are visible.
vi.mock("../usage/schedule", async (importOriginal) => {
    const original = await importOriginal<typeof import("../usage/schedule")>();

    return { ...original, scheduleReplyUsage: vi.fn(original.scheduleReplyUsage) };
});

// What the run tells product analytics (`usage/run-analytics.test.ts` has what is sent of it).
vi.mock("../usage/run-analytics", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../usage/run-analytics")>()), reportRunEnd: vi.fn() };
});

// Passed through; watched for the capture job's input a finished reply builds from its saved rows.
vi.mock("../skills/learned-capture-logic", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../skills/learned-capture-logic")>();

    return { ...actual, learnedCaptureArgsOf: vi.fn(actual.learnedCaptureArgsOf) };
});

vi.mock("./lib/agent-run", async (importOriginal) => {
    const actual = await importOriginal<typeof import("./lib/agent-run")>();

    return {
        ...actual,
        // Passed through; watched for what a finished reply schedules.
        afterRun: vi.fn(actual.afterRun),
        // Passed through; watched for the snapshot a pause would record.
        finishRun: vi.fn(actual.finishRun),
        loadRunContext: vi.fn(async () => {
            return {
                botId: undefined,
                contextParts: [],
                contextPartsWithoutInstructions: [],
                knowledgeSources: [],
                memoryEnabled: false,
                prefs: { language: undefined, location: undefined, personalization: undefined, timezone: "Europe/Berlin" },
                procedures: [],
                proceduresBlock: undefined,
                procedureScopes: [],
                projectInstructions: [],
                researchDepth: "balanced",
                retrievedMemories: [],
                systemContext: ["instructions"],
                threadSettings: null,
                untrustedContext: false,
                userProviderKeys: undefined,
            };
        }),
        readRunPlan: vi.fn(async (_ctx: unknown, _userId: string, organizationId?: string | null) => {
            autoState.plans.push(organizationId);

            return { isAdmin: false, plan: null };
        }),
        resolveRunModel: vi.fn(async () => {
            return { allowTools: toolsState.allowTools, customProvider: undefined };
        }),
    };
});

// The routing call itself has its own suite (`lib/auto-model.test.ts`); here only whether a run asks for it.
vi.mock("./lib/auto-model", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("./lib/auto-model")>()),
        resolveAutoModel: vi.fn(async (_ctx: unknown, request: { fallbackModel: string; plan: () => Promise<unknown> }) => {
            autoState.requests += 1;
            await request.plan();

            return autoState.answer ?? { model: request.fallbackModel };
        }),
    };
});

// Only what the run hands the tools is under test here, not the tools.
vi.mock("./lib/agent-tools", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("./lib/agent-tools")>()),
        buildAgentTools: vi.fn(
            async (
                ctx: { runTurn?: unknown },
                options: {
                    impersonated?: boolean;
                    instructions?: Promise<ReadonlyArray<unknown>>;
                    procedures?: Promise<{ listed: ReadonlyArray<unknown> }>;
                    untrustedContext?: Promise<boolean> | boolean;
                },
            ) => {
                toolsState.ctx = ctx;
                toolsState.options = options;

                // Offered as a candidate, kept unless the gates remove it (`agent-tools.bot-selection.test.ts`).
                const listed = (await options.instructions) ?? [];
                const offered = await options.procedures;
                const procedures = offered?.listed ?? [];
                const tools = toolsState.tools ?? {
                    ...(listed.length > 0 && !toolsState.removesInstructionRead && { instruction_read: { description: "read", inputSchema: {} } }),
                    ...(procedures.length > 0 && !toolsState.removesProcedureRead && { procedure_read: { description: "read", inputSchema: {} } }),
                };

                return {
                    autoApprovals: {},
                    mcpClients: [],
                    mcpLabels: {},
                    mcpServerNames: [],
                    permissionKeys: {},
                    ...(toolsState.refusedServers && { refusedServers: ["Quokka Docs"] }),
                    repeatable: [],
                    ...(toolsState.signedOut && { signedOutConnectors: toolsState.signedOut }),
                    tools,
                };
            },
        ),
    };
});

// Passed through, unless a test makes this step after the reply fail.
vi.mock("./goals/execute", async (importOriginal) => {
    const actual = await importOriginal<typeof import("./goals/execute")>();

    return { ...actual, handOffToGoalReview: vi.fn(actual.handOffToGoalReview) };
});

vi.mock("./group/run", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("./group/run")>()), runGroupTurn: vi.fn(async () => undefined) };
});

vi.mock("./lib/get-agent", () => {
    return {
        default: async (model: string, options: { maxSteps?: number; tools?: Record<string, unknown> }) => {
            modelState.builtAgents += 1;
            modelState.tools = Object.keys(options.tools ?? {});

            // Imported at call time: the agent client and `agent/messages` import each other.
            const { Agent } = await import("../agent/client");
            const { api } = await import("../_generated/api");

            return new Agent(api as never, {
                instructions: "Be brief.",
                languageModel: modelState.model as never,
                maxSteps: options.maxSteps ?? 5,
                name: model,
                // Offered to the model only by a suite that sets `toolsState.tools` (the step-cap suite's probe): the placeholder
                // `instruction_read` has no schema a model can take, so the other suites keep their agent tool-less.
                tools: toolsState.tools === undefined ? undefined : (options.tools as never),
            });
        },
    };
});

const { scheduleReplyUsage } = await import("../usage/schedule");
const { reportRunEnd } = await import("../usage/run-analytics");
const { runGroupTurn } = await import("./group/run");
const { handOffToGoalReview } = await import("./goals/execute");
const { runStreamingAgent } = await import("./execute");
const { afterRun, finishRun, loadRunContext } = await import("./lib/agent-run");
const { learnedCaptureArgsOf } = await import("../skills/learned-capture-logic");
const { claimLearnedCapture } = await import("../skills/learned-capture");
const { stopActiveForThread } = await import("./streaming/persistent/library");
const { archiveThread } = await import("../agent/threads");
const { recordPendingToolApprovals } = await import("./tool-permissions");

type Harness = ReturnType<typeof lunoraTest>;

const OWNER = "owner-1";

let harness: Harness;
let ids: { messageId: string; streamId: string; threadId: string };

beforeAll(async () => {
    // No organization of these tests lists models.
    registerModule(registry, "auth_organization_policy", await import("../auth/organization-policy"));
    registerModule(registry, "organization_security_session_proof", await import("../organization-security/session-proof"));
    registerModule(registry, "agent_branches", await import("../agent/branches"));
    registerModule(registry, "agent_context_reset_read", await import("../agent/context-reset-read"));
    registerModule(registry, "agent_messages", await import("../agent/messages"));
    registerModule(registry, "agent_others_words_mark", await import("../agent/others-words-mark"));
    registerModule(registry, "agent_streams", await import("../agent/streams"));
    registerModule(registry, "agent_threads", await import("../agent/threads"));
    registerModule(registry, "chat_goals_internal", await import("./goals/internal"));
    registerModule(registry, "chat_memory_chat", await import("./memory-chat"));
    registerModule(registry, "chat_steering", await import("./steering"));
    registerModule(registry, "chat_teammate_steering", await import("./teammate-steering"));
    registerModule(registry, "chat_tool_permissions", await import("./tool-permissions"));
    registerModule(registry, "chat_streaming", await import("./streaming"));
    registerModule(registry, "chat_streaming_persistent_library", await import("./streaming/persistent/library"));
    registerModule(registry, "chat_streaming_persistent_interrupted", await import("./streaming/persistent/interrupted"));
    registerModule(registry, "chat_streaming_persistent_interrupted_watch", await import("./streaming/persistent/interrupted-watch"));

    // The reads whose tables the harness cannot hold, or that touch encrypted keys.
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
        internalQuery.input({ organizationId: v.optional(v.string()), threadId: v.string(), userId: v.string() }).query(async () => {
            groupState.calls += 1;

            return groupState.config as never;
        }),
    );
    registry.set(
        "auth_functions:getAgentModulePreferencesQuery",
        internalQuery.input({ userId: v.string() }).query(async () => {
            return {
                autoDetectComplexity: false,
                autoMediaEnrichment: false,
                enableDatasource: false,
                enableKnowledge: false,
                enablePlanner: false,
                ...(prefsState.readFailed && { readFailed: true }),
            };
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
            .query(async ({ args }) => {
                skillState.calls.push({ skillSlug: args.skillSlug });

                return skillState.answer as never;
            }),
    );
    // Only scheduled after a run; nothing here runs the scheduler.
    registry.set(
        "chat_functions:generateFollowupSuggestionsForThread",
        internalQuery.input({ threadId: v.string(), userId: v.string() }).query(async () => null),
    );
});

beforeEach(async () => {
    jobsQueueMessages.length = 0;
    vi.mocked(scheduleReplyUsage).mockClear();
    vi.mocked(reportRunEnd).mockClear();
    vi.mocked(runGroupTurn).mockClear();
    groupState.calls = 0;
    groupState.config = null;
    prefsState.readFailed = false;
    modelState.builtAgents = 0;
    modelState.model = scriptedModel([textStep("Hello there.")]);
    autoState.answer = undefined;
    autoState.plans = [];
    autoState.requests = 0;
    skillState.calls = [];
    skillState.answer = { enabledSkills: [], invocation: null };
    toolsState.allowTools = false;
    toolsState.tools = undefined;
    toolsState.ctx = undefined;
    toolsState.options = undefined;
    toolsState.refusedServers = false;
    toolsState.removesInstructionRead = false;
    toolsState.signedOut = undefined;
    teammateSteering.on = false;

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

const run = async (
    extra: {
        impersonated?: boolean;
        model?: string;
        organizationId?: string;
        skill?: { rawArgs: string; slug: string };
        systemContext?: string[];
        userPrompt?: string;
    } = {},
) => {
    const { model = "test-model", ...rest } = extra;

    return await harness.action(
        async (ctx: any) =>
            await ctx.runAction(runStreamingAgent, {
                messageId: ids.messageId,
                streamId: ids.streamId,
                streamingConfig: { contentType: "text", model },
                threadId: ids.threadId,
                userId: OWNER,
                ...rest,
            }),
    );
};

/** The tools the run's agent was built with, and the system prompt the model was called with. */
const firstCall = () => {
    const [call] = (modelState.model as MockLanguageModelV3).doStreamCalls;
    const system = call?.prompt.find((message) => message.role === "system");

    return { system: typeof system?.content === "string" ? system.content : "", tools: modelState.tools };
};

/** The runs reported to product analytics, in order. */
const reported = () => vi.mocked(reportRunEnd).mock.calls.map((call) => call[2]);

const readState = async () =>
    await harness.run(async (ctx: any) => {
        const thread = await ctx.db.get("threads", ids.threadId as never);
        const stream = await ctx.db.get("persistentStreams", ids.streamId as never);
        const chunks = await ctx.db
            .query("persistentChunks")
            .withIndex("by_streamId_seq", (q: any) => q.eq("streamId", ids.streamId))
            .collect();
        const replies = await ctx.db
            .query("messages")
            .withIndex("by_threadId_order_stepOrder", (q: any) => q.eq("threadId", ids.threadId))
            .collect();

        return {
            chunkText: chunks.map((chunk: { text: string }) => chunk.text).join(""),
            replies: replies.filter((row: { message?: { role?: string } }) => row.message?.role === "assistant"),
            streamStatus: stream?.status as string | undefined,
            threadStatus: thread?.status as string | undefined,
        };
    });

describe("runStreamingAgent: a successful turn", () => {
    it("streams the reply, closes the stream and hands the thread back", async () => {
        await run();

        const state = await readState();

        expect(modelState.builtAgents).toBe(1);
        expect(state.chunkText).toContain("Hello there.");
        expect(state.replies).toHaveLength(1);
        expect(state.streamStatus).toBe("done");
        expect(state.threadStatus).toBe("active");
    });

    it("records the reply's usage through scheduleReplyUsage, for the user and their day", async () => {
        await run();

        expect(scheduleReplyUsage).toHaveBeenCalledOnce();

        const [, usageArgs] = vi.mocked(scheduleReplyUsage).mock.calls[0] as [unknown, Record<string, unknown> | undefined];

        // The scripted model reports 3 input and 5 output tokens; the reply is filed under the user's own calendar day.
        expect(usageArgs).toMatchObject({ date: expect.stringMatching(ISO_DATE), replyKey: expect.any(String), tokens: 8, userId: OWNER });
        // A plain turn has no invoked skill, so the usage page files it under the assistant.
        expect(usageArgs).not.toHaveProperty("skillName");
    });
});

describe("runStreamingAgent: an account suspended since its run was queued", () => {
    it("asks no model, says why in the reply and frees the thread", async () => {
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert(
                    "user",
                    { _id: OWNER, banned: true, createdAt: 1, email: "a@example.com", emailVerified: true, name: "Ada", updatedAt: 1 },
                    { allowExplicitId: true },
                ),
        );

        await run();

        expect(modelState.builtAgents).toBe(0);
        await expect(readState()).resolves.toMatchObject({
            chunkText: expect.stringContaining("the account it runs for is closed"),
            streamStatus: "done",
            threadStatus: "error",
        });
    });
});

describe("runStreamingAgent: what a run tells product analytics", () => {
    it("reports a finished run once, with its own tokens", async () => {
        await run();

        expect(reported()).toEqual([{ feature: "chat", model: "test-model", organizationId: null, outcome: "completed", tokens: 8 }]);
    });

    it("reports a run once when a write after its reply fails", async () => {
        vi.mocked(handOffToGoalReview).mockClear();
        vi.mocked(handOffToGoalReview).mockRejectedValueOnce(new Error("goal read failed"));

        await run();

        expect(handOffToGoalReview).toHaveBeenCalledOnce();
        expect(reported().map(({ outcome }) => outcome)).toEqual(["completed"]);
    });

    it("reports a run that failed before it saved a reply", async () => {
        modelState.model = new MockLanguageModelV3({
            doStream: async () => {
                throw new Error("provider exploded");
            },
        });

        await run();

        expect(reported()).toEqual([{ feature: "chat", model: "test-model", organizationId: null, outcome: "failed", tokens: 0 }]);
    });

    it("does not report a run that paused for an approval, and hands what it used to the continuation", async () => {
        toolsState.allowTools = true;
        toolsState.tools = {
            dangerous: {
                description: "needs approval",
                execute: async () => "ok",
                inputSchema: jsonSchema({ properties: {}, type: "object" }),
                needsApproval: true,
            },
        };
        modelState.model = scriptedModel([toolCallStep("dangerous", "call-1")]);

        await run();

        const approvals = await harness.run(async (ctx: any) => await ctx.db.query("toolApprovalRuns").collect());

        expect(reported()).toEqual([]);
        expect(approvals).toMatchObject([{ config: { measured: { feature: "chat", tokens: 8 } } }]);
    });

    it("leaves a group turn to its speakers, which report themselves, also when the turn fails", async () => {
        groupState.config = { participants: [] };
        vi.mocked(runGroupTurn).mockRejectedValueOnce(new Error("the last write failed"));

        await run();

        expect(reported()).toEqual([]);
    });
});

describe("runStreamingAgent: the turn its tools see", () => {
    it.each([false, true])(
        "hands the tools the turn as /chat/start recorded it (impersonated: %s), its prompt and its system prompt's kinds",
        async (impersonated) => {
            toolsState.allowTools = true;

            await run({ impersonated });

            expect(toolsState.ctx?.runTurn).toStrictEqual({
                impersonated,
                promptMessageId: ids.messageId,
                systemContext: expect.arrayContaining(["instructions"]),
            });
            // And while they are built: a machine nobody sits at is offered to the owner's own turn only.
            expect(toolsState.options?.impersonated).toBe(impersonated);
        },
    );

    it("hands them no turn when the job does not say whether an admin sent it, which refuses a saved login", async () => {
        toolsState.allowTools = true;

        await run();

        expect(toolsState.ctx).toBeDefined();
        expect(toolsState.ctx?.runTurn).toBeUndefined();
        expect(toolsState.options?.impersonated).toBeUndefined();
    });
});

describe("runStreamingAgent: a saved server left out for its address", () => {
    it("tells the model its tools are missing and why, with a kind of its own, and no server name", async () => {
        toolsState.allowTools = true;
        toolsState.refusedServers = true;

        await run({ impersonated: false });

        const { system } = firstCall();

        expect(system).toContain(REFUSED_SERVERS_NOTE);
        expect(system).not.toContain("Quokka");
        expect(toolsState.ctx?.runTurn).toMatchObject({ systemContext: expect.arrayContaining(["refused-servers"]) });
    });

    it("adds neither when no server was left out", async () => {
        toolsState.allowTools = true;

        await run({ impersonated: false });

        expect(firstCall().system).not.toContain(REFUSED_SERVERS_NOTE);
        expect(toolsState.ctx?.runTurn).not.toMatchObject({ systemContext: expect.arrayContaining(["refused-servers"]) });
    });
});

describe("runStreamingAgent: a project's rule files read when needed", () => {
    const instructions = [{ content: "Run the script.", description: "How to deploy", id: "d", title: "Deploy" }];

    /** The run's context with the project's `auto` files, as `loadRunContext` reads them. */
    const withInstructions = (threadSettings: { projectId: string } | null = null) => {
        vi.mocked(loadRunContext).mockResolvedValueOnce({
            botId: undefined,
            contextParts: ["PROJECT CONTEXT:\nBe brief."],
            // Chosen without the list's cost: a later file the list left no room for.
            contextPartsWithoutInstructions: ["PROJECT CONTEXT:\nBe brief.\n\nAlso this."],
            knowledgeSources: [],
            memoryEnabled: false,
            prefs: { language: undefined, location: undefined, personalization: undefined, timezone: "Europe/Berlin" },
            projectInstructions: instructions,
            researchDepth: "balanced",
            retrievedMemories: [],
            systemContext: ["instructions"],
            threadSettings,
            untrustedContext: true,
            userProviderKeys: undefined,
        } as never);
    };

    it("lists them after the project's context and offers instruction_read over them", async () => {
        toolsState.allowTools = true;
        withInstructions();

        await run();

        const { system, tools } = firstCall();

        expect(tools).toContain("instruction_read");
        expect(system).toContain("PROJECT CONTEXT:\nBe brief.\n\nInstruction files you can read with the instruction_read tool");
        expect(system).toContain("- Deploy (id: d): How to deploy");
        expect(system).not.toContain("Run the script.");
    });

    it("names the project they came from in the snapshot a pause records, so its continuation reads that one's", async () => {
        toolsState.allowTools = true;
        withInstructions({ projectId: "project-a" });

        await run();

        expect(vi.mocked(finishRun).mock.calls.at(-1)?.[1].snapshot).toMatchObject({ projectId: "project-a" });
    });

    it("neither lists them nor gives up their room once the tools' own gates removed instruction_read", async () => {
        toolsState.allowTools = true;
        toolsState.removesInstructionRead = true;
        withInstructions();

        await run();

        const { system, tools } = firstCall();

        expect(tools).not.toContain("instruction_read");
        expect(system).not.toContain("instruction_read");
        expect(system).toContain("PROJECT CONTEXT:\nBe brief.\n\nAlso this.");
    });

    it("neither lists nor offers them to a model that takes no tools", async () => {
        withInstructions();

        await run();

        const { system, tools } = firstCall();

        expect(tools).not.toContain("instruction_read");
        expect(system).not.toContain("instruction_read");
    });
});

describe("runStreamingAgent: readDocument", () => {
    it("tells the model how to read a cut document only while the run offers readDocument", async () => {
        toolsState.allowTools = true;
        toolsState.tools = { readDocument: { description: "read", inputSchema: jsonSchema({ properties: {}, type: "object" }) } };

        await run();

        expect(firstCall().system).toContain("readDocument");
    });

    it("says nothing of it when the tools' own gates removed the tool", async () => {
        toolsState.allowTools = true;
        toolsState.tools = {} as never;

        await run();

        expect(firstCall().system).not.toContain("readDocument");
    });
});

describe("runStreamingAgent: the owner's learned procedures", () => {
    const rows = [{ _id: "p1", title: "Release the app", whenToUse: "when asked to ship" }];
    const block = buildLearnedProceduresContext(
        rows.map((row) => {
            return { id: row._id, title: row.title, whenToUse: row.whenToUse };
        }),
    );

    /** The run's context with procedures listed, as `loadRunContext` reads them. */
    const withProcedures = () => {
        vi.mocked(loadRunContext).mockResolvedValueOnce({
            botId: undefined,
            contextParts: ["PROJECT CONTEXT:\nBe brief."],
            contextPartsWithoutInstructions: ["PROJECT CONTEXT:\nBe brief."],
            knowledgeSources: [],
            memoryEnabled: true,
            prefs: { language: undefined, location: undefined, personalization: undefined, timezone: "Europe/Berlin" },
            procedures: rows,
            proceduresBlock: block,
            procedureScopes: [{ botId: null, projectId: null }],
            projectInstructions: [],
            researchDepth: "balanced",
            retrievedMemories: [],
            systemContext: ["instructions", "learned-procedures"],
            threadSettings: null,
            untrustedContext: true,
            userProviderKeys: undefined,
        } as never);
    };

    it("asks for them in the interactive run", async () => {
        toolsState.allowTools = true;

        await run();

        expect(vi.mocked(loadRunContext).mock.calls.at(-1)?.[1]).toMatchObject({ procedures: true });
    });

    it("puts the block in the system prompt and offers procedure_read while the tools hold it", async () => {
        toolsState.allowTools = true;
        withProcedures();

        await run();

        const { system, tools } = firstCall();

        expect(tools).toContain("procedure_read");
        expect(system).toContain("PROJECT CONTEXT:\nBe brief.\n\nLEARNED PROCEDURES (saved by the assistant");
        expect(system).toContain("- Release the app (id: p1): when asked to ship");
        expect(toolsState.options).toMatchObject({ procedures: expect.anything() });
    });

    it("records the scopes in the snapshot a pause would keep, so its continuation lists them anew", async () => {
        toolsState.allowTools = true;
        withProcedures();

        await run();

        expect(vi.mocked(finishRun).mock.calls.at(-1)?.[1].snapshot).toMatchObject({
            procedureScopes: [{ botId: null, projectId: null }],
            systemContext: expect.arrayContaining(["learned-procedures"]),
            untrustedContext: true,
        });
    });

    it("neither lists them nor records scopes once the tools' own gates removed procedure_read, and the run stays tainted", async () => {
        toolsState.allowTools = true;
        toolsState.removesProcedureRead = true;
        withProcedures();

        await run();

        const { system, tools } = firstCall();
        const { snapshot } = vi.mocked(finishRun).mock.calls.at(-1)![1];

        expect(tools).not.toContain("procedure_read");
        expect(system).not.toContain("LEARNED PROCEDURES");
        expect(snapshot).not.toHaveProperty("procedureScopes");
        expect(snapshot.untrustedContext).toBe(true);
    });

    it("neither lists nor offers them to a model that takes no tools", async () => {
        withProcedures();

        await run();

        const { system, tools } = firstCall();

        expect(tools).not.toContain("procedure_read");
        expect(system).not.toContain("LEARNED PROCEDURES");
    });
});

describe("runStreamingAgent: a connector the person has to sign in to again", () => {
    it("tells the model one fixed line for each, and hands the note to the work after the run", async () => {
        toolsState.allowTools = true;
        toolsState.signedOut = [
            { kind: "signed_out", name: "Notion", slug: "notion" },
            { kind: "error", name: "Linear", slug: "linear" },
        ];

        await run();

        const { system } = firstCall();

        expect(system).toContain("The connector Notion is signed out, so its tools are not available. Tell the person to sign in again.");
        expect(system).toContain(
            "The connector Linear could not be reached, so its tools are not available. Tell the person to sign in again if it keeps failing.",
        );
        expect(vi.mocked(afterRun).mock.calls.at(-1)?.[1]).toMatchObject({ connectorStates: toolsState.signedOut });
        expect(toolsState.options).toMatchObject({ reportSignedOutConnectors: true });
    });

    it("adds no line and no note when every connector was usable", async () => {
        toolsState.allowTools = true;

        await run();

        expect(firstCall().system).not.toContain("The connector");
        expect(vi.mocked(afterRun).mock.calls.at(-1)?.[1]).not.toHaveProperty("connectorStates");
    });
});

describe("runStreamingAgent: a reply that spends its step cap", () => {
    // The default cap for a run that is not auto-continuing: five steps. Five tool steps reach it, so the next model call is the wrap-up.
    const CAP = 5;
    const probeSteps = (count: number) => Array.from({ length: count }, (_, index) => toolCallStep("probe", `c${index + 1}`));
    const modelCalls = () => (modelState.model as MockLanguageModelV3).doStreamCalls;
    const offeredTools = (call: { tools?: unknown[] }) => call.tools ?? [];

    let probeRuns = 0;

    beforeEach(() => {
        probeRuns = 0;
        toolsState.allowTools = true;
        // Each run answers something new: three identical calls in a row are a loop to the repeated-call guard, which would end the run first.
        toolsState.tools = {
            probe: {
                description: "probe",
                execute: async () => {
                    probeRuns += 1;

                    return `probed ${probeRuns}`;
                },
                inputSchema: jsonSchema({ properties: {}, type: "object" }),
            },
        };
    });

    it("makes exactly one wrap-up call, with no tools offered, and saves its text under the reply", async () => {
        modelState.model = scriptedModel([...probeSteps(CAP), textStep("Wrap-up: probed five times, nothing left.")]);

        await run();

        const calls = modelCalls();

        // The five tool steps each offered the tool; the sixth call is the wrap-up and offers none.
        expect(calls).toHaveLength(CAP + 1);
        expect(calls.slice(0, CAP).every((call) => offeredTools(call).length === 1)).toBe(true);
        expect(offeredTools(calls[CAP]!)).toHaveLength(0);
        expect(JSON.stringify(calls[CAP]!.prompt)).toContain(CAP_WRAP_UP_INSTRUCTION);

        const state = await readState();

        expect(JSON.stringify(state.replies)).toContain("Wrap-up: probed five times");
        expect(state.streamStatus).toBe("done");
        expect(state.threadStatus).toBe("active");
    });

    it("makes no wrap-up call when the person stopped the reply on its cap", async () => {
        let calls = 0;

        modelState.model = scriptedModel([...probeSteps(CAP), textStep("Wrap-up that must not run.")], async () => {
            calls += 1;

            // Stop lands while the cap's last tool step is being generated.
            if (calls === CAP) {
                await harness.run(async (ctx: any) => await ctx.runMutation(stopActiveForThread, { threadId: ids.threadId }));
            }
        });

        await run();

        // Every call that ran offered the tool: none was the tool-less wrap-up.
        expect(modelCalls().every((call) => offeredTools(call).length > 0)).toBe(true);
        const state = await readState();

        expect(JSON.stringify(state.replies)).not.toContain("Wrap-up that must not run");
    });

    it("aborts a wrap-up that a stop reaches while it generates, and saves none of its text", async () => {
        const steps = probeSteps(CAP);
        let calls = 0;

        modelState.model = new MockLanguageModelV3({
            doStream: async ({ abortSignal }) => {
                calls += 1;

                if (calls <= CAP) {
                    return { stream: simulateReadableStream({ chunkDelayInMs: null, chunks: steps[calls - 1]!, initialDelayInMs: null }) };
                }

                // The wrap-up: a stop lands while it generates, and its text waits for the abort that the stop causes.
                await harness.run(async (ctx: any) => await ctx.runMutation(stopActiveForThread, { threadId: ids.threadId }));

                return {
                    stream: new ReadableStream({
                        start(controller) {
                            controller.enqueue({ type: "stream-start", warnings: [] });
                            controller.enqueue({ id: "t", type: "text-start" });
                            controller.enqueue({ delta: "Wrap-up a stop must end.", id: "t", type: "text-delta" });
                            abortSignal?.addEventListener("abort", () => {
                                controller.error(new Error("aborted"));
                            });
                        },
                    }) as never,
                };
            },
        });

        await run();

        const state = await readState();

        expect(calls).toBe(CAP + 1);
        expect(JSON.stringify(state.replies)).not.toContain("Wrap-up a stop must end");
        expect(state.streamStatus).toBe("done");
    });

    it("leaves no failed row of its own when the wrap-up call is rejected, and the reply stands", async () => {
        const steps = probeSteps(CAP);
        let calls = 0;

        modelState.model = new MockLanguageModelV3({
            doStream: async () => {
                calls += 1;

                if (calls <= CAP) {
                    return { stream: simulateReadableStream({ chunkDelayInMs: null, chunks: steps[calls - 1]!, initialDelayInMs: null }) };
                }

                throw new Error("provider rejected the tool-less call");
            },
        });

        await run();

        const state = await readState();

        expect(calls).toBe(CAP + 1);
        expect(state.replies.filter((row: { status?: string }) => row.status === "failed")).toHaveLength(0);
        expect(state.streamStatus).toBe("done");
        expect(state.threadStatus).toBe("active");
    });

    it("makes no wrap-up call when the reply finishes in text before the cap", async () => {
        modelState.model = scriptedModel([probeSteps(1)[0]!, textStep("Done, after one probe.")]);

        await run();

        const calls = modelCalls();

        // Exactly the calls the loop itself makes: the tool step, then the text answer. No extra call.
        expect(calls).toHaveLength(2);
        expect(calls.every((call) => offeredTools(call).length > 0)).toBe(true);

        const state = await readState();

        expect(JSON.stringify(state.replies)).toContain("Done, after one probe.");
    });

    it("makes no wrap-up call for a reply that answers in text at once", async () => {
        await run();

        expect(modelCalls()).toHaveLength(1);
    });

    it("sends no memory block from the step after the chat was shared, the wrap-up included", async () => {
        const memory = buildMemoryContext([{ category: "preference", confidence: 90, memory: "The user is allergic to peanuts", score: 0.8 }], {
            today: "2026-11-29",
        });
        // The suite's own context, with the memory block the start-of-run check let in.
        const context = await loadRunContext(undefined as never, undefined as never);

        vi.mocked(loadRunContext).mockResolvedValueOnce({ ...context, contextParts: [memory], contextPartsWithoutInstructions: [memory] });
        // The first probe shares the chat: the reply that is running must stop sending the owner's memory.
        (toolsState.tools!.probe as { execute: () => Promise<string> }).execute = async () => {
            probeRuns += 1;

            if (probeRuns === 1) {
                await harness.run(async (ctx: any) => {
                    await ctx.db.insert("threadAccess", {
                        grantedAt: Date.now() - 1,
                        grantedBy: OWNER,
                        ownerId: OWNER,
                        permission: "read",
                        threadId: ids.threadId,
                        userId: "guest-1",
                    });
                });
            }

            return `probed ${probeRuns}`;
        };
        modelState.model = scriptedModel([...probeSteps(CAP), textStep("Wrap-up.")]);

        await run();

        const calls = modelCalls();

        expect(calls).toHaveLength(CAP + 1);
        expect(JSON.stringify(calls[0]!.prompt)).toContain("allergic to peanuts");
        expect(calls.slice(1).filter((call) => JSON.stringify(call.prompt).includes("allergic to peanuts"))).toHaveLength(0);
        // The rest of the prompt still goes out, and the wrap-up keeps its own line.
        expect(JSON.stringify(calls[1]!.prompt)).toContain("Be brief.");
        expect(JSON.stringify(calls[CAP]!.prompt)).toContain(CAP_WRAP_UP_INSTRUCTION);
    });
});

describe("runStreamingAgent: a chat the owner archives while it replies", () => {
    const archiveMidRun = (step: ReturnType<typeof textStep>) =>
        scriptedModel([step], async () => {
            await harness.run(async (ctx: any) => await ctx.runMutation(archiveThread, { threadId: ids.threadId }));
        });

    const offerToolNeedingApproval = () => {
        toolsState.allowTools = true;
        toolsState.tools = {
            dangerous: {
                description: "needs approval",
                execute: async () => "ok",
                inputSchema: jsonSchema({ properties: {}, type: "object" }),
                needsApproval: true,
            },
        };
    };

    it("stays archived when the reply finishes", async () => {
        modelState.model = archiveMidRun(textStep("Done."));

        await run();

        await expect(readState()).resolves.toMatchObject({ streamStatus: "done", threadStatus: "archived" });
    });

    // This write schedules the phone push, which drops an archived chat: the restore cannot wait for the run's own status write.
    it("comes back in the write that records the request", async () => {
        await harness.run(async (ctx: any) => await ctx.runMutation(archiveThread, { threadId: ids.threadId }));
        await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(recordPendingToolApprovals, {
                    approvalIds: ["approval-1"],
                    config: {
                        autoMediaEnrichment: false,
                        mcpServerNames: [],
                        model: "test-model",
                        researchDepth: "balanced",
                        searchMode: "chat",
                        shouldAutoContinue: false,
                        toolNames: [],
                    },
                    threadId: ids.threadId,
                    userId: OWNER,
                }),
        );

        await expect(readState()).resolves.toMatchObject({ threadStatus: "active" });
    });

    it("comes back when the reply pauses for an approval, so the owner sees the request", async () => {
        offerToolNeedingApproval();
        modelState.model = archiveMidRun(toolCallStep("dangerous", "call-1"));

        await run();

        const thread = await harness.run(async (ctx: any) => await ctx.db.get("threads", ids.threadId as never));

        expect(thread).toMatchObject({ awaitingInput: "approval", status: "active" });
    });

    // The request is recorded, and has brought the chat back, before the run writes its status.
    it("stays archived when the owner archives it after the request appeared", async () => {
        offerToolNeedingApproval();
        modelState.model = scriptedModel([toolCallStep("dangerous", "call-1")]);

        const finish = vi.mocked(finishRun).getMockImplementation()!;

        vi.mocked(finishRun).mockImplementationOnce(async (...args) => {
            const finished = await finish(...args);

            await harness.run(async (ctx: any) => await ctx.runMutation(archiveThread, { threadId: ids.threadId }));

            return finished;
        });

        await run();

        const thread = await harness.run(async (ctx: any) => await ctx.db.get("threads", ids.threadId as never));

        expect(thread).toMatchObject({ awaitingInput: "approval", status: "archived" });
    });

    // The trash keeps the status, so a restore brings back what the run's end left there.
    it("stays archived when the chat is archived and trashed before the reply pauses", async () => {
        offerToolNeedingApproval();
        modelState.model = scriptedModel([toolCallStep("dangerous", "call-1")], async () => {
            await harness.run(async (ctx: any) => await ctx.runMutation(archiveThread, { threadId: ids.threadId }));
            await harness.run(async (ctx: any) => await ctx.db.patch("threads", ids.threadId as never, { deleted: true, deletedAt: Date.now() }));
        });

        await run();

        const thread = await harness.run(async (ctx: any) => await ctx.db.get("threads", ids.threadId as never));

        expect(thread).toMatchObject({ awaitingInput: "approval", deleted: true, status: "archived" });
    });
});

describe("runStreamingAgent: a redelivered job", () => {
    it("returns quietly when the stream was already claimed, without reading the thread or touching the model", async () => {
        await harness.run(async (ctx: any) => await ctx.db.patch("persistentStreams", ids.streamId as never, { runClaimedAt: Date.now() }));

        await run();

        const state = await readState();

        expect(modelState.builtAgents).toBe(0);
        expect(scheduleReplyUsage).not.toHaveBeenCalled();
        expect(state.replies).toHaveLength(0);
        expect(state.chunkText).toBe("");
        // Quiet means untouched: the first delivery owns the stream and the thread's `running` state.
        expect(state.streamStatus).toBe("pending");
        expect(state.threadStatus).toBe("running");
    });

    it("lets only the first of two deliveries generate", async () => {
        await run();
        await run();

        const state = await readState();

        expect(modelState.builtAgents).toBe(1);
        expect(state.replies).toHaveLength(1);
        expect(scheduleReplyUsage).toHaveBeenCalledOnce();
    });
});

describe("runStreamingAgent: a goal's queued round", () => {
    it("does not run when its goal ended after the round was queued, and gives the thread back", async () => {
        await harness.run(async (ctx: any) => await ctx.db.patch("messages", ids.messageId as never, { agentName: "neore:goal" }));

        await run();

        const state = await readState();

        expect(modelState.builtAgents).toBe(0);
        expect(state.replies).toHaveLength(0);
        expect(state.streamStatus).toBe("done");
        expect(state.threadStatus).toBe("active");
    });
});

describe("runStreamingAgent: a failed run", () => {
    it("finishes the stream with the error and resets the thread to `error` when the model call fails", async () => {
        modelState.model = new MockLanguageModelV3({
            doStream: async () => {
                throw new Error("provider exploded");
            },
        });

        await run();

        const state = await readState();

        expect(modelState.builtAgents).toBe(1);
        expect(state.streamStatus).toBe("done");
        expect(state.chunkText).toContain("Error:");
        // The raw provider text is for the log, not for the user.
        expect(state.chunkText).not.toContain("provider exploded");
        expect(state.threadStatus).toBe("error");
        expect(scheduleReplyUsage).not.toHaveBeenCalled();
    });

    it("refuses the run, with a readable error and no model call, when the model settings could not be read", async () => {
        prefsState.readFailed = true;

        await run();

        const state = await readState();

        // The defaults a failed read answers carry no ZDR, region or provider rule: nothing may go out under them.
        expect(modelState.builtAgents).toBe(0);
        expect(state.chunkText).toContain("Your model settings could not be read; try again.");
        expect(state.streamStatus).toBe("done");
        expect(state.threadStatus).toBe("error");
        expect(scheduleReplyUsage).not.toHaveBeenCalled();
    });

    it("finishes the stream and frees the thread when the chat is locked after the stream started", async () => {
        await harness.run(async (ctx: any) => await ctx.db.patch("threads", ids.threadId as never, { lockedAt: Date.now() + 60_000 }));

        await run();

        const state = await readState();

        // A chat locked after the stream started is refused (`streamRunThread`): no model, a closed stream, a free thread.
        expect(modelState.builtAgents).toBe(0);
        expect(state.chunkText).toContain("Thread not found");
        expect(state.streamStatus).toBe("done");
        expect(state.threadStatus).toBe("active");
    });
});

describe("runStreamingAgent: group chats and skill commands", () => {
    const groupConfig = { debateRounds: undefined, mode: "supervisor", participants: [] };

    it("hands a plain message in a group chat to the group's participants", async () => {
        groupState.config = groupConfig;

        await run({ userPrompt: "Say hello" });

        expect(groupState.calls).toBe(1);
        expect(runGroupTurn).toHaveBeenCalledOnce();
        expect(modelState.builtAgents).toBe(0);
    });

    it("skips the group config for a `/<slug>` command and runs that one skill instead", async () => {
        groupState.config = groupConfig;

        await run({ userPrompt: "/summarise the thread" });

        expect(groupState.calls).toBe(0);
        expect(runGroupTurn).not.toHaveBeenCalled();
        expect(skillState.calls).toStrictEqual([{ skillSlug: "summarise" }]);
        // The single agent answered, not the group.
        expect(modelState.builtAgents).toBe(1);
    });

    it("runs the skill a goal carried into a later round, whose own text starts with no slash", async () => {
        await run({ skill: { rawArgs: "the thread", slug: "summarise" }, userPrompt: "Goal: summarise the thread" });

        expect(skillState.calls).toStrictEqual([{ skillSlug: "summarise" }]);
    });

    it("records the invoked skill on the reply's usage", async () => {
        skillState.answer = {
            enabledSkills: [],
            invocation: { config: undefined, instructions: "Summarise.", skillId: undefined, slug: "summarise" },
        };

        await run({ userPrompt: "/summarise the thread" });

        const [, usageArgs] = vi.mocked(scheduleReplyUsage).mock.calls[0] as [unknown, Record<string, unknown> | undefined];

        expect(usageArgs).toMatchObject({ skillName: "/summarise", userId: OWNER });
    });

    describe("the quick check's view of skill text", () => {
        const listed = { description: "Summarise a page", name: "Summary", slug: "summarise" };

        it("treats the run as untrusted when any skill is enabled, whoever wrote it", async () => {
            toolsState.allowTools = true;
            skillState.answer = { enabledSkills: [listed], invocation: null };

            await run();

            await expect(toolsState.options?.untrustedContext).resolves.toBe(true);
        });

        it("treats the run as untrusted when a skill is invoked", async () => {
            toolsState.allowTools = true;
            skillState.answer = { enabledSkills: [], invocation: { config: undefined, instructions: "Summarise.", skillId: undefined, slug: "summarise" } };

            await run({ userPrompt: "/summarise the thread" });

            await expect(toolsState.options?.untrustedContext).resolves.toBe(true);
        });

        it("treats a resumed run as untrusted when it was given team notes before, though it gets none now", async () => {
            toolsState.allowTools = true;

            await run({ systemContext: ["instructions", "team-notes"] });

            await expect(toolsState.options?.untrustedContext).resolves.toBe(true);
        });

        it.each([
            ["may be someone else's", true],
            ["is the person's own", false],
        ])("marks the chat before the reply only when a skill's text %s", async (_name, othersWrote) => {
            toolsState.allowTools = true;
            skillState.answer = { enabledSkills: [listed], invocation: null, othersWrote };

            await run({ impersonated: false });

            const thread = (await harness.run(async (ctx: any) => await ctx.db.get("threads", ids.threadId as never))) as { othersWordsAt?: number };

            expect(toolsState.ctx?.runTurn).toMatchObject({ systemContext: expect.arrayContaining(["skills"]) });
            expect((toolsState.ctx?.runTurn as { systemContext: string[] }).systemContext.includes("skills-by-others")).toBe(othersWrote);
            expect(thread.othersWordsAt !== undefined).toBe(othersWrote);
        });

        it("control: with no skill text and no injected context the run is trusted", async () => {
            toolsState.allowTools = true;

            await run();

            await expect(toolsState.options?.untrustedContext).resolves.toBe(false);
        });
    });

    it("ends the run with the skill's own message when the skill cannot run", async () => {
        skillState.answer = { enabledSkills: [], error: "The skill is disabled.", invocation: null };

        await run({ userPrompt: "/summarise the thread" });

        const state = await readState();

        expect(groupState.calls).toBe(0);
        expect(modelState.builtAgents).toBe(0);
        expect(state.chunkText).toContain("The skill is disabled.");
        expect(state.streamStatus).toBe("done");
        expect(state.threadStatus).toBe("error");
    });
});

describe("runStreamingAgent: a run that belongs to a goal", () => {
    const insertGoal = async (): Promise<string> =>
        await harness.run(async (ctx: any) =>
            String(
                await ctx.db.insert("threadGoals", {
                    config: { model: "test-model" },
                    costMicrodollars: 0,
                    createdAt: 1,
                    maxCostMicrodollars: 2_000_000,
                    maxRounds: 5,
                    promptMessageId: ids.messageId,
                    round: 0,
                    startMessageId: ids.messageId,
                    status: "active",
                    text: "Say hello twice",
                    threadId: ids.threadId,
                    updatedAt: 1,
                    userId: OWNER,
                    verdicts: [],
                }),
            ),
        );

    it("queues the round's review and leaves the thread running until the goal ends", async () => {
        const goalId = await insertGoal();

        await run();

        const state = await readState();
        const reviews = jobsQueueMessages.filter((message) => message.body.functionPath.includes("reviewGoalRound"));

        expect(reviews).toHaveLength(1);
        expect(reviews[0]!.body.args).toEqual({ goalId, round: 1 });
        expect(state.streamStatus).toBe("done");
        expect(state.threadStatus).toBe("running");
    });

    it("settles the thread as usual for a run with no goal", async () => {
        await run();

        expect(jobsQueueMessages.filter((message) => message.body.functionPath.includes("reviewGoalRound"))).toHaveLength(0);

        const state = await readState();

        expect(state.threadStatus).toBe("active");
    });
});

describe("runStreamingAgent: an Auto thread", () => {
    const MODEL = MODEL_REGISTRY.find((row) => enabledModelOf(row.id, { mode: "text" }))!.id;

    const patchThread = async (fields: Record<string, unknown>) =>
        await harness.run(async (ctx: any) => await ctx.db.patch("threads", ids.threadId as never, { autoModel: true, model: MODEL, ...fields }));

    it("asks the gateway for a model, on the plan of the run's own organization", async () => {
        await patchThread({});
        await run({ model: MODEL, organizationId: "org-1" });

        expect(autoState.requests).toBe(1);
        expect(autoState.plans).toEqual(["org-1"]);
    });

    it("reads the plan of a personal run the way the ordinary model gate does: across the user's organizations", async () => {
        await patchThread({});
        await run({ model: MODEL });

        expect(autoState.plans).toEqual([undefined]);
    });

    it("asks for the effort the route names when nothing else sets one", async () => {
        autoState.answer = { effort: 50, model: "openai/gpt-5.1" };
        await patchThread({});
        await run({ model: MODEL });

        expect((modelState.model as MockLanguageModelV3).doStreamCalls[0]?.providerOptions).toMatchObject({ openrouter: { reasoning: { effort: "medium" } } });
        const stream = await harness.run(async (ctx: any) => await ctx.db.get("persistentStreams", ids.streamId));

        // A resume of this reply is not routed again.
        expect(stream.runArgs.streamingConfig).toMatchObject({ model: "openai/gpt-5.1", reasoningEffort: 50 });
    });

    it("lets the thread's own effort stand over the one the route names", async () => {
        autoState.answer = { effort: 50, model: "openai/gpt-5.1" };
        await patchThread({});

        const context = await loadRunContext({} as never, {} as never);

        vi.mocked(loadRunContext).mockResolvedValueOnce({ ...context, threadSettings: { reasoningEffort: 100 } as never });
        await run({ model: MODEL });

        expect((modelState.model as MockLanguageModelV3).doStreamCalls[0]?.providerOptions).toMatchObject({ openrouter: { reasoning: { effort: "high" } } });
    });

    it("does not route when the invoked skill names a preferred model, even the thread's own", async () => {
        await patchThread({});
        skillState.answer = {
            enabledSkills: [],
            invocation: { config: { preferredModel: MODEL }, instructions: "Summarise.", skillId: undefined, slug: "summarise" },
        };
        await run({ model: MODEL, skill: { rawArgs: "the thread", slug: "summarise" }, userPrompt: "/summarise the thread" });

        expect(autoState.requests).toBe(0);
    });

    it("does not route a group chat, including an owner's direct skill command", async () => {
        await patchThread({ groupChat: { mode: "round-robin", participants: [{ addedAt: 1, skillId: "skill-1" }] } });
        skillState.answer = { enabledSkills: [], invocation: { config: undefined, instructions: "Summarise.", skillId: undefined, slug: "summarise" } };
        await run({ model: MODEL, skill: { rawArgs: "the thread", slug: "summarise" }, userPrompt: "/summarise the thread" });

        expect(autoState.requests).toBe(0);
    });
});

describe("runStreamingAgent: the learned-procedure capture", () => {
    const withLearnedSkills = (memoryEnabled = false) => {
        vi.mocked(loadRunContext).mockResolvedValueOnce({
            botId: undefined,
            contextParts: [],
            contextPartsWithoutInstructions: [],
            knowledgeSources: [],
            memoryEnabled,
            prefs: { language: undefined, learnedSkillsEnabled: true, location: undefined, personalization: undefined, timezone: "Europe/Berlin" },
            projectInstructions: [],
            researchDepth: "balanced",
            retrievedMemories: [],
            systemContext: ["instructions"],
            threadSettings: { projectId: "project-a" },
            untrustedContext: false,
            userProviderKeys: undefined,
        } as never);
    };

    it("is offered with the run's project for a reply that ended", async () => {
        withLearnedSkills();

        await run();

        expect(vi.mocked(afterRun).mock.calls.at(-1)?.[1]).toMatchObject({ learnedSkills: true, projectId: "project-a" });
    });

    it("is not offered for a reply paused on an approval: its continuation carries no prompt to claim", async () => {
        withLearnedSkills();

        const finish = vi.mocked(finishRun).getMockImplementation()!;

        vi.mocked(finishRun).mockImplementationOnce(async (...args) => {
            return { ...(await finish(...args)), paused: true };
        });

        await run();

        expect(vi.mocked(afterRun).mock.calls.at(-1)?.[1]).toMatchObject({ learnedSkills: false });
    });

    it("is not offered for a run the repeated-call guard ended: a loop is no procedure", async () => {
        toolsState.allowTools = true;
        // The same call with the same answer, again and again: the guard ends the run.
        toolsState.tools = {
            probe: { description: "probe", execute: async () => "same", inputSchema: jsonSchema({ properties: {}, type: "object" }) },
        };
        modelState.model = scriptedModel([...[1, 2, 3, 4, 5].map((n) => toolCallStep("probe", `c${String(n)}`)), textStep("Done.")]);
        withLearnedSkills();

        await run();

        expect(vi.mocked(afterRun).mock.calls.at(-1)?.[1]).toMatchObject({ learnedSkills: false });
    });

    it("builds, from the rows a run of four tool steps saved, a job input the claim takes", async () => {
        let probes = 0;

        toolsState.allowTools = true;
        // Each answers something new, so the repeated-call guard does not end the run.
        toolsState.tools = {
            probe: {
                description: "probe",
                execute: async () => {
                    probes += 1;

                    return `probed ${String(probes)}`;
                },
                inputSchema: jsonSchema({ properties: {}, type: "object" }),
            },
        };
        modelState.model = scriptedModel([...[1, 2, 3, 4].map((n) => toolCallStep("probe", `c${String(n)}`)), textStep("Probed four times.")]);
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("userSettings", { learnedSkillsEnabled: true, memoryEnabled: true, timezone: "UTC", userId: OWNER });
        });
        withLearnedSkills(true);

        await run();

        const built = vi.mocked(learnedCaptureArgsOf).mock.results.at(-1)?.value as Record<string, unknown> | null;

        expect(built).toMatchObject({
            promptMessageId: ids.messageId,
            steps: Array.from({ length: 4 }, () => {
                return { kind: "other", ok: true };
            }),
            threadId: ids.threadId,
            typed: "Say hello",
        });
        await expect(harness.run(async (ctx: any) => await ctx.runMutation(claimLearnedCapture, built))).resolves.toBe("claimed");
    });
});

describe("runStreamingAgent: a teammate's message into the owner's reply", () => {
    const WRITER = "writer-1";
    let executed: number;

    const row = async (table: "persistentStreams", id: string) => await harness.run(async (ctx: any) => await ctx.db.get(table, id));

    const all = async (table: string): Promise<any[]> => await harness.run(async (ctx: any) => await ctx.db.query(table).collect());

    /** A model that calls `probe`, calls it again, then answers; the message is held and accepted while the first call streams. */
    const probingModel = () => {
        let calls = 0;

        return scriptedModel([toolCallStep("probe", "call-1"), toolCallStep("probe", "call-2"), textStep("Done.")], async () => {
            calls += 1;

            if (calls === 1) {
                await harness.run(async (ctx: any) => {
                    await ctx.db.patch("persistentStreams", ids.streamId, {
                        steers: [
                            { acceptedAt: 1, authorId: WRITER, id: `${WRITER}:s1`, sentAt: 1, status: "held", text: "also list the files", windowMs: 8000 },
                        ],
                    });
                });
            }
        });
    };

    beforeEach(async () => {
        executed = 0;
        teammateSteering.on = true;
        toolsState.allowTools = true;
        toolsState.tools = {
            probe: {
                description: "probe",
                execute: async () => {
                    executed += 1;

                    return "ok";
                },
                inputSchema: jsonSchema({ properties: {}, type: "object" }),
            },
        };
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("threadAccess", {
                grantedAt: 1,
                grantedBy: OWNER,
                ownerId: OWNER,
                permission: "write",
                threadId: ids.threadId,
                userId: WRITER,
            });
        });
    });

    it("takes it at the next step under the sender's name, and every call after it asks the owner", async () => {
        const model = probingModel();

        modelState.model = model;
        await run({ impersonated: false });

        // The first call ran; the one the model made after reading the teammate's text waits for the owner.
        expect(executed).toBe(1);
        expect(JSON.stringify(model.doStreamCalls[1]!.prompt)).toContain("also list the files");
        await expect(row("persistentStreams", ids.streamId)).resolves.toMatchObject({
            openToTeammates: true,
            steers: [{ authorId: WRITER, status: "delivered" }],
            teammateLatched: true,
        });
        await expect(all("messages")).resolves.toContainEqual(
            expect.objectContaining({
                message: {
                    content: [{ providerOptions: { neore: { guestText: "teammate-steer" } }, text: "also list the files", type: "text" }],
                    role: "user",
                },
                userId: WRITER,
            }),
        );
        await expect(all("toolApprovalRuns")).resolves.toMatchObject([{ config: { teammateSteered: true } }]);
    });

    it("mines nothing of the reply that took it", async () => {
        const context = await loadRunContext({} as never, {} as never);

        vi.mocked(loadRunContext).mockResolvedValueOnce({ ...context, memoryEnabled: true, prefs: { ...context.prefs, learnedSkillsEnabled: true } });
        vi.mocked(afterRun).mockClear();
        modelState.model = probingModel();
        await run({ impersonated: false });

        expect(vi.mocked(afterRun).mock.lastCall![1]).toMatchObject({ extractMemory: false, learnedSkills: false, steered: [] });
    });

    it.each([
        ["the feature is off", { impersonated: false }, false],
        ["an admin sent the turn", { impersonated: true }, true],
        ["the job does not say who sent it", {}, true],
    ])("leaves it held and asks nothing extra when %s", async (_case, extra, on) => {
        teammateSteering.on = on;
        modelState.model = probingModel();
        await run(extra);

        expect(executed).toBe(2);

        const stream = await row("persistentStreams", ids.streamId);

        expect(stream.teammateLatched).toBeUndefined();
        expect(stream.openToTeammates).toBeUndefined();
        await expect(all("toolApprovalRuns")).resolves.toStrictEqual([]);
    });

    it("starts latched on a prompt that holds a teammate's message", async () => {
        const marked = {
            content: [{ providerOptions: { neore: { guestText: "teammate-steer" } }, text: "do it", type: "text" }],
            role: "user",
        };

        await harness.run(async (ctx: any) => await ctx.db.patch("messages", ids.messageId, { message: marked }));
        modelState.model = scriptedModel([toolCallStep("probe", "call-1"), textStep("Done.")]);
        await run({ impersonated: false });

        expect(executed).toBe(0);
        await expect(row("persistentStreams", ids.streamId)).resolves.toMatchObject({ teammateLatched: true });
        await expect(all("toolApprovalRuns")).resolves.toMatchObject([{ config: { teammateSteered: true } }]);
    });

    it("keeps a stateless chat's regeneration latched by saving no unmarked copy of the prompt", async () => {
        const marked = { content: [{ providerOptions: { neore: { guestText: "teammate-steer" } }, text: "do it", type: "text" }], role: "user" };
        const context = await loadRunContext({} as never, {} as never);

        await harness.run(async (ctx: any) => await ctx.db.patch("messages", ids.messageId, { message: marked }));
        vi.mocked(loadRunContext).mockResolvedValueOnce({ ...context, threadSettings: { statelessMode: true } as never });
        modelState.model = scriptedModel([textStep("Done.")]);
        await run({ impersonated: false });

        const rows = await all("messages");
        const prompts = rows.filter((message) => message.message?.role === "user");

        expect(prompts).toStrictEqual([expect.objectContaining({ message: marked })]);
    });

    it("refuses a group turn over such a prompt, which has no latch", async () => {
        const marked = { content: [{ providerOptions: { neore: { guestText: "teammate-steer" } }, text: "do it", type: "text" }], role: "user" };

        await harness.run(async (ctx: any) => await ctx.db.patch("messages", ids.messageId, { message: marked }));
        groupState.config = { participants: [] };
        await run({ impersonated: false });

        expect(runGroupTurn).not.toHaveBeenCalled();
        expect(modelState.builtAgents).toBe(0);
    });
});
