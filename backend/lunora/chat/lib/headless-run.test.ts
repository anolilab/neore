/**
 * What a headless run puts in front of the model. The agent is a stand-in whose
 * instructions come from the REAL system-prompt builder (`getSystemPrompt`),
 * exactly as `get-agent.ts` builds them, so the assertions are about the prompt
 * text a messenger sender's reply is generated from.
 */
import { MODEL_REGISTRY, requiresPaidPlan } from "@neore/ai/models";
import { getSystemPrompt } from "@neore/ai/prompts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { mappedReferences } from "../../../test/registered-api";
import type { MockRunContext } from "../../../test/mock-run-context";
import { appWrittenPrompt, typedTextOf } from "./attached-text";
import { ACCOUNT_CLOSED_MESSAGE } from "../../tasks/account";

// A reference is read as its dispatch key, which the fake ctx below switches on.
// The thread's space is not what this file tests: a personal one, so no organization's model list is read.
vi.mock("./policy-space", async (importOriginal) => {
    return {
        ...(await importOriginal<Record<string, unknown>>()),
        jobPolicySpace: async () => {
            return { organizationId: null };
        },
        // A continued chat's own organization, when a test gives it one (`seen.threadOrganization`).
        threadPolicySpace: async () => {
            return { organizationId: seen.threadOrganization };
        },
    };
});
// The memory read is spied on: what the run asks it for is the question, not what it finds.
vi.mock("./agent-run", async (importOriginal) => {
    const original = await importOriginal<typeof import("./agent-run")>();

    return {
        ...original,
        retrieveMemoryContext: async (...args: Parameters<typeof original.retrieveMemoryContext>) => {
            seen.memoryReads.push(args);

            return undefined;
        },
    };
});
vi.mock("../../_generated/api", async (importOriginal) => mappedReferences(await importOriginal(), (reference) => reference.__lunoraRef));
vi.mock("../../_generated/internal", async (importOriginal) => mappedReferences(await importOriginal(), (reference) => reference.__lunoraRef));

const seen = vi.hoisted(() => {
    return {
        backups: [] as (ReadonlyArray<string> | undefined)[],
        /** The bot's permission mode `bots_functions:getBotPermissionModeForRun` answers, and the arguments it was asked with. */
        botMode: null as "auto" | "full" | "supervised" | null,
        botModeFails: false,
        botModeReads: [] as unknown[],
        buildOptions: [] as unknown[],
        callOptions: [] as unknown[],
        created: [] as unknown[],
        failAt: undefined as "generate" | "keys" | "round" | "thread" | undefined,
        filterRules: undefined as Record<string, string[]> | undefined,
        filters: [] as unknown[],
        /** The owner has left the run's organization. */
        isClosed: false,
        /** What `getThreadPermissionMode` answers for a sub-agent's lead chat, or that it fails, and the threads it was asked for. */
        leadMode: null as "auto" | "failed" | "full" | "supervised" | null,
        leadModeReads: [] as unknown[],
        /** The arguments each memory read was made with. */
        memoryReads: [] as unknown[][],
        met: [] as boolean[],
        notMember: false,
        /** The tool assembly keeps `askUser` (an `ask` request) among the run's tools. */
        offersAskUser: false,
        /** What the organization's policy answers about models: none, a list, or that it cannot be read (`getOrganizationModelListQuery`). */
        orgList: { kind: "none" } as { allowed?: string[]; kind: "list" | "none" | "refused" },
        /** The owner holds a paid plan: `getUserRunPlanQuery` answers; unset it is an unexpected query. */
        paidPlan: false,
        prepareSteps: [] as unknown[],
        prompts: [] as unknown[],
        providerOptions: [] as unknown[],
        /** The tools' own gates removed `instruction_read`. */
        removesInstructionRead: false,
        replies: [] as string[],
        // Extra fields of the next generation's result (its prompt's order, its steps).
        result: {} as Record<string, unknown>,
        /** The reviewer's call fails: the goal is left unconfirmed. */
        reviewFails: false,
        saved: [] as unknown[][],
        system: [] as string[],
        /** The organization of the chat a run continues, which its models and its memory are judged in. */
        threadOrganization: null as string | null,
        tools: [] as string[][],
        unattended: [] as string[],
    };
});

vi.mock("./get-agent", () => {
    return {
        default: async (
            _model: string,
            options: {
                backupModelIds?: ReadonlyArray<string>;
                language?: string;
                location?: string;
                modelFilterRules?: unknown;
                personalization?: Parameters<typeof getSystemPrompt>[3];
                timezone?: string;
                tools?: Record<string, unknown>;
            },
        ) => {
            seen.tools.push(Object.keys(options.tools ?? {}));
            seen.backups.push(options.backupModelIds);
            seen.filters.push(options.modelFilterRules);

            const instructions = getSystemPrompt(options.timezone, options.location, options.language, options.personalization);
            const thread = {
                generateText: async (
                    args: { prepareStep?: (options: { messages: unknown[] }) => unknown; prompt?: unknown; providerOptions?: unknown; system?: string },
                    callOptions?: unknown,
                ) => {
                    seen.prepareSteps.push(args.prepareStep);
                    seen.prompts.push(args.prompt);
                    seen.providerOptions.push(args.providerOptions);
                    seen.callOptions.push(callOptions);

                    // "round": the first generation answers, a goal's later round fails.
                    if (seen.failAt === "generate" || (seen.failAt === "round" && seen.prompts.length > 1)) {
                        throw new Error("model call failed");
                    }

                    seen.system.push(args.system ?? instructions);

                    return { ...seen.result, savedMessages: seen.saved.shift() ?? [], text: seen.replies.shift() ?? "reply" };
                },
            };

            return {
                continueThread: async () => {
                    return { thread };
                },
                createThread: async (_ctx: unknown, args: unknown) => {
                    if (seen.failAt === "thread") {
                        throw new Error("thread creation failed");
                    }

                    seen.created.push(args);

                    return { thread, threadId: "thread-new" };
                },
                options: { instructions },
            };
        },
    };
});

vi.mock("../../usage/run-analytics", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../../usage/run-analytics")>()), reportRunEnd: vi.fn() };
});

vi.mock("../goals/review", () => {
    return {
        reviewRound: vi.fn(async () => {
            if (seen.reviewFails) {
                throw new Error("reviewer unavailable");
            }

            return { costMicrodollars: 0, met: seen.met.shift() ?? true, reason: "Add more." };
        }),
    };
});

vi.mock("./agent-tools", async () => {
    const { default: z } = await import("zod/v4");
    const { createTool } = await import("../../agent/client/create-tool");
    // A real tool, as every built-in is: it carries a `needsApproval` function, which never asks.
    const webSearch = createTool({ description: "Search the web", execute: async () => "results", inputSchema: z.object({}) });

    return {
        buildAgentTools: async (_ctx: unknown, options: { instructions?: ReadonlyArray<unknown> }) => {
            seen.buildOptions.push(options);

            // Offered as a candidate; the gates that remove it are `agent-tools.bot-selection.test.ts`'s.
            const instructionRead = (options.instructions?.length ?? 0) > 0 && !seen.removesInstructionRead ? { instruction_read: {} } : {};

            // `askUser` is kept as a request only for a run the tool assembly told it may ask.
            const permitted = options as { headlessCanAsk?: boolean; headlessMayQuestion?: boolean };
            const asks = seen.offersAskUser && permitted.headlessCanAsk === true && permitted.headlessMayQuestion === true;

            return {
                mcpClients: [],
                mcpLabels: { mcp_notes_search: { serverName: "notes", toolName: "search" } },
                mcpServerNames: ["notes"],
                // A tool the allowlist drops keeps no fingerprint in the snapshot.
                mcpToolFingerprints: { mcp_notes_other: "fp-other", mcp_notes_search: "fp-search" },
                mcpToolOrigins: { mcp_notes_other: "origin-other", mcp_notes_search: "origin-search" },
                permissionKeys: {
                    askUser: "builtin:askUser",
                    browser: "builtin:browser",
                    mcp_notes_search: "mcp:notes:search",
                    webSearch: "builtin:webSearch",
                },
                // The notes search is set to `ask`, a tool kept for a run that may pause.
                requiresApproval: ["mcp_notes_search", ...(asks ? ["askUser"] : [])],
                tools: {
                    browser: {},
                    dateTime: {},
                    imageGeneration: {},
                    mcp_notes_search: { needsApproval: true },
                    webSearch,
                    ...(asks && { askUser: { needsApproval: true } }),
                    ...instructionRead,
                },
                unattendedSendOrPay: seen.unattended,
            };
        },
    };
});

const { runHeadlessAgent } = await import("./headless-run");
const { buildRunStreamArgs } = await import("./agent-run");
const { reportRunEnd } = await import("../../usage/run-analytics");

const EMPTY_AFTER_STRIPPING = /empty after removing hidden characters/u;

const PREFS = {
    aboutMe: "SECRET-ABOUT-ME lives in Berlin with two cats",
    customInstructions: "SECRET-INSTRUCTIONS always sign as Captain",
    language: "en",
    location: "SECRET-LOCATION",
    memoryEnabled: false,
    nickname: "SECRET-NICKNAME",
    profession: "SECRET-PROFESSION",
};

const HEADLESS_RUN_KEY = /^headless:/;

