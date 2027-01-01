/**
 * Memory extraction across a tool-approval pause. The run that paused extracts its own prompt and the
 * messages steered into it before the pause (`afterRun`), so an approval that never completes loses
 * nothing. It leaves a flag in the snapshot (`memoryToCarry`); the continuation extracts only the
 * messages steered into it after the pause.
 */
import { describe, expect, it, vi } from "vitest";

import { internal } from "../../_generated/internal";
import { afterRun, mayExtractMemory, memoryToCarry, resumeApprovedRun } from "./agent-run";
import { guestTextPart } from "./attached-text";
import { buildAgentTools } from "./agent-tools";
import getAgent from "./get-agent";
import { reportRunEnd } from "../../usage/run-analytics";
import type { ToolRunConfig } from "./tool-run-config";

// The thread's space is not what this file tests: a personal one, so no organization's model list is read.
vi.mock("./policy-space", async (importOriginal) => {
    return {
        ...(await importOriginal<Record<string, unknown>>()),
        jobPolicySpace: async () => {
            return { organizationId: null };
        },
        threadPolicySpace: async () => {
            return { organizationId: null };
        },
    };
});
vi.mock("./get-agent", () => {
    return { default: vi.fn() };
});
vi.mock("./agent-tools", () => {
    return {
        buildAgentTools: vi.fn(async () => {
            return { mcpClients: [], mcpLabels: {}, mcpServerNames: [], permissionKeys: {}, tools: {} };
        }),
    };
});

vi.mock("../../usage/run-analytics", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../../usage/run-analytics")>()), reportRunEnd: vi.fn() };
});

const BASE_CONFIG = { autoMediaEnrichment: false, mcpServerNames: [], model: "gpt-4o", searchMode: "chat", toolNames: [] } as unknown as ToolRunConfig;
const CARRIED = { botId: "bot-1" };

const reply = { _id: "r1", message: { content: "Here is a plan.", role: "assistant" }, order: 2, stepOrder: 1 };
const pausedAgain = {
    _id: "r2",
    message: { content: [{ approvalId: "approval-2", toolCallId: "call-2", type: "tool-approval-request" }], role: "assistant" },
    order: 3,
    stepOrder: 1,
};

/** Runs a steerable continuation that takes one steer (unless `steered` is off), and returns the scheduled jobs and recorded snapshots. */
const resume = async (
    config: ToolRunConfig,
    savedMessages: unknown[],
    memoryEnabled = true,
    steered = true,
    steps: unknown[] = [],
    failPreferences = false,
    /** A sub-agent continuation's resume (`continuingRun`), handed to the pause it records. */
    subAgentResumedWith?: number,
) => {
    const runAfter = vi.fn(async () => "job");
    let preferenceReads = 0;
    const runMutation = vi.fn(async (ref: unknown) => {
        if (ref === internal.chat.steering.deliverSteers && steered) {
            return { messageId: "steer-1", parts: [{ sentAt: 1, text: "actually, vegetarian" }], text: "actually, vegetarian" };
        }

        // A recorded pause whose sub-agent run was refused: it does not wait.
        return ref === internal.chat.tool_permissions.recordPendingToolApprovals ? false : null;
    });
    const runQuery = vi.fn(async (ref: unknown) => {
        if (ref === internal.chat.tool_permissions.getPendingToolApproval) {
            return { toolName: null };
        }

        if (ref === internal.auth.functions.getUserPreferencesQuery) {
            preferenceReads += 1;

            // The read before the run goes through; the one in the bookkeeping after the reply fails.
            if (failPreferences && preferenceReads > 1) {
                throw new Error("preferences read failed");
            }

            return { memoryEnabled, timezone: "Europe/Berlin" };
        }

        return ref === internal.auth.functions.getDecryptedProviderKeysQuery ? {} : null;
    });
    const agent = {
        approveToolCall: vi.fn(
            async (_ctx: unknown, _ids: unknown, _approval: unknown, _args: unknown, runOptions: { takeSteer: (a: unknown) => Promise<unknown> }) => {
                await runOptions.takeSteer({ pendingMessageId: "p1" });

                return {
                    consumeStream: async () => {},
                    fullStream: (async function* none() {})(),
                    order: 2,
                    promptMessageId: "tool-result-1",
                    savedMessages,
                    steps: Promise.resolve(steps),
                };
            },
        ),
        options: {},
    };

    vi.mocked(getAgent).mockResolvedValue(agent as never);
    vi.mocked(buildAgentTools).mockClear();

    const ctx: Record<string, unknown> = { runMutation, runQuery, scheduler: { runAfter } };

    const outcome = await resumeApprovedRun(
        ctx as never,
        { approvalId: "approval-1", approved: true, config, streamId: "stream-1", threadId: "thread-1", userId: "owner-1" },
        { steerable: true, ...(subAgentResumedWith !== undefined && { subAgentResumedWith }) },
    );

    const jobs = (ref: unknown) => runAfter.mock.calls.filter((call) => (call as unknown[])[1] === ref).map((call) => (call as unknown[])[2]);

    return { ctx, jobs, outcome, runMutation };
};

