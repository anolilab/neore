/**
 * A recovered reply writes its memory under the thread's bot only when the replying user owns that bot, as a live run does
 * (`getBotForRun` in `agent-run.ts`). A collaborator's recovered turn must not be scoped to the owner's bot.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

import { internal } from "../../_generated/internal";
import { afterRun } from "./agent-run";
import { recoverFinishedReply } from "./recover-finished-reply";

vi.mock("./agent-run", () => {
    return { afterRun: vi.fn(), mayExtractMemory: () => true, stampSavedToolCalls: vi.fn() };
});
const shardReads = vi.hoisted(() => [] as unknown[]);

vi.mock("../../lib/cross-shard", () => {
    return {
        callOnShard: async (_reference: unknown, args: unknown) => {
            shardReads.push(args);

            return { memoryEnabled: true };
        },
    };
});

const reply = { goal: false, messageId: "m1", replyRowIds: ["r1"], threadId: "t1", userId: "collaborator", userPrompt: "hi" };

const contextWithBot = (bot: unknown, thread: Record<string, unknown> | undefined) => {
    const runQuery = async (ref: unknown) => {
        if (ref === internal.agent.messages.getMessagesByIdsUnfiltered) {
            return [{ _id: "r1" }];
        }

        if (ref === internal.agent.threads.getThreadInternal) {
            return thread ?? { _id: "t1" };
        }

        if (ref === internal.chat.functions.getThreadSettings) {
            return { botId: "bot-of-owner" };
        }

        if (ref === internal.bots.functions.getBotForRun) {
            return bot;
        }

        return null;
    };

    return {
        runMutation: async () => undefined,
        runQuery,
        scheduler: { runAfter: async () => undefined },
    };
};

beforeEach(() => {
    vi.mocked(afterRun).mockClear();
    shardReads.length = 0;
});

describe("recoverFinishedReply organization policy", () => {
    it("reads the person's settings under the thread's organization, the one a temporary chat started in, and none for a personal chat", async () => {
        await recoverFinishedReply(contextWithBot(null, { _id: "t1", organizationId: "org-1" }) as never, reply);
        await recoverFinishedReply(contextWithBot(null, { _id: "t1", capOrganizationId: "org-2" }) as never, reply);
        await recoverFinishedReply(contextWithBot(null, undefined) as never, reply);
        // An unstamped thread takes the organization the run started in; a stamped one keeps its own.
        await recoverFinishedReply(contextWithBot(null, undefined) as never, { ...reply, organizationId: "org-3" });
        await recoverFinishedReply(contextWithBot(null, { _id: "t1", organizationId: "org-1" }) as never, { ...reply, organizationId: "org-3" });

        expect(shardReads).toEqual([
            { organizationId: "org-1", userId: "collaborator" },
            { organizationId: "org-2", userId: "collaborator" },
            { userId: "collaborator" },
            { organizationId: "org-3", userId: "collaborator" },
            { organizationId: "org-1", userId: "collaborator" },
        ]);
    });
});

describe("recoverFinishedReply policy owner", () => {
    it("sends the thread owner to the extraction job as it does to the preference read, and none when the thread is unknown", async () => {
        await recoverFinishedReply(contextWithBot(null, { _id: "t1", organizationId: "org-1", userId: "owner" }) as never, reply);
        await recoverFinishedReply(contextWithBot(null, undefined) as never, reply);

        expect(shardReads[0]).toEqual({ organizationId: "org-1", policyUserId: "owner", userId: "collaborator" });
        expect(vi.mocked(afterRun).mock.calls[0]?.[1]).toMatchObject({ organizationId: "org-1", policyUserId: "owner", userId: "collaborator" });
        expect(vi.mocked(afterRun).mock.calls[1]?.[1]).not.toHaveProperty("policyUserId");
    });
});

describe("recoverFinishedReply bot scope", () => {
    it("does not scope a collaborator's recovered memory to a bot they do not own", async () => {
        await recoverFinishedReply(contextWithBot(null, undefined) as never, reply);

        expect(vi.mocked(afterRun).mock.calls[0]?.[1]).not.toHaveProperty("botId");
    });

    it("scopes the recovered memory to the bot when the replying user owns it", async () => {
        await recoverFinishedReply(contextWithBot({ computerEnabled: false, instructions: "", model: "m", name: "Chef" }, undefined) as never, reply);

        expect(vi.mocked(afterRun).mock.calls[0]?.[1]).toMatchObject({ botId: "bot-of-owner" });
    });
});