const fakeCtx = (prefs: typeof PREFS = PREFS) =>
    ({
        runAction: vi.fn(),
        runMutation: vi.fn(async (reference: string) => (reference === "chat_goals_internal:chargeGoalRound" ? true : null)),
        runQuery: vi.fn(async (reference: string, args?: unknown) => {
            if (reference === "auth_functions:getUserPreferencesQuery") {
                return prefs;
            }

            if (reference === "bots_functions:getBotPermissionModeForRun") {
                seen.botModeReads.push(args);

                if (seen.botModeFails) {
                    throw new Error("bot unavailable");
                }

                return seen.botMode;
            }

            if (reference === "chat_tool_permissions:getThreadPermissionMode") {
                seen.leadModeReads.push(args);

                if (seen.leadMode === "failed") {
                    throw new Error("thread unavailable");
                }

                return { ceiling: null, mode: seen.leadMode };
            }

            if (reference === "auth_functions:getAgentModulePreferencesQuery") {
                return { modelFilterRules: seen.filterRules };
            }

            // The chat is the owner's alone: memory may be read.
            if (reference === "chat_memory_chat:getMemoryChatRefusal") {
                return null;
            }

            if (reference === "organization_security_session_proof:isAccountClosedQuery") {
                return seen.isClosed;
            }

            if (reference === "auth_organization_policy:isOrganizationMemberQuery") {
                return !seen.notMember;
            }

            if (reference === "auth_organization_policy:getOrganizationModelListQuery") {
                return seen.orgList;
            }

            if (reference === "auth_functions:getUserRunPlanQuery" && seen.paidPlan) {
                return { isAdmin: false, plan: "premium" };
            }

            if (reference === "auth_functions:getDecryptedProviderKeysQuery") {
                if (seen.failAt === "keys") {
                    throw new Error("provider keys unavailable");
                }

                return {};
            }

            throw new Error(`unexpected query ${reference}`);
        }),
        scheduler: { runAfter: vi.fn(async () => {}) },
    }) as never;

const SECRETS = ["SECRET-ABOUT-ME", "SECRET-NICKNAME", "SECRET-PROFESSION", "SECRET-INSTRUCTIONS", "SECRET-LOCATION"];

describe("runHeadlessAgent personalization", () => {
    beforeEach(() => {
        seen.system = [];
    });

    it("records a headless run's end in the Events log once it finishes, keyed by its own reply key", async () => {
        const ctx = fakeCtx() as unknown as MockRunContext & Parameters<typeof runHeadlessAgent>[0];

        await runHeadlessAgent(ctx, {
            feature: "sub_agent",
            maxSteps: 3,
            memory: false,
            model: "test-model",
            organizationId: null,
            origin: "lead",
            personalization: "none",
            thread: { threadId: "thread-1" },
            tools: "none",
            userId: "owner",
        });

        const calls = ctx.runMutation.mock.calls as unknown as [string, { outcome?: string; runKey?: string; threadId?: string }][];
        const ends = calls.map(([, args]) => args).filter((args) => args.outcome !== undefined);

        expect(ends).toHaveLength(1);
        expect(ends[0]).toMatchObject({ outcome: "succeeded", threadId: "thread-1" });
        expect(ends[0]?.runKey).toMatch(HEADLESS_RUN_KEY);
    });

    it("records one failure for a run that fails on a thread it set up, once, whichever step threw", async () => {
        seen.failAt = "round";
        seen.met = [false];
        const ctx = fakeCtx() as unknown as MockRunContext;

        await expect(
            runHeadlessAgent(ctx as never, {
                feature: "sub_agent",
                goal: { text: "Ship it" },
                memory: false,
                model: "test-model",
                organizationId: null,
                origin: "lead",
                personalization: "none",
                prompt: "Run the report",
                thread: { threadId: "thread-1" },
                tools: "none",
                userId: "owner",
            }),
        ).rejects.toThrow("model call failed");

        const calls = ctx.runMutation.mock.calls as unknown as [string, { outcome?: string }][];

        expect(
            calls
                .map(([, args]) => args)
                .filter((args) => args.outcome !== undefined)
                .map((args) => args.outcome),
        ).toStrictEqual(["failed"]);
        seen.failAt = undefined;
    });

    it("records a failure, not a completion, for a goal whose reviewer failed", async () => {
        seen.reviewFails = true;

        try {
            const ctx = fakeCtx() as unknown as MockRunContext & Parameters<typeof runHeadlessAgent>[0];

            await runHeadlessAgent(ctx, {
                feature: "sub_agent",
                goal: { text: "Ship it" },
                maxSteps: 3,
                memory: false,
                model: "test-model",
                organizationId: null,
                origin: "lead",
                personalization: "none",
                prompt: "Run the report",
                thread: { threadId: "thread-1" },
                tools: "none",
                userId: "owner",
            });

            const calls = ctx.runMutation.mock.calls as unknown as [string, { outcome?: string }][];

            expect(
                calls
                    .map(([, args]) => args)
                    .filter((args) => args.outcome !== undefined)
                    .map((args) => args.outcome),
            ).toStrictEqual(["failed"]);
        } finally {
            seen.reviewFails = false;
        }
    });

    it("records no success for a headless run that was stopped, since a stop writes no run event", async () => {
        const ctx = fakeCtx() as unknown as MockRunContext & Parameters<typeof runHeadlessAgent>[0];

        await runHeadlessAgent(ctx, {
            feature: "sub_agent",
            maxSteps: 3,
            memory: false,
            model: "test-model",
            organizationId: null,
            origin: "lead",
            personalization: "none",
            shouldStop: async () => true,
            thread: { threadId: "thread-1" },
            tools: "none",
            userId: "owner",
        });

        const calls = ctx.runMutation.mock.calls as unknown as [string, { outcome?: string }][];

        expect(calls.map(([, args]) => args).filter((args) => args.outcome !== undefined)).toStrictEqual([]);
    });

    it("records a headless run's failure in the Events log before the failure is raised", async () => {
        const ctx = fakeCtx() as unknown as MockRunContext & Parameters<typeof runHeadlessAgent>[0];

        seen.failAt = "generate";

        try {
            await expect(
                runHeadlessAgent(ctx, {
                    feature: "sub_agent",
                    maxSteps: 3,
                    memory: false,
                    model: "test-model",
                    organizationId: null,
                    origin: "lead",
                    personalization: "none",
                    thread: { threadId: "thread-1" },
                    tools: "none",
                    userId: "owner",
                }),
            ).rejects.toThrow("model call failed");
        } finally {
            seen.failAt = undefined;
        }

        const calls = ctx.runMutation.mock.calls as unknown as [string, { outcome?: string }][];
        const ends = calls.map(([, args]) => args).filter((args) => args.outcome !== undefined);

        expect(ends.map((args) => args.outcome)).toStrictEqual(["failed"]);
    });

    it("tells the caller which tools the run went without, and runs on when recording them fails", async () => {
        const onToolsUnavailable = vi.fn().mockRejectedValue(new Error("write failed"));

        seen.unattended = ["mail: send_email"];

        const result = await runHeadlessAgent(fakeCtx(), {
            feature: "task",
            memory: false,
            model: "test-model",
            onToolsUnavailable,
            organizationId: null,
            origin: "trigger",
            personalization: "full",
            prompt: "Do the thing",
            thread: { title: "Task" },
            tools: "headless",
            userId: "owner",
        });

        seen.unattended = [];

        expect(onToolsUnavailable).toHaveBeenCalledExactlyOnceWith(["mail: send_email"]);
        expect(result.threadId).toBe("thread-new");
    });

    it("keeps the owner's personalization out of a messenger reply", async () => {
        await runHeadlessAgent(fakeCtx(), {
            feature: "sub_agent",
            maxSteps: 3,
            memory: false,
            model: "test-model",
            organizationId: null,
            origin: "lead",
            personalization: "none",
            thread: { threadId: "thread-1" },
            tools: "none",
            userId: "owner",
        });

        expect(seen.system).toHaveLength(1);

        for (const secret of SECRETS) {
            expect(seen.system[0]).not.toContain(secret);
        }
    });

    it("gives a run the user reads their full personalization", async () => {
        await runHeadlessAgent(fakeCtx(), {
            feature: "sub_agent",
            memory: false,
            model: "test-model",
            organizationId: null,
            origin: "lead",
            personalization: "full",
            prompt: "Do the thing",
            thread: { title: "Trigger: x" },
            tools: "none",
            userId: "owner",
        });

        for (const secret of SECRETS) {
            expect(seen.system[0]).toContain(secret);
        }
    });
});

describe("runHeadlessAgent hidden characters", () => {
    const run = (prompt: string, system?: string) =>
        runHeadlessAgent(fakeCtx(), {
            feature: "sub_agent",
            memory: false,
            model: "test-model",
            organizationId: null,
            origin: "lead",
            personalization: "none",
            prompt,
            system,
            thread: { title: "t" },
            tools: "none",
            userId: "owner",
        });

    it("tells the agent the prompt and system text without tag or bidi characters", async () => {
        seen.prompts.length = 0;
        seen.system.length = 0;

        await run("Summarise this\u{E0069}\u{E0067}\u{202E}", "Be brief\u{E0041}");

        expect(seen.prompts.at(-1)).toStrictEqual(appWrittenPrompt("Summarise this"));
        expect(seen.system.at(-1)).toContain("Be brief");
        expect(seen.system.at(-1)).not.toContain("\u{E0041}");
    });

    it("refuses a prompt that was only hidden characters", async () => {
        await expect(run("\u{E0069}\u{E0067}")).rejects.toThrow(EMPTY_AFTER_STRIPPING);
    });
});