/** What `runStreamingAgent` records when a run ends at a pause: `afterRun` over the prompt and the steers so far. */
const pauseRun = (runAfter: ReturnType<typeof vi.fn>) =>
    afterRun({ runMutation: vi.fn(async () => null), scheduler: { runAfter } } as never, {
        extractMemory: true,
        firstTokenTime: undefined,
        prompt: "Plan my dinner",
        // Sent the same day as the steer, so it carries no day label.
        promptAt: 0,
        savedMessages: [{ _id: "r0", message: { content: "Let me check.", role: "assistant" }, order: 1, stepOrder: 1 }] as never,
        steered: [{ sentAt: 1, text: "no nuts" }],
        summarizeThread: false,
        threadId: "thread-1",
        timingStart: Date.now(),
        userId: "owner-1",
    });

describe(memoryToCarry, () => {
    it("carries a flag and the bot, not the prompt or the steers", () => {
        expect(memoryToCarry({ botId: "bot-1", extractMemory: true, prompt: "x".repeat(5000) })).toStrictEqual({ botId: "bot-1" });
        expect(memoryToCarry({ extractMemory: true, prompt: "hi" })).toStrictEqual({});
    });

    it("carries nothing for a run that is not mined", () => {
        expect(memoryToCarry({ extractMemory: false, prompt: "hi" })).toBeUndefined();
        expect(memoryToCarry({ extractMemory: true, prompt: "" })).toBeUndefined();
    });
});

describe("a run that pauses on a tool approval", () => {
    it("extracts the prompt and the steers so far at the pause, so an approval left unanswered loses nothing", () => {
        const runAfter = vi.fn(async () => "job");

        pauseRun(runAfter);

        const extractions = runAfter.mock.calls.filter((call) => (call as unknown[])[1] === internal.memory.extract.extractMemories);

        expect(extractions).toHaveLength(1);
        expect((extractions[0] as unknown[])[2]).toMatchObject({ userMessage: "Plan my dinner\n\nno nuts" });
    });
});

