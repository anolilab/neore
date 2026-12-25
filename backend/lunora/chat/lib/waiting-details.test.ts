/**
 * What the sidebar learns about a chat that waits for the person (`getWaitingDetails`), and the one writer of the text it shows
 * (`recordPendingToolApprovals`).
 */
import { lunoraTest } from "@lunora/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../../schema";
import { getWaitingDetails } from "../composite";
import { recordPendingToolApprovals } from "../tool-permissions";
import { PENDING_APPROVAL_TTL_MS } from "./tool-approval-cleanup";
import { loadWaitingDetails, WAITING_DETAILS_READ_LIMIT } from "./waiting-details";

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: { id: "org-1" }, id: context.auth.userId, userId: context.auth.userId } : null,
    };
});

vi.mock("../../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../../lib/crpc-auth-helpers")>()),
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

vi.mock("../../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../../auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
});

const OWNER = "user-owner";
const OTHER = "user-other";
const NOW = 10 * PENDING_APPROVAL_TTL_MS;

const CONFIG = {
    autoMediaEnrichment: false,
    instructions: "system prompt",
    mcpServerNames: [],
    model: "test-model",
    researchDepth: "balanced" as const,
    searchMode: "chat",
    shouldAutoContinue: false,
    toolNames: [],
};

let harness: ReturnType<typeof lunoraTest>;

const run = <T>(body: (ctx: any) => Promise<T>): Promise<T> => harness.run(body as never);

const addThread = (userId: string, fields: Record<string, unknown> = {}): Promise<string> =>
    run(async (ctx) => (await ctx.db.insert("threads", { createdAt: 1, status: "active", title: "chat", updatedAt: 1, userId, ...fields })) as string);

let sequence = 0;

const addRequest = (userId: string, threadId: string, createdAt: number, fields: Record<string, unknown> = {}) =>
    run(async (ctx) => {
        sequence += 1;

        return await ctx.db.insert("toolApprovalRuns", {
            approvalId: `approval-${sequence}`,
            config: CONFIG,
            createdAt,
            status: "pending",
            threadId,
            userId,
            ...fields,
        });
    });

type Waiting = { chats: { count: number; preview?: string; since: number; threadId: string }[]; commandWaits: number; complete: boolean };

// The loader over the unguarded harness: row-level security hides other people's rows in a call made as someone, so only this shows
// whether the handler's own scoping holds.
const waitingFor = async (userId: string): Promise<Waiting> => await run(async (ctx) => await loadWaitingDetails(ctx, userId, NOW));

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