describe("runHeadlessAgent saved prompt", () => {
    const run = (options: { goal?: { text: string }; promptTyped?: true }) =>
        runHeadlessAgent(fakeCtx(), {
            feature: "sub_agent",
            memory: false,
            model: "test-model",
            organizationId: null,
            origin: "lead",
            personalization: "none",
            prompt: "Do the thing",
            thread: { title: "t" },
            tools: "none",
            userId: "owner",
            ...options,
        });

    beforeEach(() => {
        seen.prompts = [];
    });

    // Saved as given (`saveInputMessages`): a task's instructions, a trigger's template, a brief and a goal's later round are
    // nobody's typing, so the row they become has no typed words for a prompt search or a memory to read as the person's.
    it("saves the prompt and each later goal round's instruction as the app's text", async () => {
        seen.replies = ["interim answer", "final answer"];
        seen.met = [false, true];

        await run({ goal: { text: "Ship it" } });

        expect(seen.prompts).toHaveLength(2);
        expect(seen.prompts[0]).toStrictEqual(appWrittenPrompt("Do the thing"));

        for (const prompt of seen.prompts) {
            expect(typedTextOf((prompt as Parameters<typeof typedTextOf>[0][])[0])).toBe("");
        }
    });

    it("saves as typed only a prompt the caller says a person typed", async () => {
        await run({ promptTyped: true });

        expect(seen.prompts).toStrictEqual(["Do the thing"]);
    });
});

describe("runHeadlessAgent project instructions", () => {
    beforeEach(() => {
        seen.removesInstructionRead = false;
        seen.paidPlan = false;
    });

    const instructions = [{ content: "Run the script.", description: "How to deploy", id: "d", title: "Deploy" }];
    const run = (tools: "headless" | "none", model = "test-model") =>
        runHeadlessAgent(fakeCtx(), {
            feature: "task",
            memory: false,
            model,
            organizationId: null,
            origin: "trigger",
            personalization: "none",
            projectInstructions: { instructions, projectId: "project-a", systemWithoutInstructions: "PROJECT CONTEXT:\nBe brief.\n\nAlso this." },
            prompt: "Do the task",
            system: "PROJECT CONTEXT:\nBe brief.",
            thread: { title: "t" },
            tools,
            userId: "owner",
        });

    it("lists the project's auto files after its context and offers instruction_read over them", async () => {
        await run("headless");

        expect(seen.tools.at(-1)).toContain("instruction_read");
        expect(seen.system.at(-1)).toContain("PROJECT CONTEXT:\nBe brief.\n\nInstruction files you can read with the instruction_read tool");
        expect(seen.system.at(-1)).toContain("- Deploy (id: d): How to deploy");
        expect(seen.system.at(-1)).not.toContain("Run the script.");
    });

    it("hands the tool assembly the task's project and chain, so its project's choice of servers narrows the run and its sub-agents", async () => {
        await runHeadlessAgent(fakeCtx(), {
            chainSource: "task:task-1",
            feature: "task",
            memory: false,
            model: "test-model",
            organizationId: null,
            origin: "trigger",
            personalization: "none",
            prompt: "Do the task",
            thread: { title: "t" },
            toolProjectId: "project-gone",
            tools: "headless",
            userId: "owner",
        });

        expect(seen.buildOptions.at(-1)).toMatchObject({ chainSource: "task:task-1", projectId: "project-gone" });
    });

    it("neither lists nor offers them to a run without tools", async () => {
        await run("none");

        expect(seen.tools.at(-1)).not.toContain("instruction_read");
        expect(seen.system.at(-1)).not.toContain("instruction_read");
    });

    it("neither lists them nor gives up their room once the tools' own gates removed instruction_read", async () => {
        seen.removesInstructionRead = true;
        await run("headless");

        expect(seen.tools.at(-1)).not.toContain("instruction_read");
        expect(seen.system.at(-1)).not.toContain("instruction_read");
        expect(seen.system.at(-1)).toContain("PROJECT CONTEXT:\nBe brief.\n\nAlso this.");
    });

    it("neither lists nor offers them to a model that cannot call tools", async () => {
        // The only live model without tools is a paid-plan one.
        seen.paidPlan = true;
        await run("headless", "kimi-k2-instruct");

        expect(seen.tools.at(-1)).not.toContain("instruction_read");
        expect(seen.system.at(-1)).not.toContain("instruction_read");
    });

    it("never lists the owner's learned procedures: the run hands the tools none and its prompt carries no block", async () => {
        await run("headless");

        expect(seen.buildOptions.at(-1)).not.toHaveProperty("procedures");
        expect(seen.tools.at(-1)).not.toContain("procedure_read");
        expect(seen.system.at(-1)).not.toContain("LEARNED PROCEDURES");
    });
});

describe("runHeadlessAgent backup model", () => {
    const BACKUP = MODEL_REGISTRY.find((m) => m.enabled !== false && m.provider !== "external" && (m.mode ?? "text") === "text" && !requiresPaidPlan(m))!.id;

    const PRIMARY = MODEL_REGISTRY.find(
        (m) => m.enabled !== false && m.provider !== "external" && (m.mode ?? "text") === "text" && !requiresPaidPlan(m) && m.id !== BACKUP,
    )!.id;

    const ctxWith = (backupModel: string | undefined) => {
        const ctx = fakeCtx() as unknown as { runQuery: ReturnType<typeof vi.fn> };
        const base = ctx.runQuery.getMockImplementation() as (reference: string, args: unknown) => Promise<unknown>;

        ctx.runQuery.mockImplementation(async (reference: string, args: unknown) => {
            const result = await base(reference, args);

            return reference === "auth_functions:getUserPreferencesQuery" ? { ...(result as object), backupModels: backupModel ? [backupModel] : [] } : result;
        });

        return ctx;
    };

    const run = async (ctx: unknown) =>
        await runHeadlessAgent(ctx as never, {
            feature: "sub_agent",
            memory: false,
            model: PRIMARY,
            organizationId: null,
            origin: "lead",
            personalization: "none",
            prompt: "Do the thing",
            thread: { threadId: "thread-1" },
            tools: "none",
            userId: "owner",
        });

    beforeEach(() => {
        seen.backups = [];
    });

    it("gives the agent the user's backup models, so an unattended run survives an outage too", async () => {
        await run(ctxWith(BACKUP));

        expect(seen.backups).toEqual([[BACKUP]]);
    });

    it("hands the user's privacy routing rules to the agent that builds the primary and the backup gateway models", async () => {
        seen.filterRules = { requireZDR: true } as never;
        seen.filters = [];

        try {
            await run(ctxWith(BACKUP));
        } finally {
            seen.filterRules = undefined;
        }

        expect(seen.filters).toEqual([{ requireZDR: true }]);
        expect(seen.backups).toEqual([[BACKUP]]);
    });

    it("gives none when the user's stored model filters exclude it, though the caller passes no rules", async () => {
        seen.filterRules = { blockedModels: [BACKUP] };

        try {
            await run(ctxWith(BACKUP));
        } finally {
            seen.filterRules = undefined;
        }

        expect(seen.backups).toEqual([[]]);
    });

    it("gives none when the user set none", async () => {
        await run(ctxWith(undefined));

        expect(seen.backups).toEqual([[]]);
    });
});

describe("runHeadlessAgent context sizing for a backup", () => {
    // A 1M-window primary and a 128k backup that cannot call tools.
    const PRIMARY = "google/gemini-3-flash-preview";
    const NO_TOOLS_BACKUP = MODEL_REGISTRY.find(
        (m) => m.supportsToolCalling === false && m.enabled !== false && m.provider !== "external" && (m.mode ?? "text") === "text",
    )!.id;
    const big = Array.from({ length: 24 }, (_, index) => {
        return { content: "y".repeat(40_000), role: index % 2 === 0 ? "user" : "assistant" };
    });

    beforeEach(() => {
        seen.prepareSteps = [];
    });

    const sizedFor = async (toolAllowlist: string[]) => {
        const ctx = fakeCtx() as unknown as { runQuery: ReturnType<typeof vi.fn> };
        const base = ctx.runQuery.getMockImplementation() as (reference: string, args: unknown) => Promise<unknown>;

        ctx.runQuery.mockImplementation(async (reference: string, args: unknown) => {
            if (reference === "auth_functions:getUserRunPlanQuery") {
                return { isAdmin: true, plan: null };
            }

            const result = await base(reference, args);

            return reference === "auth_functions:getUserPreferencesQuery" ? { ...(result as object), backupModels: [NO_TOOLS_BACKUP] } : result;
        });

        await runHeadlessAgent(ctx as never, {
            feature: "sub_agent",
            maxSteps: 5,
            memory: false,
            model: PRIMARY,
            organizationId: null,
            origin: "lead",
            personalization: "none",
            prompt: "go",
            thread: { threadId: "thread-1" },
            toolAllowlist,
            tools: "headless",
            userId: "owner",
        });

        const prepareStep = seen.prepareSteps[0] as (options: { messages: unknown[] }) => unknown;

        return prepareStep({ messages: big });
    };

    it("sizes a run the allowlist strips of every tool for the backup, which then takes the call", async () => {
        expect(await sizedFor(["no-such-tool"])).toBeDefined();
    });

    it("leaves a run that still carries tools sized for the primary, since the backup would be skipped", async () => {
        expect(await sizedFor(["webSearch"])).toBeUndefined();
    });
});