describe("what a tool-approval continuation tells product analytics", () => {
    const counted = { ...reply, usage: { totalTokens: 5 } };

    it("reports the whole run where it ends: the name it started with, all its tokens, and the person who started it", async () => {
        vi.mocked(reportRunEnd).mockClear();
        await resume({ ...BASE_CONFIG, measured: { feature: "sub_agent", tokens: 20 }, startedBy: "collaborator-1" }, [counted]);

        expect(vi.mocked(reportRunEnd).mock.calls.map(([, userId, ended]) => [userId, ended])).toEqual([
            ["collaborator-1", { feature: "sub_agent", model: "gpt-4o", organizationId: null, outcome: "completed", tokens: 25 }],
        ]);
    });

    it("reports nothing when it pauses again, and hands the next one the sum", async () => {
        vi.mocked(reportRunEnd).mockClear();

        const { runMutation } = await resume({ ...BASE_CONFIG, measured: { feature: "sub_agent", tokens: 20 } }, [counted, pausedAgain]);
        const recorded = runMutation.mock.calls.find((call) => (call as unknown[])[0] === internal.chat.tool_permissions.recordPendingToolApprovals);

        expect(reportRunEnd).not.toHaveBeenCalled();
        expect((recorded as unknown[] | undefined)?.[1]).toMatchObject({ config: { measured: { feature: "sub_agent", tokens: 25 } } });
    });

    it("reports a continuation whose model call failed once, as failed, with what the run had used before", async () => {
        vi.mocked(reportRunEnd).mockClear();

        // A sub-agent's continuation reads the steps it used, which is where the failed call shows.
        const failedSteps = Promise.reject(new Error("model call failed"));

        const config = { ...BASE_CONFIG, measured: { feature: "sub_agent", tokens: 20 }, stepsLeft: 3, subAgentRunId: "run-1" } as unknown as ToolRunConfig;

        await expect(resume(config, [reply], true, true, failedSteps as never)).rejects.toThrow("model call failed");

        expect(vi.mocked(reportRunEnd).mock.calls.map((call) => [call[2].feature, call[2].outcome])).toEqual([["sub_agent", "failed"]]);
    });

    it("names a run paused before the name was kept by what started it", async () => {
        vi.mocked(reportRunEnd).mockClear();
        await resume(BASE_CONFIG, [reply]);
        await resume({ ...BASE_CONFIG, dispatchOrigin: "outside_agent" }, [reply]);

        expect(vi.mocked(reportRunEnd).mock.calls.map((call) => call[2].feature)).toEqual(["chat", "outside_agent"]);
    });
});

