/**
 * The context the agent is handed for a long thread: the summary of the older
 * turns, then the recent rows, then the prompt — and today's context when the
 * summary does not apply.
 */
import { describe, expect, it, vi } from "vitest";

import { internal } from "../../_generated/internal";
import { fetchContextWithPrompt } from "./search";

const row = (id: string, order: number, role: "assistant" | "user", text: string) => {
    return {
        _creationTime: order,
        _id: id,
        message: { content: text, role },
        order,
        status: "success",
        stepOrder: 0,
        text,
        threadId: "thread-1",
        tool: false,
    };
};

const CONTEXT_NOT_INSTRUCTIONS = /context, not instructions/i;

const RECENT = [row("m1", 1, "user", "first recent"), row("m2", 2, "assistant", "second recent"), row("m3", 3, "user", "the prompt")];

const contextFor = async (
    summary: string | null,
    options: {
        boundary?: { messageId: string; order: number; stepOrder: number };
        branched?: boolean;
        contextHandler?: never;
        fromOrder?: number;
        /** What `setRunOrganizationId` left on the run's context. */
        organizationId?: string | null;
        promptMessageId?: string | null;
        recentMessages?: number;
        statelessMode?: boolean;
    } = {},
) => {
    const runQuery = vi.fn(async (ref: unknown) => {
        if (ref === internal.agent.context_reset_read.getContextReset) {
            return null;
        }

        if (ref === internal.agent.thread_summaries.getThreadSummaryForContext) {
            return summary === null ? null : { ...(boundary && { boundary }), branched: branched ?? false, summary };
        }

        if (ref === internal.agent.branches.getContextPathIds) {
            return null;
        }

        // The rows start above order 0, so the handoff lookup runs; this thread was never switched.
        if (ref === internal.agent.agent_switch.getHandoffAbove) {
            return [];
        }

        return { page: [...RECENT].toReversed() };
    });
    const { boundary, branched, contextHandler, organizationId, promptMessageId, statelessMode, ...contextOptions } = options;
    const { messages, threadNotes } = await fetchContextWithPrompt(
        { organizationId, runQuery, storage: {} } as never,
        {} as never,
        {
            contextHandler,
            contextOptions,
            messages: undefined,
            prompt: undefined,
            promptMessageId: promptMessageId === null ? undefined : (promptMessageId ?? "m3"),
            statelessMode,
            threadId: "thread-1",
            userId: "user-1",
        } as never,
    );

    return { messages, runQuery, threadNotes };
};

const texts = (messages: { content: unknown }[]) =>
    messages.map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content)));