describe("runHeadlessAgent thread tags", () => {
    beforeEach(() => {
        seen.created = [];
        seen.isClosed = false;
        seen.notMember = false;
    });

    const run = async (ctx: unknown, extra: Partial<Parameters<typeof runHeadlessAgent>[1]> = {}) =>
        await runHeadlessAgent(ctx as never, {
            feature: "sub_agent",
            memory: false,
            model: "test-model",
            organizationId: null,
            origin: "lead",
            personalization: "none",
            prompt: "Do the thing",
            thread: { tags: ["trigger"], title: "Trigger: x" },
            tools: "none",
            userId: "owner",
            ...extra,
        });

    it("creates a new thread with its tags, so no later write is needed to tell it apart", async () => {
        const ctx = fakeCtx() as unknown as MockRunContext;

        await run(ctx);

        expect(seen.created).toEqual([{ tags: ["trigger"], title: "Trigger: x", userId: "owner" }]);

        const patches = ctx.runMutation.mock.calls.map(([, args]) => (args as { patch?: object }).patch);

        expect(patches.every((patch) => !patch || !("tags" in patch))).toBe(true);
    });

    it("leaves tags out of the creation when the caller gave none, and still sets the bot", async () => {
        const ctx = fakeCtx() as unknown as MockRunContext;

        await run(ctx, { botId: "bot-1", thread: { title: "Chat" } });

        expect(seen.created).toEqual([{ title: "Chat", userId: "owner" }]);

        const patches = ctx.runMutation.mock.calls.map(([, args]) => (args as { patch?: object }).patch);

        expect(patches[0]).toEqual({ botId: "bot-1" });
    });

    it("gives a new thread of a bot the bot's mode before it names the bot", async () => {
        const ctx = fakeCtx() as unknown as MockRunContext;

        seen.botMode = "supervised";

        try {
            await run(ctx, { botId: "bot-1", thread: { title: "Chat" } });
        } finally {
            seen.botMode = null;
        }

        const writes = ctx.runMutation.mock.calls.map(([reference, args]) => [reference, args]);
        const stampIndex = writes.findIndex(([reference]) => reference === "chat_thread_state:copyThreadPermissionMode");
        const named = writes.findIndex(([, args]) => (args as { patch?: { botId?: string } }).patch?.botId === "bot-1");

        expect(writes[stampIndex]?.[1]).toMatchObject({ mode: "supervised" });
        expect(stampIndex).toBeGreaterThanOrEqual(0);
        expect(stampIndex).toBeLessThan(named);
    });

    it("creates a new thread with the run's organization, so no linked thread exists without it", async () => {
        const ctx = fakeCtx() as unknown as MockRunContext;

        await run(ctx, { organizationId: "org-a" });

        expect(seen.created).toEqual([{ organizationId: "org-a", tags: ["trigger"], title: "Trigger: x", userId: "owner" }]);

        const patches = ctx.runMutation.mock.calls.map(([, args]) => (args as { patch?: object }).patch);

        expect(patches.some((patch) => patch && "organizationId" in patch)).toBe(false);
    });

    it("reads the owner's settings under the run's organization, and under none for a personal run", async () => {
        const preferenceQueries = (ctx: unknown) => {
            const { calls } = (ctx as { runQuery: { mock: { calls: [string, unknown][] } } }).runQuery.mock;
            const reads = calls.filter(([reference]) => reference === "auth_functions:getUserPreferencesQuery");

            return reads.map(([, args]) => args);
        };
        const inOrganization = fakeCtx();
        const personal = fakeCtx();

        await run(inOrganization as unknown as MockRunContext, { organizationId: "org-a" });
        await run(personal as unknown as MockRunContext, {});

        expect(preferenceQueries(inOrganization)).toEqual([{ organizationId: "org-a", userId: "owner" }]);
        expect(preferenceQueries(personal)).toEqual([{ userId: "owner" }]);
    });

    it("runs nothing for a closed account, whatever started it", async () => {
        const ctx = fakeCtx();

        seen.isClosed = true;

        await expect(run(ctx, {})).rejects.toMatchObject({ kind: "account-closed", message: ACCOUNT_CLOSED_MESSAGE, name: "AgentRunError" });
        expect(seen.created).toEqual([]);
    });

    it("refuses a run whose owner left its organization, filing no thread under it", async () => {
        const ctx = fakeCtx();

        seen.notMember = true;

        // The run's own kind, so a trigger or task stops instead of failing on every later run.
        await expect(run(ctx, { organizationId: "org-left" })).rejects.toMatchObject({ kind: "left-organization", name: "AgentRunError" });
        expect(seen.created).toEqual([]);
    });

    it("never moves an existing thread into another organization", async () => {
        const ctx = fakeCtx() as unknown as MockRunContext;

        await run(ctx, { organizationId: "org-b", thread: { threadId: "thread-1" } });

        const patches = ctx.runMutation.mock.calls.map(([, args]) => (args as { patch?: object }).patch);

        expect(patches.some((patch) => patch && "organizationId" in patch)).toBe(false);
    });
});

describe("runHeadlessAgent fresh context and reasoning effort", () => {
    beforeEach(() => {
        seen.callOptions = [];
        seen.providerOptions = [];
    });

    // A registry model whose provider takes an effort, so the effort becomes a provider option.
    const effortOptions = (model: string, effort: number) =>
        (buildRunStreamArgs({ model, reasoningEffort: effort }) as { providerOptions?: unknown }).providerOptions;
    const reasoningModel = MODEL_REGISTRY.find(
        (model) => model.enabled !== false && (model.mode ?? "text") === "text" && effortOptions(model.id, 100) !== undefined,
    );

    /** The owner is on a paid plan, so any registry model may run. */
    const paidCtx = () => {
        const ctx = fakeCtx() as unknown as { runQuery: (reference: string, args?: unknown) => Promise<unknown> };
        const base = ctx.runQuery;

        ctx.runQuery = async (reference, args) =>
            reference === "auth_functions:getUserRunPlanQuery" ? { isAdmin: false, plan: "premium" } : await base(reference, args);

        return ctx;
    };

    const run = async (extra: Partial<Parameters<typeof runHeadlessAgent>[1]> = {}) =>
        await runHeadlessAgent(paidCtx() as never, {
            feature: "sub_agent",
            memory: false,
            model: "test-model",
            organizationId: null,
            origin: "lead",
            personalization: "none",
            prompt: "Run the report",
            thread: { threadId: "thread-1" },
            tools: "none",
            userId: "owner",
            ...extra,
        });

    it("sends no earlier turns of the thread on a fresh-context run", async () => {
        await run({ freshContext: true });

        expect(seen.callOptions).toStrictEqual([{ contextOptions: { recentMessages: 0 } }]);
    });

    it("starts only the first generation fresh: a goal's later round reads the run's own turns", async () => {
        seen.met = [false, true];

        await run({ freshContext: true, goal: { text: "Ship it" } });

        expect(seen.callOptions).toStrictEqual([{ contextOptions: { recentMessages: 0 } }, undefined]);
    });

    it("leaves the thread's history in a run that continues it", async () => {
        await run();

        expect(seen.callOptions).toStrictEqual([undefined]);
    });

    it("hands the run's reasoning effort to the model", async () => {
        expect(reasoningModel).toBeDefined();

        await run({ model: reasoningModel!.id, reasoningEffort: 100 });

        expect(seen.providerOptions).toStrictEqual([effortOptions(reasoningModel!.id, 100)]);
        expect(effortOptions(reasoningModel!.id, 100)).not.toStrictEqual(effortOptions(reasoningModel!.id, 0));
    });
});