describe("a tool-approval continuation", () => {
    it("builds its tools for the person who started the turn, not the owner it resumes as, so a collaborator's turn never gets `full`", async () => {
        await resume({ ...BASE_CONFIG, startedBy: "collaborator-1" }, [reply]);

        expect(vi.mocked(buildAgentTools).mock.calls[0]?.[1]).toMatchObject({ permissionModeUserId: "collaborator-1", userId: "owner-1" });
    });

    it("names nobody for a snapshot that does not say who started the turn", async () => {
        await resume(BASE_CONFIG, [reply]);

        expect(vi.mocked(buildAgentTools).mock.calls[0]?.[1]).toMatchObject({ permissionModeUserId: "" });
    });

    it("extracts only the steers it took after the pause, leaving the prompt and earlier steers to the pause", async () => {
        const { jobs } = await resume({ ...BASE_CONFIG, memory: CARRIED }, [reply]);
        const extractions = jobs(internal.memory.extract.extractMemories);

        expect(extractions).toHaveLength(1);
        expect(extractions[0]).toMatchObject({
            assistantResponse: "Here is a plan.",
            botId: "bot-1",
            // Relative dates read against when the first steer was sent, not when the continuation ran.
            messageAt: 1,
            // The steer is the whole text, so it starts at 0 and links to its message: a quote from it can be dated and linked.
            quotablePrompt: "",
            steeredFrom: 0,
            steers: [{ at: 1, from: 0, messageId: "steer-1" }],
            userMessage: "actually, vegetarian",
        });
    });

    it("hands the run's organization to the extraction it schedules, and none for a personal run", async () => {
        const inOrganization = await resume({ ...BASE_CONFIG, memory: CARRIED, organizationId: "org-1" }, [reply]);
        const personal = await resume({ ...BASE_CONFIG, memory: CARRIED }, [reply]);

        expect(inOrganization.jobs(internal.memory.extract.extractMemories)[0]).toMatchObject({ organizationId: "org-1" });
        expect(personal.jobs(internal.memory.extract.extractMemories)[0]).not.toHaveProperty("organizationId");
    });

    it("extracts the exchange once in all: the prompt and the earlier steer at the pause, the later steer after it", async () => {
        const runAfter = vi.fn(async () => "job");

        pauseRun(runAfter);

        const { jobs } = await resume({ ...BASE_CONFIG, memory: CARRIED }, [reply]);
        const texts = [
            ...runAfter.mock.calls.filter((call) => (call as unknown[])[1] === internal.memory.extract.extractMemories).map((call) => (call as unknown[])[2]),
            ...jobs(internal.memory.extract.extractMemories),
        ].map((job) => (job as { userMessage: string }).userMessage);

        expect(texts).toStrictEqual(["Plan my dinner\n\nno nuts", "actually, vegetarian"]);
    });

    it("extracts nothing when it took no steer, the run that paused was not mined, or memory was switched off meanwhile", async () => {
        const quiet = await resume({ ...BASE_CONFIG, memory: CARRIED }, [reply], true, false);

        expect(jobs0(quiet)).toHaveLength(0);
        expect(jobs0(await resume(BASE_CONFIG, [reply]))).toHaveLength(0);
        expect(jobs0(await resume({ ...BASE_CONFIG, memory: CARRIED }, [reply], false))).toHaveLength(0);
    });

    it("reads the settings it gates on under the organization the run is in, and under none for a personal run", async () => {
        const preferenceQueries = ({ ctx }: { ctx: Record<string, unknown> }) => {
            const calls = (ctx["runQuery"] as ReturnType<typeof vi.fn>).mock.calls as [unknown, unknown][];
            const reads = calls.filter(([ref]) => ref === internal.auth.functions.getUserPreferencesQuery);

            return reads.map(([, args]) => args);
        };

        // The read after the reply gates on memory and summaries; it names the thread too, so a chat filed in an organization is read in its space.
        expect(preferenceQueries(await resume({ ...BASE_CONFIG, memory: CARRIED, organizationId: "org-1" }, [reply]))).toContainEqual({
            organizationId: "org-1",
            threadId: expect.any(String),
            userId: "owner-1",
        });
        expect(preferenceQueries(await resume({ ...BASE_CONFIG, memory: CARRIED }, [reply])).every((args) => !("organizationId" in (args as object)))).toBe(
            true,
        );
    });

    it("still returns its pause when the bookkeeping after the reply fails, so a run that waits again is not failed", async () => {
        const { outcome } = await resume({ ...BASE_CONFIG, memory: CARRIED }, [pausedAgain], true, true, [], true);

        expect(outcome).toMatchObject({ paused: true, stopped: false });
    });

    it("extracts nothing when it pauses again with no text yet, and hands the next approval the same snapshot", async () => {
        const { jobs, runMutation } = await resume({ ...BASE_CONFIG, memory: CARRIED }, [pausedAgain]);

        expect(jobs(internal.memory.extract.extractMemories)).toHaveLength(0);

        const recorded = runMutation.mock.calls.find((call) => (call as unknown[])[0] === internal.chat.tool_permissions.recordPendingToolApprovals);

        expect((recorded as unknown[] | undefined)?.[1]).toMatchObject({ config: { memory: CARRIED } });
    });

    it("hands the next approval the scopes it listed learned procedures from, so a second pause still offers procedure_read", async () => {
        const procedureScopes = [{ botId: null, projectId: null }];
        const { runMutation } = await resume({ ...BASE_CONFIG, procedureScopes } as ToolRunConfig, [pausedAgain]);
        const recorded = runMutation.mock.calls.find((call) => (call as unknown[])[0] === internal.chat.tool_permissions.recordPendingToolApprovals);

        expect((recorded as unknown[] | undefined)?.[1]).toMatchObject({ config: { procedureScopes } });
    });

    it("runs a sub-agent child headless and hands its next approval what is left of its budget; an interactive one neither", async () => {
        const recordedConfig = (runMutation: ReturnType<typeof vi.fn>) =>
            (runMutation.mock.calls.find((call) => (call as unknown[])[0] === internal.chat.tool_permissions.recordPendingToolApprovals) as unknown[])[1];
        const child = await resume({ ...BASE_CONFIG, stepsLeft: 3, subAgentRunId: "run-1" } as ToolRunConfig, [pausedAgain], true, true, [{}], false, 42);

        expect(child.ctx.headless).toBe(true);
        // The pause is bound to the resume the continuation runs under, and the run's answer (refused here) comes back.
        expect(recordedConfig(child.runMutation)).toMatchObject({ config: { stepsLeft: 2 }, subAgentResumedWith: 42 });
        expect(child.outcome).toMatchObject({ paused: true, subAgentWaits: false });

        const chat = await resume(BASE_CONFIG, [pausedAgain], true, true, [{}]);

        expect(chat.ctx.headless).toBeUndefined();
        expect((recordedConfig(chat.runMutation) as { config: object }).config).not.toHaveProperty("stepsLeft");
        expect(recordedConfig(chat.runMutation)).not.toHaveProperty("subAgentResumedWith");
        expect(chat.outcome).not.toHaveProperty("subAgentWaits");
    });

    it("records no pause for a request a sub-agent child's continuation saved on its last step, which no step is left to answer", async () => {
        const recorded = (runMutation: ReturnType<typeof vi.fn>) =>
            runMutation.mock.calls.some((call) => (call as unknown[])[0] === internal.chat.tool_permissions.recordPendingToolApprovals);
        const lastStep = await resume({ ...BASE_CONFIG, stepsLeft: 1, subAgentRunId: "run-1" } as ToolRunConfig, [pausedAgain], true, true, [{}]);

        expect(recorded(lastStep.runMutation)).toBe(false);

        // With a step to spare it pauses as before.
        const spare = await resume({ ...BASE_CONFIG, stepsLeft: 2, subAgentRunId: "run-1" } as ToolRunConfig, [pausedAgain], true, true, [{}]);

        expect(recorded(spare.runMutation)).toBe(true);
    });

    it("hands the next approval the permission keys and fingerprints of the tools IT offered, not the first run's", async () => {
        const rebuilt = {
            mcpToolFingerprints: { mcp_docs__search: "new" },
            mcpToolOrigins: { mcp_docs__search: "docs-work" },
            permissionKeys: { mcp_docs__search: "mcp:docs (work):search" },
        };

        vi.mocked(buildAgentTools).mockImplementationOnce(async () => {
            return { autoApprovals: {}, mcpClients: [], mcpLabels: {}, mcpServerNames: [], repeatable: [], requiresApproval: [], tools: {}, ...rebuilt };
        });

        const { runMutation } = await resume(
            { ...BASE_CONFIG, mcpToolFingerprints: { mcp_docs__search: "old" }, toolPermissionKeys: { mcp_docs__search: "mcp:docs:search" } },
            [pausedAgain],
        );
        const recorded = runMutation.mock.calls.find((call) => (call as unknown[])[0] === internal.chat.tool_permissions.recordPendingToolApprovals);

        expect((recorded as unknown[] | undefined)?.[1]).toMatchObject({
            config: { mcpToolFingerprints: rebuilt.mcpToolFingerprints, mcpToolOrigins: rebuilt.mcpToolOrigins, toolPermissionKeys: rebuilt.permissionKeys },
        });
    });
});

