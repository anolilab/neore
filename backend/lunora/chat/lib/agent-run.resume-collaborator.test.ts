/**
 * A tool-approval continuation runs as the thread's owner, for the person who started the turn it continues (`config.startedBy`).
 * That person's own memory, idle-note and resume switches live on their own shard, so each of the continuation's three reads of
 * them (its preferences, the paused run's procedures list and the bookkeeping after its reply) goes there for `startedBy`. The
 * harness is one database for every shard: these assert on the arguments of the cross-shard call.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { internal } from "../../_generated/internal";
import { callOnShard } from "../../lib/cross-shard";
import { resumeApprovedRun } from "./agent-run";
import { buildAgentTools } from "./agent-tools";
import getAgent from "./get-agent";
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
vi.mock("../../lib/cross-shard", () => {
    return { callOnShard: vi.fn() };
});
vi.mock("./get-agent", () => {
    return { default: vi.fn() };
});
vi.mock("./agent-tools", () => {
    return {
        // A run whose tools are all removed never awaits its procedures list; this one does, so its read is seen.
        buildAgentTools: vi.fn(async (_ctx: unknown, options: { procedures?: Promise<unknown> }) => {
            await options.procedures;

            return { mcpClients: [], mcpLabels: {}, mcpServerNames: [], permissionKeys: {}, tools: {} };
        }),
    };
});

const OWNER = "user-owner";
const COLLABORATOR = "user-collaborator";
const ORG = "org-1";
const THREAD = "thread-1";

const COLLABORATOR_READ = [{ organizationId: ORG, policyUserId: OWNER, userId: COLLABORATOR }, { shardKey: COLLABORATOR }];

/** The procedures lists the last continuation read. */
const listed: unknown[] = [];

/** What the last continuation's first step answered for the history it was given (`undefined`: sent as saved). */
let firstStep: unknown;

/** What a paused run saved before it paused: a memory search that found something. */
const HISTORY = [
    {
        content: [{ input: { query: "allergies" }, toolCallId: "call-1", toolName: "searchMemory", type: "tool-call" }],
        role: "assistant",
    },
    {
        content: [
            {
                output: { type: "json", value: { memories: [{ memory: "The user is allergic to peanuts" }] } },
                toolCallId: "call-1",
                toolName: "searchMemory",
                type: "tool-result",
            },
        ],
        role: "tool",
    },
];

const resume = async (extra: { ownerMemoryOn?: boolean; senderUnreadable?: boolean; startedBy: string; steerable?: boolean; withProcedures?: boolean }) => {
    const runQuery = vi.fn(async (reference: unknown, args: { userId?: string }) => {
        switch (reference) {
            case internal.agent.threads.getThreadInternal: {
                return { _id: THREAD, organizationId: ORG, userId: OWNER };
            }
            case internal.auth.functions.getDecryptedProviderKeysQuery: {
                return {};
            }
            case internal.auth.functions.getUserPreferencesQuery: {
                if (extra.senderUnreadable && args.userId === COLLABORATOR) {
                    throw new Error("settings unreadable");
                }

                return { backupModels: [], learnedSkillsEnabled: true, memoryEnabled: extra.ownerMemoryOn !== false, threadSummariesEnabled: false };
            }
            case internal.chat.tool_permissions.getPendingToolApproval: {
                return { toolName: null };
            }
            case internal.skills.learned_run.listRunProcedures: {
                listed.push(reference);

                return [];
            }
            default: {
                return null;
            }
        }
    });
    const agent = {
        approveToolCall: vi.fn(
            async (_ctx: unknown, _thread: unknown, _approval: unknown, streamTextArgs: { prepareStep?: (step: unknown) => Promise<unknown> }) => {
                firstStep = await streamTextArgs.prepareStep?.({ messages: HISTORY, stepNumber: 0 });

                return {
                    consumeStream: async () => {},
                    fullStream: (async function* none() {})(),
                    order: 2,
                    promptMessageId: "tool-result-1",
                    savedMessages: [],
                    steps: Promise.resolve([]),
                };
            },
        ),
        options: {},
    };

    vi.mocked(getAgent).mockResolvedValue(agent as never);
    vi.mocked(buildAgentTools).mockClear();

    const config = {
        autoMediaEnrichment: false,
        mcpServerNames: [],
        model: "gpt-4o",
        organizationId: ORG,
        searchMode: "chat",
        startedBy: extra.startedBy,
        toolNames: extra.withProcedures ? ["procedure_read"] : [],
        ...(extra.withProcedures && { procedureScopes: [] }),
    } as unknown as ToolRunConfig;

    await resumeApprovedRun(
        { runMutation: vi.fn(async () => null), runQuery, scheduler: { runAfter: vi.fn(async () => "job") } } as never,
        { approvalId: "approval-1", approved: true, config, streamId: "stream-1", threadId: THREAD, userId: OWNER },
        { steerable: extra.steerable === true },
    );

    const { calls } = vi.mocked(callOnShard).mock;

    return calls.filter(([reference]) => reference === internal.auth.functions.getManagedPreferencesQuery).map(([, args, options]) => [args, options]);
};