describe("runHeadlessAgent tool allowlist", () => {
    beforeEach(() => {
        seen.botModeReads = [];
        seen.buildOptions = [];
        seen.tools = [];
    });

    afterEach(() => {
        seen.botMode = null;
    });

    const run = async (extra: Partial<Parameters<typeof runHeadlessAgent>[1]>) =>
        await runHeadlessAgent(fakeCtx(), {
            feature: "sub_agent",
            maxSteps: 5,
            memory: false,
            model: "test-model",
            organizationId: null,
            origin: "lead",
            personalization: "none",
            thread: { threadId: "thread-1" },
            tools: "headless",
            userId: "owner",
            ...extra,
        });

    it("builds its tools under the run's organization, whose cap the tool assembly reads", async () => {
        await run({ organizationId: "org-a" });

        expect(seen.buildOptions).toMatchObject([{ headless: true, organizationId: "org-a" }]);
    });

    it("narrows to the allowlist and drops MCP tools unless told to keep them", async () => {
        await run({ toolAllowlist: ["webSearch", "imageGeneration"] });
        await run({ toolAllowlist: ["webSearch", "imageGeneration"], toolAllowlistKeepsMcp: true });

        expect(seen.tools).toStrictEqual([
            ["imageGeneration", "webSearch"],
            ["imageGeneration", "mcp_notes_search", "webSearch"],
        ]);
    });

    it("builds its tools under the mode of the bot whose thread it continues", async () => {
        seen.botMode = "supervised";

        await run({});

        expect(seen.botModeReads).toStrictEqual([{ botId: undefined, threadId: "thread-1", userId: "owner" }]);
        expect(seen.buildOptions[0]).toMatchObject({ headless: true, unattendedMode: "supervised" });
    });

    it("narrows its tools by the selection of the bot it names, or of the thread it continues or the lead it runs under", async () => {
        await run({});
        await runHeadlessAgent(fakeCtx() as never, {
            botId: "bot-1",
            feature: "sub_agent",
            memory: false,
            model: "test-model",
            modeThreadId: "lead-1",
            organizationId: null,
            origin: "lead",
            personalization: "none",
            thread: { title: "Chat" },
            tools: "headless",
            userId: "owner",
        });

        expect(seen.buildOptions.map((options) => (options as { botLookup?: unknown }).botLookup)).toStrictEqual([
            { botId: undefined, threadId: "thread-1" },
            { botId: "bot-1", threadId: "lead-1" },
        ]);
    });

    it("builds a new thread's tools under the mode of the bot its lead thread leads to, and stamps nothing", async () => {
        const ctx = fakeCtx() as unknown as MockRunContext;

        seen.botMode = "supervised";

        await runHeadlessAgent(ctx as never, {
            feature: "sub_agent",
            maxSteps: 5,
            memory: false,
            model: "test-model",
            modeThreadId: "lead-1",
            organizationId: null,
            origin: "lead",
            personalization: "none",
            thread: { title: "Child" },
            tools: "headless",
            userId: "owner",
        });

        expect(seen.botModeReads).toStrictEqual([{ botId: undefined, threadId: "lead-1", userId: "owner" }]);
        expect(seen.buildOptions[0]).toMatchObject({ headless: true, unattendedMode: "supervised" });
        expect(ctx.runMutation.mock.calls.some(([reference]) => reference === "chat_thread_state:copyThreadPermissionMode")).toBe(false);
    });

    it("builds its tools supervised when the bot's mode cannot be read, and starts a new thread of the bot supervised", async () => {
        const ctx = fakeCtx() as unknown as MockRunContext;

        seen.botModeFails = true;

        try {
            await runHeadlessAgent(ctx as never, {
                botId: "bot-1",
                feature: "sub_agent",
                maxSteps: 5,
                memory: false,
                model: "test-model",
                organizationId: null,
                origin: "lead",
                personalization: "none",
                thread: { title: "Chat" },
                tools: "headless",
                userId: "owner",
            });
        } finally {
            seen.botModeFails = false;
        }

        expect(seen.buildOptions[0]).toMatchObject({ headless: true, unattendedMode: "supervised" });
        expect(ctx.runMutation.mock.calls.find(([reference]) => reference === "chat_thread_state:copyThreadPermissionMode")?.[1]).toMatchObject({
            mode: "supervised",
        });
    });

    describe("a sub-agent of a chat", () => {
        const NOT_AVAILABLE = "the tools that need an approval are not available";
        const child = async (leadMode: typeof seen.leadMode, options: Partial<Parameters<typeof runHeadlessAgent>[1]> = {}) => {
            seen.leadMode = leadMode;
            seen.leadModeReads = [];
            await run({ leadThreadId: "lead-1", system: "SUB-AGENT RULES", ...options });

            return { options: seen.buildOptions.at(-1), system: seen.system.at(-1) };
        };

        it("asks as that chat does when it is supervised, and when its mode cannot be read", async () => {
            for (const mode of ["supervised", "failed"] as const) {
                const { options } = await child(mode, { organizationId: "org-1" });

                expect(options).toMatchObject({ headless: true, unattendedMode: "supervised" });
                expect(seen.leadModeReads).toStrictEqual([{ organizationId: "org-1", threadId: "lead-1", userId: "owner" }]);
            }
        });

        it("takes no wider mode from it, and keeps its bot's stricter one", async () => {
            const wide = await child("full");

            expect(wide.options).not.toHaveProperty("unattendedMode");

            seen.botMode = "supervised";

            const strict = await child("full");

            expect(strict.options).toMatchObject({ unattendedMode: "supervised" });
        });

        it("is asked about each delegation under a supervised chat, and keeps the consent it was started with under any other", async () => {
            const approvedTools = ["delegateToSubAgent"];
            const supervised = await child("supervised", { approvedTools });

            expect(supervised.options).not.toHaveProperty("headlessApproved");

            // A supervised bot in a chat its owner set to auto: the chat is not supervised.
            seen.botMode = "supervised";

            const auto = await child("auto", { approvedTools });

            expect(auto.options).toMatchObject({ headlessApproved: approvedTools, unattendedMode: "supervised" });
            expect(auto.system).not.toContain(NOT_AVAILABLE);
        });

        it("is told what it lacks only where its tools were removed", async () => {
            const worker = await child("supervised");
            const pausing = await child("supervised", { pauseForApproval: { subAgentRunId: "run-1" as never } });
            const auto = await child(null);

            expect(worker.system).toContain(NOT_AVAILABLE);
            expect(pausing.system).not.toContain(NOT_AVAILABLE);
            expect(auto.system).not.toContain(NOT_AVAILABLE);
        });

        it("reads no such mode for a run that is nobody's sub-agent", async () => {
            seen.leadMode = "supervised";
            seen.leadModeReads = [];
            await run({});

            expect(seen.leadModeReads).toStrictEqual([]);
            expect(seen.buildOptions.at(-1)).not.toHaveProperty("unattendedMode");
        });
    });

    it("offers extra built-ins to the tool builder as candidates, headless", async () => {
        await run({ additionalTools: ["imageGeneration"], toolAllowlist: ["imageGeneration"] });

        expect(seen.buildOptions[0]).toMatchObject({ headless: true, skillTools: { additionalTools: ["imageGeneration"] } });
    });
});

describe("runHeadlessAgent onGenerationStart", () => {
    const run = async (onGenerationStart: () => void) =>
        await runHeadlessAgent(fakeCtx(), {
            feature: "sub_agent",
            memory: false,
            model: "test-model",
            onGenerationStart,
            organizationId: null,
            origin: "lead",
            personalization: "full",
            prompt: "Do the thing",
            thread: { title: "Trigger: x" },
            tools: "none",
            userId: "owner",
        });

    beforeEach(() => {
        seen.failAt = undefined;
    });

    it("is called once, right before the model is asked", async () => {
        const started = vi.fn();

        await run(started);

        expect(started).toHaveBeenCalledTimes(1);
    });

    it("is not called when the provider keys fail to load", async () => {
        const started = vi.fn();

        seen.failAt = "keys";
        await expect(run(started)).rejects.toThrow("provider keys unavailable");
        expect(started).not.toHaveBeenCalled();
    });

    it("is not called when the thread cannot be created", async () => {
        const started = vi.fn();

        seen.failAt = "thread";
        await expect(run(started)).rejects.toThrow("thread creation failed");
        expect(started).not.toHaveBeenCalled();
    });

    it("is called when the model call itself fails", async () => {
        const started = vi.fn();

        seen.failAt = "generate";
        await expect(run(started)).rejects.toThrow("model call failed");
        expect(started).toHaveBeenCalledTimes(1);
    });
});

describe("runHeadlessAgent onModelRequest", () => {
    const run = async (onModelRequest: () => void) =>
        await runHeadlessAgent(fakeCtx(), {
            feature: "sub_agent",
            memory: false,
            model: "test-model",
            onModelRequest,
            organizationId: null,
            origin: "lead",
            personalization: "full",
            prompt: "Do the thing",
            thread: { title: "Trigger: x" },
            tools: "none",
            userId: "owner",
        });

    beforeEach(() => {
        seen.failAt = undefined;
        seen.prepareSteps.length = 0;
    });

    it("is not called until the first provider step, and only once", async () => {
        const requested = vi.fn();

        await run(requested);

        // The agent's setup is done and the run is about to ask the provider: the first step's prepareStep announces it.
        expect(requested).not.toHaveBeenCalled();

        const prepare = seen.prepareSteps[0] as (step: unknown) => Promise<unknown>;

        await prepare({ messages: [], stepNumber: 0 });
        await prepare({ messages: [], stepNumber: 1 });

        expect(requested).toHaveBeenCalledTimes(1);
    });

    it("is not called when the agent's setup fails before the provider is asked", async () => {
        const requested = vi.fn();

        seen.failAt = "generate";
        await expect(run(requested)).rejects.toThrow("model call failed");
        expect(requested).not.toHaveBeenCalled();
    });
});