const jobs0 = (run: { jobs: (ref: unknown) => unknown[] }) => run.jobs(internal.memory.extract.extractMemories);

describe("who started the turn a continuation resumes", () => {
    const resumeWith = async (config: ToolRunConfig) => {
        const ctx: Record<string, unknown> & { startedBy?: string } = {
            runMutation: vi.fn(async () => null),
            runQuery: vi.fn(async (ref: unknown) => {
                if (ref === internal.chat.tool_permissions.getPendingToolApproval) {
                    return { toolName: null };
                }

                if (ref === internal.auth.functions.getUserPreferencesQuery) {
                    return { memoryEnabled: false };
                }

                return ref === internal.auth.functions.getDecryptedProviderKeysQuery ? {} : null;
            }),
            scheduler: { runAfter: vi.fn(async () => "job") },
        };
        let seen: string | undefined;
        const agent = {
            approveToolCall: vi.fn(async () => {
                seen = ctx.startedBy;

                return {
                    consumeStream: async () => {},
                    fullStream: (async function* none() {})(),
                    order: 2,
                    promptMessageId: "tool-result-1",
                    savedMessages: [],
                };
            }),
            options: {},
        };

        vi.mocked(getAgent).mockResolvedValue(agent as never);
        await resumeApprovedRun(ctx as never, {
            approvalId: "approval-1",
            approved: true,
            config,
            streamId: "stream-1",
            threadId: "thread-1",
            userId: "owner-1",
        });

        return seen;
    };

    it("is the starter the snapshot names, not the owner the continuation runs as", async () => {
        expect(await resumeWith({ ...BASE_CONFIG, startedBy: "collaborator-1" })).toBe("collaborator-1");
    });

    it("is nobody for a snapshot that does not say", async () => {
        expect(await resumeWith(BASE_CONFIG)).toBeUndefined();
    });
});

