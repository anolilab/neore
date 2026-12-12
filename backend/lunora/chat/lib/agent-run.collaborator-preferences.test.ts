/**
 * A collaborator's turn on someone else's thread runs on the thread owner's shard, which holds no `userSettings` row for them.
 * The settings a policy manages (memory, idle-chat notes, resuming an interrupted run) are read on the collaborator's OWN shard,
 * under the thread's organization and owner; their personalization is never taken from there. The test harness is one database
 * for every shard, so these assert on the arguments of the cross-shard call, not on what it answers.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { internal } from "../../_generated/internal";
import { callOnShard } from "../../lib/cross-shard";
import { loadRunContext, readRunPreferences, resumeApprovedRun } from "./agent-run";
import { buildAgentTools } from "./agent-tools";
import getAgent from "./get-agent";
import type { ToolRunConfig } from "./tool-run-config";

vi.mock("../../lib/cross-shard", () => {
    return { callOnShard: vi.fn() };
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

const OWNER = "user-owner";
const SENDER = "user-collaborator";
const ORG = "org-1";
const THREAD = "thread-1";

/** What the thread's shard answers for the collaborator: no row of theirs, so the locks and no default. */
const LOCAL = { aboutMe: "the owner's note", backupModels: [], memoryEnabled: false, threadSummariesEnabled: false, timezone: "Europe/Berlin" };
/** What the collaborator's own shard answers: their own choices, and their personalization, which must stay there. */
const OWN = {
    aboutMe: "the collaborator's private note",
    backupModels: [],
    customInstructions: "the collaborator's instructions",
    memoryEnabled: true,
    nickname: "Colly",
    resumeInterruptedRuns: false,
    threadSummariesEnabled: true,
};

const ownerThread = (extra: Record<string, unknown> = {}) => {
    return { _id: THREAD, organizationId: ORG, userId: OWNER, ...extra };
};

const makeCtx = (thread: unknown) => {
    const runQuery = vi.fn(async (reference: unknown) => {
        switch (reference) {
            case internal.agent.threads.getThreadInternal: {
                if (thread instanceof Error) {
                    throw thread;
                }

                return thread;
            }
            case internal.auth.functions.getDecryptedProviderKeysQuery: {
                return {};
            }
            case internal.auth.functions.getUserPreferencesQuery: {
                return LOCAL;
            }
            case internal.chat.functions.getThreadSettings: {
                return null;
            }
            case internal.chat.tool_permissions.getPendingToolApproval: {
                return { toolName: null };
            }
            default: {
                return null;
            }
        }
    });

    return { runMutation: vi.fn(async () => null), runQuery, scheduler: { runAfter: vi.fn(async () => "job") } };
};

/** The arguments of every read of the sender's settings on their own shard. */
const ownShardReads = () => {
    const { calls } = vi.mocked(callOnShard).mock;

    return calls.filter(([reference]) => reference === internal.auth.functions.getUserPreferencesQuery).map(([, args, options]) => [args, options]);
};

const SENDER_READ = [{ organizationId: ORG, policyUserId: OWNER, userId: SENDER }, { shardKey: SENDER }];

beforeEach(() => {
    vi.mocked(callOnShard).mockReset();
    vi.mocked(callOnShard).mockResolvedValue(OWN as never);
});

describe(readRunPreferences, () => {
    it("reads a collaborator's own settings on their shard, under the thread's organization and owner", async () => {
        const prefs = await readRunPreferences(makeCtx(ownerThread()) as never, { organizationId: "org-started-in", threadId: THREAD, userId: SENDER });

        expect(ownShardReads()).toStrictEqual([SENDER_READ]);
        expect(prefs).toMatchObject({ memoryEnabled: true, resumeInterruptedRuns: false, threadSummariesEnabled: true });
    });

    it("takes only the three managed settings from there, never the collaborator's personalization", async () => {
        const prefs = await readRunPreferences(makeCtx(ownerThread()) as never, { threadId: THREAD, userId: SENDER });

        expect(prefs).toStrictEqual({ ...LOCAL, memoryEnabled: true, resumeInterruptedRuns: false, threadSummariesEnabled: true });
        expect(JSON.stringify(prefs)).not.toContain("collaborator's");
    });

    it("reads in the organization the run started in when the thread has none of its own", async () => {
        await readRunPreferences(makeCtx(ownerThread({ organizationId: undefined })) as never, {
            organizationId: "org-started-in",
            threadId: THREAD,
            userId: SENDER,
        });

        expect(ownShardReads()).toStrictEqual([[{ organizationId: "org-started-in", policyUserId: OWNER, userId: SENDER }, { shardKey: SENDER }]]);
    });

    it("keeps the thread shard's answer, with its locks, when the cross-shard read fails", async () => {
        vi.mocked(callOnShard).mockRejectedValue(new Error("shard unreachable"));

        await expect(readRunPreferences(makeCtx(ownerThread()) as never, { threadId: THREAD, userId: SENDER })).resolves.toStrictEqual(LOCAL);
    });

    it("reads nothing across shards for the thread's own owner, or for a thread that cannot be read", async () => {
        await readRunPreferences(makeCtx(ownerThread()) as never, { threadId: THREAD, userId: OWNER });
        await expect(readRunPreferences(makeCtx(new Error("unreadable")) as never, { threadId: THREAD, userId: SENDER })).resolves.toStrictEqual(LOCAL);

        expect(callOnShard).not.toHaveBeenCalled();
    });
});

describe("the reads of a run's preferences", () => {
    it("loadRunContext reads a collaborator's settings on their own shard", async () => {
        await loadRunContext(makeCtx(ownerThread()) as never, { organizationId: ORG, threadId: THREAD, userId: SENDER });

        expect(ownShardReads()).toStrictEqual([SENDER_READ]);
    });

    it("a resumed run reads them for its preferences, its procedures list and its bookkeeping, all on their shard", async () => {
        const ctx = makeCtx(ownerThread());
        const agent = {
            approveToolCall: vi.fn(async () => {
                return {
                    consumeStream: async () => {},
                    fullStream: (async function* none() {})(),
                    order: 2,
                    promptMessageId: "tool-result-1",
                    savedMessages: [],
                    steps: Promise.resolve([]),
                };
            }),
            options: {},
        };

        vi.mocked(getAgent).mockResolvedValue(agent as never);
        vi.mocked(buildAgentTools).mockClear();

        const config = {
            autoMediaEnrichment: false,
            mcpServerNames: [],
            memory: {},
            model: "gpt-4o",
            organizationId: ORG,
            procedureScopes: [],
            searchMode: "chat",
            toolNames: ["procedure_read"],
        } as unknown as ToolRunConfig;

        await resumeApprovedRun(
            ctx as never,
            { approvalId: "approval-1", approved: true, config, streamId: "stream-1", threadId: THREAD, userId: SENDER },
            { steerable: true },
        );

        // The resume's preferences, the paused run's procedures list, and the bookkeeping after the reply.
        expect(ownShardReads()).toStrictEqual([SENDER_READ, SENDER_READ, SENDER_READ]);
    });
});