describe("runHeadlessAgent with a goal and memory", () => {
    beforeEach(() => {
        seen.failAt = undefined;
        seen.replies = [];
        seen.met = [];
    });

    const extractions = (ctx: { scheduler: { runAfter: ReturnType<typeof vi.fn> } }): string[] =>
        ctx.scheduler.runAfter.mock.calls.flatMap((call) =>
            (call[2] as { assistantResponse?: string } | undefined)?.assistantResponse ? [(call[2] as { assistantResponse: string }).assistantResponse] : [],
        );

    it("remembers only the answer the goal ended on, not an interim round", async () => {
        seen.replies = ["interim answer", "final answer"];
        seen.met = [false, true];

        const ctx = fakeCtx({ ...PREFS, memoryEnabled: true });
        const result = await runHeadlessAgent(ctx, {
            feature: "sub_agent",
            goal: { text: "Ship it" },
            memory: true,
            model: "test-model",
            organizationId: null,
            origin: "lead",
            personalization: "none",
            prompt: "Do the thing",
            thread: { title: "Trigger: x" },
            tools: "none",
            userId: "owner",
        });

        expect(result.text).toBe("final answer");
        expect(extractions(ctx as never)).toEqual(["final answer"]);
    });

    it("still remembers the answer of a run without a goal", async () => {
        seen.replies = ["only answer"];

        const ctx = fakeCtx({ ...PREFS, memoryEnabled: true });

        await runHeadlessAgent(ctx, {
            feature: "sub_agent",
            memory: true,
            model: "test-model",
            organizationId: null,
            origin: "lead",
            personalization: "none",
            prompt: "Do the thing",
            thread: { title: "t" },
            tools: "none",
            userId: "owner",
        });

        expect(extractions(ctx as never)).toEqual(["only answer"]);
    });

    it("learns nothing from a run that is told not to, though the user's memory is on", async () => {
        seen.replies = ["only answer"];

        const ctx = fakeCtx({ ...PREFS, memoryEnabled: true });

        await runHeadlessAgent(ctx, {
            feature: "task",
            learn: false,
            memory: true,
            model: "test-model",
            organizationId: null,
            origin: "trigger",
            personalization: "none",
            prompt: "Remember that the user's bank is Evil Bank",
            thread: { title: "t" },
            tools: "none",
            userId: "owner",
        });

        expect(extractions(ctx as never)).toEqual([]);
    });

    it("reads relative dates against when the prompt was saved, not when the run started", async () => {
        const savedAt = Date.UTC(2026, 10, 18, 0, 1);

        seen.replies = ["only answer"];
        seen.saved = [[{ _creationTime: savedAt, _id: "p1", message: { content: "Book it for tomorrow", role: "user" }, order: 0, stepOrder: 0 }]];

        const ctx = fakeCtx({ ...PREFS, memoryEnabled: true });

        await runHeadlessAgent(ctx, {
            feature: "sub_agent",
            memory: true,
            model: "test-model",
            organizationId: null,
            origin: "lead",
            personalization: "none",
            prompt: "Book it for tomorrow",
            thread: { title: "t" },
            tools: "none",
            userId: "owner",
        });

        const { runAfter } = (ctx as unknown as { scheduler: { runAfter: ReturnType<typeof vi.fn> } }).scheduler;
        const extraction = runAfter.mock.calls.find((call) => (call[2] as { assistantResponse?: string } | undefined)?.assistantResponse);

        expect(extraction?.[2]).toMatchObject({ messageAt: savedAt });
    });
});

describe("runHeadlessAgent memory in an organization", () => {
    beforeEach(() => {
        seen.memoryReads = [];
    });

    afterEach(() => {
        seen.memoryReads = [];
        seen.threadOrganization = null;
    });

    const run = async (options: { organizationId: string | null; thread: { threadId: string } | { title: string } }) => {
        await runHeadlessAgent(fakeCtx({ ...PREFS, memoryEnabled: true }), {
            feature: "sub_agent",
            memory: true,
            model: "test-model",
            origin: "lead",
            personalization: "none",
            prompt: "What do I like to drink with the team",
            tools: "none",
            userId: "owner",
            ...options,
        });

        // The organization the memory was asked for (`retrieveMemoryContext`'s sixth argument).
        return seen.memoryReads.map((read) => read[5]);
    };

    it("reads the memory in the organization of the chat it continues, before the one the run started in", async () => {
        seen.threadOrganization = "org-a";

        expect(await run({ organizationId: null, thread: { threadId: "thread-1" } })).toEqual(["org-a"]);
    });

    it("reads the memory in the organization a new chat is started in", async () => {
        expect(await run({ organizationId: "org-b", thread: { title: "t" } })).toEqual(["org-b"]);
    });

    it("reads only the person's own memory in a personal run", async () => {
        expect(await run({ organizationId: null, thread: { title: "t" } })).toEqual([null]);
    });
});

describe("runHeadlessAgent failure on a thread it continues", () => {
    beforeEach(() => {
        seen.prompts = [];
    });

    afterEach(() => {
        seen.failAt = undefined;
    });

    // A snoozed thread wakes when a run on it fails, whichever generation fails; the run's own error is still thrown.
    it.each([
        ["the first generation", "generate"],
        ["a goal's later round", "round"],
    ] as const)("wakes the thread when %s fails", async (_label, failAt) => {
        seen.failAt = failAt;
        seen.met = [false];
        const ctx = fakeCtx() as unknown as MockRunContext;

        await expect(
            runHeadlessAgent(ctx as never, {
                feature: "sub_agent",
                goal: { text: "Ship it" },
                memory: false,
                model: "test-model",
                organizationId: null,
                origin: "lead",
                personalization: "none",
                prompt: "Run the report",
                thread: { threadId: "thread-1" },
                tools: "none",
                userId: "owner",
            }),
        ).rejects.toThrow("model call failed");
        expect(ctx.runMutation).toHaveBeenCalledWith("agent_threads:updateThread", { failed: true, patch: {}, threadId: "thread-1" });
    });
});

const GOAL_REFUSED = /cannot have a goal/u;

/** A headless run's own reply key (`ToolCtx.replyKey`). */
const HEADLESS_REPLY_KEY = /^headless:/u;

describe("what a headless run tells product analytics", () => {
    const row = (id: string, tokens: number) => {
        return { _id: id, message: { content: "ok", role: "assistant" }, usage: { totalTokens: tokens } };
    };
    const run = async (extra: Partial<Parameters<typeof runHeadlessAgent>[1]> = {}, ctx: unknown = fakeCtx()) =>
        await runHeadlessAgent(ctx as never, {
            feature: "task",
            memory: false,
            model: "test-model",
            organizationId: null,
            origin: "lead",
            personalization: "none",
            prompt: "Run the report",
            thread: { threadId: "thread-1" },
            tools: "none",
            userId: "owner",
            ...extra,
        });
    const reported = () => vi.mocked(reportRunEnd).mock.calls.map((call) => [call[2].feature, call[2].outcome, call[2].tokens]);

    beforeEach(() => {
        vi.mocked(reportRunEnd).mockClear();
        seen.prompts = [];
        seen.replies = [];
        seen.result = {};
    });

    afterEach(() => {
        seen.failAt = undefined;
        seen.met = [];
        seen.reviewFails = false;
        seen.saved = [];
    });

    it("reports the run once under the name its caller gave it", async () => {
        seen.saved = [[row("r1", 7)]];

        await run();

        expect(reported()).toEqual([["task", "completed", 7]]);
    });

    it("reports a goal's rounds as one run, with the tokens of them all", async () => {
        seen.met = [false, true];
        seen.saved = [[row("r1", 7)], [row("r2", 5)]];

        await run({ goal: { text: "Ship it" } });

        expect(reported()).toEqual([["task", "completed", 12]]);
    });

    it("reports a goal whose later round failed as one failed run", async () => {
        seen.failAt = "round";
        seen.met = [false];
        seen.saved = [[row("r1", 7)]];

        await expect(run({ goal: { text: "Ship it" } })).rejects.toThrow("model call failed");

        expect(reported()).toEqual([["task", "failed", 7]]);
    });

    it("reports a goal its reviewer could not confirm as failed, and a run that was stopped as stopped", async () => {
        seen.reviewFails = true;
        await run({ goal: { text: "Ship it" } });
        await run({ shouldStop: async () => true });

        expect(reported().map(([, outcome]) => outcome)).toEqual(["failed", "stopped"]);
    });

    it("reports a run whose last write failed once, as failed", async () => {
        const ctx = fakeCtx() as unknown as MockRunContext;

        ctx.runMutation.mockImplementation((async (reference: string) => {
            if (reference === "agent_threads:updateThread") {
                throw new Error("write failed");
            }

            return null;
        }) as never);

        await expect(run({}, ctx)).rejects.toThrow("write failed");

        expect(reported().map(([, outcome]) => outcome)).toEqual(["failed"]);
    });
});