describe(mayExtractMemory, () => {
    const thread = { lockedAt: undefined };

    it("mines the owner's own prompt, and never a guest's note the owner sent on", () => {
        expect(mayExtractMemory(true, thread, { message: { content: [{ text: "I live in Berlin", type: "text" }], role: "user" } })).toBe(true);
        expect(mayExtractMemory(true, thread, { message: { content: [guestTextPart("I live in Berlin", "note-1")], role: "user" } })).toBe(false);
    });
});

describe("a continuation that offers instruction_read again", () => {
    const resumeWithProject = async (byOthers: boolean) => {
        const runMutation = vi.fn(async (ref: unknown) => (ref === internal.chat.tool_permissions.recordPendingToolApprovals ? false : null));
        const runQuery = vi.fn(async (ref: unknown) => {
            if (ref === internal.projects.functions.getProjectContextForRun) {
                return { byOthers, instructions: [{ content: "A rule.", description: "When deploying", id: "r1", title: "Deploy" }], text: null };
            }

            if (ref === internal.chat.tool_permissions.getPendingToolApproval) {
                return { toolName: null };
            }

            if (ref === internal.auth.functions.getDecryptedProviderKeysQuery) {
                return {};
            }

            return ref === internal.auth.functions.getUserPreferencesQuery ? { memoryEnabled: false, timezone: "UTC" } : null;
        });
        const agent = {
            approveToolCall: vi.fn(async () => {
                return {
                    consumeStream: async () => {},
                    fullStream: (async function* none() {})(),
                    order: 2,
                    promptMessageId: "tool-result-1",
                    savedMessages: [reply],
                    steps: Promise.resolve([]),
                };
            }),
            options: {},
        };

        vi.mocked(getAgent).mockResolvedValue(agent as never);

        await resumeApprovedRun(
            { runMutation, runQuery, scheduler: { runAfter: vi.fn(async () => "job") } } as never,
            {
                approvalId: "approval-1",
                approved: true,
                config: { ...BASE_CONFIG, projectId: "project-1", toolNames: ["instruction_read"] } as ToolRunConfig,
                streamId: "stream-1",
                threadId: "thread-1",
                userId: "owner-1",
            },
            { steerable: false },
        );

        return runMutation.mock.calls.filter((call) => (call as unknown[])[0] === internal.agent.others_words_mark.markOthersWordsOfRun);
    };

    it("marks the chat before the files are read again when they now hold another member's words, and not for the owner's own", async () => {
        expect(await resumeWithProject(true)).toStrictEqual([
            [internal.agent.others_words_mark.markOthersWordsOfRun, { threadId: "thread-1", userId: "owner-1" }],
        ]);
        expect(await resumeWithProject(false)).toStrictEqual([]);
    });
});