describe("getWaitingDetails", () => {
    it("answers the signed-in caller's chats", async () => {
        vi.spyOn(Date, "now").mockReturnValue(NOW);

        const thread = await addThread(OWNER);

        await addRequest(OWNER, thread, NOW - 1000, { preview: "Which region?" });
        await addRequest(OTHER, await addThread(OTHER), NOW - 1000, { preview: "Theirs?" });

        const answer = await harness.withIdentity({ userId: OWNER } as never).query(getWaitingDetails as never, {} as never);

        expect(answer).toEqual({ chats: [{ count: 1, preview: "Which region?", since: NOW - 1000, threadId: thread }], commandWaits: 0, complete: true });
        vi.restoreAllMocks();
    });

    it("counts a chat's waiting requests, dates it from the oldest, and shows a question when every request is one", async () => {
        const thread = await addThread(OWNER);

        await addRequest(OWNER, thread, NOW - 3000, { pauseId: "pause-1", preview: "Which region?" });
        await addRequest(OWNER, thread, NOW - 5000, { pauseId: "pause-1", preview: "Which size?" });

        expect(await waitingFor(OWNER)).toEqual({
            chats: [{ count: 2, preview: "Which size?", since: NOW - 5000, threadId: thread }],
            commandWaits: 0,
            complete: true,
        });
    });

    it("counts and dates only the newest pause: a request left over from an earlier one can no longer be answered", async () => {
        const thread = await addThread(OWNER);
        const beforePauseIds = await addThread(OWNER);

        // Of two requests one was answered; the run went on and stopped again to ask a question.
        await addRequest(OWNER, thread, NOW - 9000, { pauseId: "pause-1", resolvedAt: NOW - 8000, status: "approved" });
        await addRequest(OWNER, thread, NOW - 9000, { pauseId: "pause-1" });
        await addRequest(OWNER, thread, NOW - 1000, { pauseId: "pause-2", preview: "Which region?" });
        await addRequest(OWNER, beforePauseIds, NOW - 7000);
        await addRequest(OWNER, beforePauseIds, NOW - 2000);
        await addRequest(OWNER, beforePauseIds, NOW - 2000);

        const { chats } = await waitingFor(OWNER);
        const byThread = new Map(chats.map((chat) => [chat.threadId, chat]));

        expect(byThread.get(thread)).toEqual({ count: 1, preview: "Which region?", since: NOW - 1000, threadId: thread });
        expect(byThread.get(beforePauseIds)).toEqual({ count: 2, since: NOW - 2000, threadId: beforePauseIds });
    });

    it("counts the chats that wait only for a command on the caller's computer, locked ones too, and leaves out the ones that no longer do", async () => {
        const asks = await addThread(OWNER, { inputNeededUntil: NOW + 1 });

        await addRequest(OWNER, asks, NOW - 1000, { preview: "Which region?" });
        await addThread(OWNER, { inputNeededUntil: NOW + 1, status: "running" });
        await addThread(OWNER, { inputNeededUntil: NOW + 1, lockedAt: 1 });
        await addThread(OWNER, { inputNeededUntil: NOW });
        await addThread(OWNER, { deleted: true, inputNeededUntil: NOW + 1 });
        await addThread(OTHER, { inputNeededUntil: NOW + 1 });

        const { chats, commandWaits } = await waitingFor(OWNER);

        expect(chats.map(({ threadId }) => threadId)).toEqual([asks]);
        expect(commandWaits).toBe(2);
    });

    it("never returns another person's requests", async () => {
        const mine = await addThread(OWNER);
        const theirs = await addThread(OTHER);

        await addRequest(OWNER, mine, NOW - 1000, { preview: "Mine?" });
        await addRequest(OTHER, theirs, NOW - 2000, { preview: "Theirs?" });

        // A foreign row that names the caller's own chat adds nothing to it.
        await addRequest(OTHER, mine, NOW - 3000, { preview: "Planted?" });

        const { chats } = await waitingFor(OWNER);

        expect(chats).toEqual([{ count: 1, preview: "Mine?", since: NOW - 1000, threadId: mine }]);
        expect(await waitingFor("user-nobody")).toEqual({ chats: [], commandWaits: 0, complete: true });
    });

    it("gives a chat that waits for an approval no text, even beside a question", async () => {
        const approval = await addThread(OWNER);
        const mixed = await addThread(OWNER);

        await addRequest(OWNER, approval, NOW - 1000);
        await addRequest(OWNER, mixed, NOW - 2000, { pauseId: "pause-1", preview: "Which one?" });
        await addRequest(OWNER, mixed, NOW - 1500, { pauseId: "pause-1" });

        const { chats } = await waitingFor(OWNER);
        const byThread = new Map(chats.map((chat) => [chat.threadId, chat]));

        expect(byThread.get(approval)).toEqual({ count: 1, since: NOW - 1000, threadId: approval });
        expect(byThread.get(mixed)).toEqual({ count: 2, since: NOW - 2000, threadId: mixed });
    });

    it("answers since and count, never the question, for a chat locked after the request", async () => {
        const thread = await addThread(OWNER);

        await addRequest(OWNER, thread, NOW - 1000, { preview: "Private?" });
        await run(async (ctx) => await ctx.db.patch("threads", thread, { lockedAt: NOW }));

        const { chats } = await waitingFor(OWNER);

        expect(chats).toEqual([{ count: 1, since: NOW - 1000, threadId: thread }]);
    });

    it("gives no text for a sub-agent's question while the lead chat is locked", async () => {
        const parent = await addThread(OWNER);
        const child = await addThread(OWNER);
        const runId = await run(
            async (ctx) =>
                await ctx.db.insert("subAgentRuns", {
                    childThreadId: child,
                    createdAt: 1,
                    depth: 1,
                    parentThreadId: parent,
                    status: "awaiting",
                    task: "Tidy up",
                    userId: OWNER,
                }),
        );

        await addRequest(OWNER, child, NOW - 1000, { config: { ...CONFIG, subAgentRunId: runId }, preview: "Delete the backups?" });
        const open = await waitingFor(OWNER);

        expect(open.chats).toEqual([{ count: 1, preview: "Delete the backups?", since: NOW - 1000, threadId: child }]);

        await run(async (ctx) => await ctx.db.patch("threads", parent, { lockedAt: NOW }));

        const locked = await waitingFor(OWNER);

        expect(locked.chats).toEqual([{ count: 1, since: NOW - 1000, threadId: child }]);
    });

    it("leaves out a request past its answer window, and a chat that is gone or being deleted", async () => {
        const expired = await addThread(OWNER);
        const deleted = await addThread(OWNER, { deleted: true });
        const deleting = await addThread(OWNER, { deletingAt: NOW });
        const live = await addThread(OWNER);

        await addRequest(OWNER, expired, NOW - PENDING_APPROVAL_TTL_MS - 1, { preview: "Old?" });
        await addRequest(OWNER, deleted, NOW - 1000, { preview: "Deleted?" });
        await addRequest(OWNER, deleting, NOW - 1000, { preview: "Deleting?" });
        await addRequest(OWNER, "missing-thread", NOW - 1000, { preview: "Missing?" });
        await addRequest(OWNER, live, NOW - PENDING_APPROVAL_TTL_MS, { preview: "Still open?" });

        const { chats } = await waitingFor(OWNER);

        expect(chats.map((chat) => chat.threadId)).toEqual([live]);
    });

    it("says when the read was cut short and then shows no text", async () => {
        const threads = await Promise.all(Array.from({ length: WAITING_DETAILS_READ_LIMIT + 1 }, () => addThread(OWNER)));

        for (const [index, thread] of threads.entries()) {
            await addRequest(OWNER, thread, NOW - 10_000 + index, { preview: "Question?" });
        }

        const { chats, complete } = await waitingFor(OWNER);

        expect(complete).toBe(false);
        expect(chats).toHaveLength(WAITING_DETAILS_READ_LIMIT);
        // What is lost is the oldest request, not the pause a chat waits on now.
        expect(chats.map((chat) => chat.threadId)).toEqual(threads.slice(1));
        expect(chats.every((chat) => chat.preview === undefined)).toBe(true);
    });
});

describe("recordPendingToolApprovals", () => {
    it("keeps a preview for a question only, never for an approval, a secret card or a sign-in", async () => {
        const threadId = await addThread(OWNER);

        await run(
            async (ctx) =>
                await ctx.runMutation(recordPendingToolApprovals, {
                    approvalIds: ["question", "tool", "secret", "sign-in"],
                    askUserApprovalIds: ["question", "secret"],
                    config: CONFIG,
                    connectorSignIns: [{ approvalId: "sign-in", slug: "github" }],
                    questionPreviews: ["question", "tool", "secret", "sign-in"].map((approvalId) => {
                        return { approvalId, preview: `about ${approvalId}` };
                    }),
                    secretApprovalIds: ["secret"],
                    threadId,
                    userId: OWNER,
                }),
        );

        const rows = await run(async (ctx) => await ctx.db.query("toolApprovalRuns").collect());

        expect(Object.fromEntries(rows.map((row: { approvalId: string; preview?: string }) => [row.approvalId, row.preview]))).toEqual({
            question: "about question",
            secret: undefined,
            "sign-in": undefined,
            tool: undefined,
        });
    });
});