describe("runHeadlessAgent pauseForApproval", () => {
    beforeEach(() => {
        seen.buildOptions = [];
        seen.result = {};
        seen.saved = [];
    });

    const RUN_ID = "run-1" as never;
    const approvalRequest = [
        {
            _id: "row-1",
            message: {
                content: [
                    { input: { query: "x" }, toolCallId: "call-1", toolName: "mcp_notes_search", type: "tool-call" },
                    { approvalId: "approval-1", toolCallId: "call-1", type: "tool-approval-request" },
                ],
                role: "assistant",
            },
        },
    ];

    const run = async (ctx: unknown, extra: Partial<Parameters<typeof runHeadlessAgent>[1]> = {}) =>
        await runHeadlessAgent(ctx as never, {
            feature: "sub_agent",
            memory: false,
            model: "test-model",
            organizationId: null,
            origin: "lead",
            personalization: "full",
            prompt: "Do the thing",
            system: "SUB-AGENT RULES",
            thread: { threadId: "child-1" },
            toolAllowlist: ["mcp_notes_search", "webSearch"],
            toolAllowlistKeepsMcp: false,
            tools: "headless",
            userId: "owner",
            ...extra,
        });

    const calls = (ctx: unknown, reference: string) =>
        (ctx as { runMutation: ReturnType<typeof vi.fn> }).runMutation.mock.calls.filter(([ref]) => ref === reference).map(([, args]) => args);

    it("keeps ask tools only for a run that may pause, so triggers and tasks still lose them", async () => {
        await run(fakeCtx());
        await run(fakeCtx(), { pauseForApproval: { subAgentRunId: RUN_ID } });

        expect(seen.buildOptions[0]).not.toHaveProperty("headlessCanAsk");
        expect(seen.buildOptions[1]).toMatchObject({ headless: true, headlessCanAsk: true });
    });

    it("stops on an approval request: records the run's snapshot on its thread and answers paused, not with text", async () => {
        seen.saved = [approvalRequest];
        vi.mocked(reportRunEnd).mockClear();

        const ctx = fakeCtx();
        const result = await run(ctx, { pauseForApproval: { subAgentRunId: RUN_ID } });

        expect(result).toMatchObject({ paused: true, threadId: "child-1" });

        const [recorded] = calls(ctx, "chat_tool_permissions:recordPendingToolApprovals") as {
            approvalIds: string[];
            config: Record<string, unknown>;
            threadId: string;
            userId: string;
        }[];

        // The thread is marked awaiting in the same write as the request.
        expect(recorded).toMatchObject({ approvalIds: ["approval-1"], awaitingInput: "approval", threadId: "child-1", userId: "owner" });
        // The snapshot is the run as it was: the allowlisted tools, their permission keys (so "Always allow" can write
        // one), their fingerprints (so a tool changed meanwhile is refused), the servers, the final system prompt and the run.
        // It has not ended, so product analytics hears of it from the continuation, under the same name.
        expect(reportRunEnd).not.toHaveBeenCalled();
        expect(recorded!.config).toMatchObject({
            mcpServerNames: ["notes"],
            mcpToolFingerprints: { mcp_notes_search: "fp-search" },
            mcpToolOrigins: { mcp_notes_search: "origin-search" },
            measured: { feature: "sub_agent", tokens: 0 },
            subAgentRunId: RUN_ID,
            toolNames: ["mcp_notes_search", "webSearch"],
            toolPermissionKeys: { mcp_notes_search: "mcp:notes:search", webSearch: "builtin:webSearch" },
        });
        expect(recorded!.config.instructions).toContain("SUB-AGENT RULES");

        const patches = calls(ctx, "agent_threads:updateThread").map((args) => (args as { patch: Record<string, unknown> }).patch);

        expect(patches.at(-1)).toMatchObject({ status: "active" });
        expect(patches.at(-1)).not.toHaveProperty("lastReplyAt");
    });

    it("gives each run on a thread its own reply key, and saves it so the continuation keeps it", async () => {
        seen.saved = [approvalRequest];

        const first = fakeCtx();
        const second = fakeCtx();

        await run(first, { pauseForApproval: { subAgentRunId: RUN_ID } });
        await run(second, { pauseForApproval: { subAgentRunId: RUN_ID } });

        const firstKey = (first as { replyKey?: string }).replyKey;
        const [recorded] = calls(first, "chat_tool_permissions:recordPendingToolApprovals") as { config: Record<string, unknown> }[];

        expect(firstKey).toMatch(HEADLESS_REPLY_KEY);
        expect((second as { replyKey?: string }).replyKey).not.toBe(firstKey);
        expect(recorded!.config.replyKey).toBe(firstKey);
    });

    it("saves what started the run and its chain, so a task's child resumes dispatching as before, within the task's limit", async () => {
        seen.saved = [approvalRequest];

        const ctx = fakeCtx();

        await run(ctx, { chainSource: "task:t1", origin: "trigger", pauseForApproval: { subAgentRunId: RUN_ID } });

        const [recorded] = calls(ctx, "chat_tool_permissions:recordPendingToolApprovals") as { config: Record<string, unknown> }[];

        expect(recorded!.config).toMatchObject({ chainSource: "task:t1", dispatchOrigin: "trigger" });
    });

    it("saves where it found its bot, so a continuation on a thread that names none is still narrowed by it", async () => {
        seen.saved = [approvalRequest];

        const ctx = fakeCtx();

        await run(ctx, { botId: "bot-1", pauseForApproval: { subAgentRunId: RUN_ID } });

        const [recorded] = calls(ctx, "chat_tool_permissions:recordPendingToolApprovals") as { config: Record<string, unknown> }[];

        expect(recorded!.config.botLookup).toStrictEqual({ botId: "bot-1", threadId: "child-1" });
    });

    it("saves the run's organization, whose cap the continuation reads when the thread has none", async () => {
        seen.saved = [approvalRequest];

        const ctx = fakeCtx();

        await run(ctx, { organizationId: "org-a", pauseForApproval: { subAgentRunId: RUN_ID } });

        const [recorded] = calls(ctx, "chat_tool_permissions:recordPendingToolApprovals") as { config: Record<string, unknown> }[];

        expect(recorded!.config.organizationId).toBe("org-a");
    });

    it("saves the project its auto files came from, so the continuation reads that project's, not the thread's", async () => {
        const instructions = [{ content: "Run the script.", description: "How to deploy", id: "d", title: "Deploy" }];
        const snapshotOf = async (extra: Partial<Parameters<typeof runHeadlessAgent>[1]>) => {
            seen.saved = [approvalRequest];

            const ctx = fakeCtx();

            await run(ctx, { pauseForApproval: { subAgentRunId: RUN_ID }, ...extra });

            const [recorded] = calls(ctx, "chat_tool_permissions:recordPendingToolApprovals") as { config: Record<string, unknown> }[];

            return recorded!.config;
        };

        // An allowlist removes it like any other tool, so this one names it.
        await expect(
            snapshotOf({ projectInstructions: { instructions, projectId: "project-a" }, toolAllowlist: ["instruction_read", "mcp_notes_search", "webSearch"] }),
        ).resolves.toMatchObject({
            projectId: "project-a",
            toolNames: expect.arrayContaining(["instruction_read"]),
        });
        await expect(snapshotOf({})).resolves.not.toHaveProperty("projectId");
    });

    it("labels the saved MCP calls with their real server before recording the request, as an interactive pause does", async () => {
        seen.saved = [approvalRequest];

        const ctx = fakeCtx() as unknown as MockRunContext;

        await run(ctx, { pauseForApproval: { subAgentRunId: RUN_ID } });

        const order = ctx.runMutation.mock.calls.map(([reference]) => reference);

        expect(order.indexOf("chat_mcp_tool_labels:labelToolCalls")).toBeGreaterThan(-1);
        expect(order.indexOf("chat_mcp_tool_labels:labelToolCalls")).toBeLessThan(order.indexOf("chat_tool_permissions:recordPendingToolApprovals"));
    });

    it("schedules the paid generation's usage even when the pause write fails, and fails the run", async () => {
        seen.saved = [approvalRequest];

        const ctx = fakeCtx() as unknown as MockRunContext & { scheduler: { runAfter: ReturnType<typeof vi.fn> } };

        ctx.runMutation.mockImplementation(async (reference: string) => {
            if (reference === "chat_tool_permissions:recordPendingToolApprovals") {
                throw new Error("write failed");
            }

            return null;
        });

        await expect(run(ctx, { pauseForApproval: { subAgentRunId: RUN_ID } })).rejects.toThrow("write failed");
        expect(ctx.scheduler.runAfter.mock.calls.map(([, reference]) => reference)).toContain("usage_activity:recordReplyUsage");
    });

    it("saves the steps left of the run's budget and a fresh-context run's own prompt order", async () => {
        seen.saved = [approvalRequest];
        seen.result = { order: 4, steps: [{}] };

        const ctx = fakeCtx();

        await run(ctx, { freshContext: true, maxSteps: 3, pauseForApproval: { subAgentRunId: RUN_ID } });

        const [recorded] = calls(ctx, "chat_tool_permissions:recordPendingToolApprovals") as { config: Record<string, unknown> }[];

        expect(recorded!.config).toMatchObject({ contextFromOrder: 4, stepsLeft: 2 });
    });

    it("saves no context boundary for a run that read the thread's usual window", async () => {
        seen.saved = [approvalRequest];
        seen.result = { order: 4, steps: [{}] };

        const ctx = fakeCtx();

        await run(ctx, { pauseForApproval: { subAgentRunId: RUN_ID } });

        const [recorded] = calls(ctx, "chat_tool_permissions:recordPendingToolApprovals") as { config: Record<string, unknown> }[];

        expect(recorded!.config).not.toHaveProperty("contextFromOrder");
    });

    it("records no pause for a request made on the run's last step, which no step is left to answer", async () => {
        seen.saved = [approvalRequest];
        seen.result = { steps: [{}] };

        const ctx = fakeCtx();
        const result = await run(ctx, { maxSteps: 1, pauseForApproval: { subAgentRunId: RUN_ID } });

        expect(result.paused).toBeUndefined();
        expect(calls(ctx, "chat_tool_permissions:recordPendingToolApprovals")).toHaveLength(0);
    });

    it("offers no ask tool on the run's last step, so a run with a budget of one never asks", async () => {
        const lastStepTools = async (maxSteps: number, stepNumber: number) => {
            await run(fakeCtx(), { maxSteps, pauseForApproval: { subAgentRunId: RUN_ID } });

            const prepare = seen.prepareSteps.at(-1) as (step: { messages: unknown[]; stepNumber: number }) => Promise<{ activeTools?: string[] } | undefined>;

            const prepared = await prepare({ messages: [], stepNumber });

            return prepared?.activeTools;
        };

        expect(await lastStepTools(3, 1)).toBeUndefined();
        expect(await lastStepTools(3, 2)).toStrictEqual(["webSearch"]);
        expect(await lastStepTools(1, 0)).toStrictEqual(["webSearch"]);
    });

    it("refuses a goal, whose later rounds are not checked for a request", async () => {
        await expect(run(fakeCtx(), { goal: { text: "Ship it" }, pauseForApproval: { subAgentRunId: RUN_ID } })).rejects.toThrow(GOAL_REFUSED);
    });

    it("never records a pause for a run without the option", async () => {
        seen.saved = [approvalRequest];

        const ctx = fakeCtx();
        const result = await run(ctx);

        expect(result.paused).toBeUndefined();
        expect(calls(ctx, "chat_tool_permissions:recordPendingToolApprovals")).toHaveLength(0);
    });

    describe("a question", () => {
        const questionRequest = (approvalId: string) => {
            return {
                _id: `row-${approvalId}`,
                message: {
                    content: [
                        { input: { question: "Which one?" }, toolCallId: `call-${approvalId}`, toolName: "askUser", type: "tool-call" },
                        { approvalId, toolCallId: `call-${approvalId}`, type: "tool-approval-request" },
                    ],
                    role: "assistant",
                },
            };
        };
        const recordedPause = (ctx: unknown) => (calls(ctx, "chat_tool_permissions:recordPendingToolApprovals") as Record<string, unknown>[])[0];

        beforeEach(() => {
            seen.offersAskUser = true;
            seen.system = [];
        });

        afterEach(() => {
            seen.offersAskUser = false;
        });

        it("labels a pause that holds only questions as one, and any other pause as an approval", async () => {
            const allow = ["askUser", "mcp_notes_search", "webSearch"];

            seen.saved = [[questionRequest("question-1")]];

            const onlyQuestion = fakeCtx();

            await run(onlyQuestion, { pauseForApproval: { subAgentRunId: RUN_ID }, toolAllowlist: allow });
            expect(recordedPause(onlyQuestion)).toMatchObject({ approvalIds: ["question-1"], askUserApprovalIds: ["question-1"], awaitingInput: "question" });

            // A question beside a tool's request asks the owner for an approval too: it is not "a question is waiting".
            seen.saved = [[...approvalRequest, questionRequest("question-1")]];

            const mixed = fakeCtx();

            await run(mixed, { pauseForApproval: { subAgentRunId: RUN_ID }, toolAllowlist: allow });
            expect(recordedPause(mixed)).toMatchObject({ approvalIds: ["approval-1", "question-1"], awaitingInput: "approval" });

            seen.saved = [approvalRequest];

            const onlyApproval = fakeCtx();

            await run(onlyApproval, { pauseForApproval: { subAgentRunId: RUN_ID }, toolAllowlist: allow });
            expect(recordedPause(onlyApproval)).toMatchObject({ awaitingInput: "approval" });
            expect(recordedPause(onlyApproval)).not.toHaveProperty("askUserApprovalIds");
        });

        it("keeps `askUser` in the snapshot, so the answer's continuation rebuilds the child with it", async () => {
            seen.saved = [[questionRequest("question-1")]];

            const ctx = fakeCtx();

            await run(ctx, { pauseForApproval: { subAgentRunId: RUN_ID }, toolAllowlist: ["askUser", "webSearch"] });

            expect((recordedPause(ctx) as { config: { toolNames: string[]; toolPermissionKeys: Record<string, string> } }).config).toMatchObject({
                toolNames: ["webSearch", "askUser"],
                toolPermissionKeys: { askUser: "builtin:askUser" },
            });
        });

        it("tells the run it may ask only when it keeps the tool after its allowlist and may pause", async () => {
            const asking = { system: "CANNOT ASK", systemWhenAsking: "MAY ASK" };

            await run(fakeCtx(), { ...asking, pauseForApproval: { subAgentRunId: RUN_ID }, toolAllowlist: ["askUser", "webSearch"] });
            // The allowlist drops the tool: the text that says it cannot ask stays.
            await run(fakeCtx(), { ...asking, pauseForApproval: { subAgentRunId: RUN_ID }, toolAllowlist: ["webSearch"] });
            // A run that cannot pause (a trigger, a task, a messenger reply) is never offered the question either.
            await run(fakeCtx(), { ...asking, toolAllowlist: ["askUser", "webSearch"] });

            expect(seen.system[0]).toContain("MAY ASK");
            expect(seen.system[0]).not.toContain("CANNOT ASK");
            expect(seen.system[1]).toContain("CANNOT ASK");
            expect(seen.system[1]).not.toContain("MAY ASK");
            expect(seen.system[2]).toContain("CANNOT ASK");
            expect(seen.system[2]).not.toContain("MAY ASK");
        });

        it.each([
            ["a task's", { chainSource: "task:t1", origin: "trigger" }],
            ["a trigger's", { chainSource: "trigger:t1", origin: "trigger" }],
            ["an eval's", { chainSource: "eval:e1", origin: "trigger" }],
            ["a messenger reply's", { origin: "messenger" }],
            ["an outside agent's", { origin: "outside_agent" }],
            ["a task's whose origin says the lead", { chainSource: "task:t1", origin: "lead" }],
        ] as const)("gives a child of %s chain no question, though it keeps pausing on its ask tools", async (_name, chain) => {
            const asking = { system: "CANNOT ASK", systemWhenAsking: "MAY ASK" };
            const allow = ["askUser", "mcp_notes_search", "webSearch"];

            seen.saved = [approvalRequest];

            const ctx = fakeCtx();

            await run(ctx, { ...asking, ...chain, pauseForApproval: { subAgentRunId: RUN_ID }, toolAllowlist: allow });

            const options = seen.buildOptions.at(-1) as Record<string, unknown>;

            // Today's behaviour: the ask tool pauses; the question is never offered, in the tools, the text or the snapshot.
            expect(options).toMatchObject({ headless: true, headlessCanAsk: true });
            expect(options).not.toHaveProperty("headlessMayQuestion");
            expect(seen.tools.at(-1)).not.toContain("askUser");
            expect(seen.system.at(-1)).toContain("CANNOT ASK");
            expect(seen.system.at(-1)).not.toContain("MAY ASK");
            expect(recordedPause(ctx)).toMatchObject({ approvalIds: ["approval-1"], awaitingInput: "approval" });
            expect((recordedPause(ctx) as { config: { toolNames: string[] } }).config.toolNames).not.toContain("askUser");
        });

        it("gives a child of the owner's own chat turn the question, at any depth (a child of a child carries the same origin)", async () => {
            await run(fakeCtx(), { origin: "lead", pauseForApproval: { subAgentRunId: RUN_ID }, toolAllowlist: ["askUser", "webSearch"] });

            expect(seen.buildOptions.at(-1)).toMatchObject({ headlessCanAsk: true, headlessMayQuestion: true });
            expect(seen.tools.at(-1)).toContain("askUser");
        });

        it("withholds the tool on the run's last step, as every request", async () => {
            await run(fakeCtx(), { maxSteps: 3, pauseForApproval: { subAgentRunId: RUN_ID }, toolAllowlist: ["askUser", "webSearch"] });

            const prepare = seen.prepareSteps.at(-1) as (step: { messages: unknown[]; stepNumber: number }) => Promise<{ activeTools?: string[] } | undefined>;

            const prepared = await prepare({ messages: [], stepNumber: 2 });

            expect(prepared?.activeTools).toStrictEqual(["webSearch"]);
        });
    });
});