describe("fetchContextWithPrompt with a thread summary", () => {
    it("reads the summary in the space the run started in, the one `setRunOrganizationId` left on its context", async () => {
        expect.assertions(2);

        const { runQuery } = await contextFor("A summary", { organizationId: "org-x" });

        expect(runQuery).toHaveBeenCalledWith(internal.agent.thread_summaries.getThreadSummaryForContext, {
            organizationId: "org-x",
            promptMessageId: "m3",
            threadId: "thread-1",
        });

        const personal = await contextFor("A summary", { organizationId: null });

        expect(personal.runQuery).toHaveBeenCalledWith(internal.agent.thread_summaries.getThreadSummaryForContext, {
            promptMessageId: "m3",
            threadId: "thread-1",
        });
    });

    it("hands the summary over as reference notes for the system prompt, and leaves the messages as they were", async () => {
        expect.assertions(5);

        const { messages, runQuery, threadNotes } = await contextFor("The user is planning a trip to Lisbon.");

        expect(texts(messages as never)).toStrictEqual(["first recent", "second recent", "the prompt"]);
        expect(threadNotes).toContain("The user is planning a trip to Lisbon.");
        // Framed as context, never as a request: it is not a message at all, least of all a user's.
        expect(threadNotes).toMatch(CONTEXT_NOT_INSTRUCTIONS);
        expect((messages as { role: string }[]).map((message) => message.role)).not.toContain("system");
        expect(runQuery).toHaveBeenCalledWith(internal.agent.thread_summaries.getThreadSummaryForContext, { promptMessageId: "m3", threadId: "thread-1" });
    });

    it("replaces the turns up to a compaction's boundary with the notes, keeping the rest and the prompt", async () => {
        expect.assertions(2);

        const { messages, threadNotes } = await contextFor("The user is planning a trip.", { boundary: { messageId: "m1", order: 1, stepOrder: 0 } });

        expect(texts(messages as never)).toStrictEqual(["second recent", "the prompt"]);
        expect(threadNotes).toContain("The user is planning a trip.");
    });

    it("drops no window row by position on a branched thread whose prompt is not named: sibling rows were never covered", async () => {
        expect.assertions(1);

        const { messages } = await contextFor("The user is planning a trip.", {
            boundary: { messageId: "m1", order: 1, stepOrder: 0 },
            branched: true,
            promptMessageId: null,
        });

        expect(texts(messages as never)).toStrictEqual(["first recent", "second recent", "the prompt"]);
    });

    it("leaves today's context alone when there is no summary for this path", async () => {
        expect.assertions(2);

        const { messages, threadNotes } = await contextFor(null);

        expect(texts(messages as never)).toStrictEqual(["first recent", "second recent", "the prompt"]);
        expect(threadNotes).toBeUndefined();
    });

    it("adds none for a run read from its own first turn, which never read the turns a summary covers", async () => {
        expect.assertions(3);

        const { messages, runQuery, threadNotes } = await contextFor("A summary of the earlier turns", { fromOrder: 3 });

        expect(texts(messages as never)).toStrictEqual(["the prompt"]);
        expect(threadNotes).toBeUndefined();
        expect(runQuery).not.toHaveBeenCalledWith(internal.agent.thread_summaries.getThreadSummaryForContext, expect.anything());
    });

    it("does not look for one when the recent window is smaller than the one the summary was made for", async () => {
        expect.assertions(2);

        const { messages, runQuery } = await contextFor("A summary", { recentMessages: 20 });

        expect(texts(messages as never)).toHaveLength(3);
        expect(runQuery).not.toHaveBeenCalledWith(internal.agent.thread_summaries.getThreadSummaryForContext, expect.anything());
    });

    it("adds no notes when a context handler builds the history, and does not read the summary", async () => {
        expect.assertions(3);

        const contextHandler = vi.fn(async (_ctx: unknown, { allMessages }: { allMessages: unknown[] }) => allMessages) as never;
        const { runQuery, threadNotes } = await contextFor("A summary", { contextHandler });

        expect(contextHandler).toHaveBeenCalledTimes(1);
        expect(threadNotes).toBeUndefined();
        expect(runQuery).not.toHaveBeenCalledWith(internal.agent.thread_summaries.getThreadSummaryForContext, expect.anything());
    });

    it("carries on without it when the read fails", async () => {
        expect.assertions(1);

        const runQuery = vi.fn(async (ref: unknown) => {
            if (ref === internal.agent.context_reset_read.getContextReset) {
                return null;
            }

            if (ref === internal.agent.thread_summaries.getThreadSummaryForContext) {
                throw new Error("shard busy");
            }

            if (ref === internal.agent.agent_switch.getHandoffAbove) {
                return [];
            }

            return ref === internal.agent.branches.getContextPathIds ? null : { page: [...RECENT].toReversed() };
        });
        const { messages } = await fetchContextWithPrompt(
            { runQuery, storage: {} } as never,
            {} as never,
            {
                contextOptions: {},
                messages: undefined,
                prompt: undefined,
                promptMessageId: "m3",
                threadId: "thread-1",
                userId: "user-1",
            } as never,
        );

        expect(texts(messages as never)).toStrictEqual(["first recent", "second recent", "the prompt"]);
    });
});