beforeEach(() => {
    listed.length = 0;
    firstStep = undefined;
    vi.mocked(callOnShard).mockReset();
    vi.mocked(callOnShard).mockResolvedValue({ memoryEnabled: true, resumeInterruptedRuns: true, threadSummariesEnabled: true } as never);
});

describe("a tool-approval continuation started by a collaborator", () => {
    it("reads the continuation's preferences on the collaborator's shard", async () => {
        expect(await resume({ startedBy: COLLABORATOR })).toStrictEqual([COLLABORATOR_READ]);
    });

    it("lists the paused run's procedures on the same read, not a second one", async () => {
        expect(await resume({ startedBy: COLLABORATOR, withProcedures: true })).toStrictEqual([COLLABORATOR_READ]);
        expect(listed).toHaveLength(1);
    });

    it("reads the bookkeeping after its reply for them too", async () => {
        // The continuation's own preferences, then the settings that gate its memory extraction and idle notes.
        expect(await resume({ startedBy: COLLABORATOR, steerable: true })).toStrictEqual([COLLABORATOR_READ, COLLABORATOR_READ]);
    });

    it("reads nothing across shards when the owner started the turn", async () => {
        expect(await resume({ startedBy: OWNER, steerable: true, withProcedures: true })).toStrictEqual([]);
    });

    // The owner's chat is replayed on the owner's own opt-in too: a collaborator's grant lapsing leaves the chat the owner's alone.
    describe("replaying the memory results the paused run saved", () => {
        const placeholder = { memories: [], unavailable: "not_private" };

        it("withholds them when the owner's memory is off, though the collaborator's is on", async () => {
            await resume({ ownerMemoryOn: false, startedBy: COLLABORATOR });

            expect(firstStep).toMatchObject({
                messages: [expect.anything(), { content: [{ output: { type: "json", value: placeholder }, toolCallId: "call-1" }] }],
            });
            expect(JSON.stringify(firstStep)).not.toContain("allergic to peanuts");
        });

        it("sends them as saved when both are on", async () => {
            await resume({ startedBy: COLLABORATOR });

            expect(firstStep).toBeUndefined();
        });

        it("withholds them when the collaborator's memory is off and the owner's is on", async () => {
            vi.mocked(callOnShard).mockResolvedValue({ memoryEnabled: false, resumeInterruptedRuns: true, threadSummariesEnabled: true } as never);

            await resume({ startedBy: COLLABORATOR });

            expect(JSON.stringify(firstStep)).not.toContain("allergic to peanuts");
        });

        it("withholds them when the collaborator's switches cannot be read at all", async () => {
            vi.mocked(callOnShard).mockRejectedValue(new Error("shard unreachable"));

            await resume({ senderUnreadable: true, startedBy: COLLABORATOR });

            expect(JSON.stringify(firstStep)).not.toContain("allergic to peanuts");
        });

        it("lists no procedures of the owner's when the owner's memory is off", async () => {
            await resume({ ownerMemoryOn: false, startedBy: COLLABORATOR, withProcedures: true });

            expect(listed).toHaveLength(0);
        });
    });
});