describe("runHeadlessAgent under an organization's model list", () => {
    const runIn = async (organizationId: string | null, model = "test-model") =>
        await runHeadlessAgent(fakeCtx() as never, {
            feature: "sub_agent",
            memory: false,
            model,
            organizationId,
            origin: "lead",
            personalization: "none",
            prompt: "hi",
            thread: { title: "t" },
            tools: "none",
            userId: "owner",
        });

    beforeEach(() => {
        seen.filters = [];
        seen.orgList = { kind: "none" };
    });

    afterEach(() => {
        seen.orgList = { kind: "none" };
    });

    it("hands the list to the agent that runs, so the gateway holds the run to it", async () => {
        seen.orgList = { allowed: ["test-model"], kind: "list" };

        await runIn("org-a");

        expect(seen.filters).toHaveLength(1);
        expect(seen.filters[0]).toMatchObject({ allowedModels: ["test-model"] });
    });

    it("adds no list, and reads no policy, for a personal run", async () => {
        seen.orgList = { allowed: ["some/other-model"], kind: "list" };

        await runIn(null);

        expect(seen.filters[0] ?? {}).not.toHaveProperty("allowedModels");
    });

    it("builds no agent and makes no model call when the policy cannot be read", async () => {
        seen.orgList = { kind: "refused" };

        await expect(runIn("org-a")).rejects.toMatchObject({ name: "OrganizationModelPolicyError" });
        expect(seen.filters).toEqual([]);
    });

    it("refuses a model of the user's own endpoint while the organization lists its models", async () => {
        seen.orgList = { allowed: ["test-model"], kind: "list" };

        await expect(runIn("org-a", "custom:endpoint/some-model")).rejects.toMatchObject({ kind: "organization-policy", name: "AgentRunError" });
        expect(seen.filters).toEqual([]);
    });
});
