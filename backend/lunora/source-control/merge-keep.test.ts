/** The mark that keeps a chat open after its merge, through the real writes: whose chat, what the owner decides over, and who sees it. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { threadForViewer } from "../agent/threads";
import schema from "../schema";
import { keepAfterMerge, keepAfterMergeOffered, setKeepAfterMerge } from "./merge-keep";

const { impersonation, sessionFrom } = vi.hoisted(() => {
    const state = { by: undefined as string | undefined };

    return {
        impersonation: state,
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, impersonatedBy: state.by, userId: context.auth.userId } : null,
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});
vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: async () => {} };
});
vi.mock("../lib/audit-triggers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/audit-triggers")>()),
        auditTriggersFor: () => {
            return {};
        },
    };
});
vi.mock("../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
});

const OWNER = "user-owner";
const OTHER = "user-other";

let harness: ReturnType<typeof lunoraTest>;

const thread = async (extra: Record<string, unknown> = {}): Promise<string> =>
    await harness.run(
        async (ctx: any) => await ctx.db.insert("threads", { status: "active", tags: ["chat"], title: "Work", updatedAt: 111, userId: OWNER, ...extra }),
    );
const read = async (threadId: string): Promise<any> => await harness.run(async (ctx: any) => await ctx.db.get("threads", threadId));
const agentSets = async (threadId: string, keep: boolean): Promise<unknown> =>
    await harness.run(async (ctx: any) => await ctx.runMutation(keepAfterMerge, { keep, threadId, userId: OWNER }));
const ownerSets = async (threadId: string, keep: boolean, userId = OWNER): Promise<unknown> =>
    await harness.withIdentity({ userId }).mutation(setKeepAfterMerge as never, { keep, threadId } as never);

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    impersonation.by = undefined;
    harness.close();
});

describe("a chat kept open after its merge", () => {
    it("is marked and cleared by the agent, as no activity, and shown to its owner alone", async () => {
        const threadId = await thread();

        expect(await agentSets(threadId, true)).toStrictEqual({ status: "saved" });

        const marked = await read(threadId);

        expect(marked).toMatchObject({ keepAfterMerge: { by: "agent", keep: true }, updatedAt: 111 });
        expect(threadForViewer(marked, OWNER)).toHaveProperty("keepAfterMerge");
        expect(threadForViewer(marked, OTHER)).not.toHaveProperty("keepAfterMerge");

        expect(await agentSets(threadId, false)).toStrictEqual({ status: "saved" });
        expect(await read(threadId)).not.toHaveProperty("keepAfterMerge");
    });

    it("stays as its owner decided, whatever the agent asks for", async () => {
        const threadId = await thread();

        await agentSets(threadId, true);
        await ownerSets(threadId, false);

        expect(await agentSets(threadId, true)).toStrictEqual({ status: "owner_decided" });

        await ownerSets(threadId, true);

        expect(await agentSets(threadId, false)).toStrictEqual({ status: "owner_decided" });
        expect(await read(threadId)).toMatchObject({ keepAfterMerge: { by: "owner", keep: true } });
    });

    describe("in a model comparison, where the pull request may be linked to a column or to the chat that holds it", () => {
        const comparison = async (parent: Record<string, unknown> = {}) => {
            const holder = await thread(parent);
            const columns = [await thread(), await thread()] as const;

            await harness.run(async (ctx: any) => {
                // Branches of the chat that holds it, more than the read for its columns takes.
                for (let index = 0; index < 50; index += 1) {
                    const threadId = await ctx.db.insert("threads", { status: "active", userId: OWNER });

                    await ctx.db.insert("threadRelationships", { branchType: "branch", createdAt: 0, parentThreadId: holder, threadId, userId: OWNER });
                }

                for (const [index, threadId] of columns.entries()) {
                    await ctx.db.insert("threadRelationships", { branchType: "comparison", createdAt: index, parentThreadId: holder, threadId, userId: OWNER });
                }
            });

            return { columns, holder };
        };
        const marks = async (...threadIds: string[]): Promise<unknown[]> => {
            const rows = await Promise.all(threadIds.map(async (threadId) => await read(threadId)));

            return rows.map((row) => row.keepAfterMerge?.keep);
        };

        it("marks both, and the chat that holds it stays marked until its last column is done", async () => {
            const { columns, holder } = await comparison();
            const [first, second] = columns;

            await agentSets(first, true);

            expect(await marks(first, second, holder)).toStrictEqual([true, undefined, true]);

            // A column that never asked to stay open does not take the mark of the one that did.
            await agentSets(second, false);

            expect(await marks(holder)).toStrictEqual([true]);

            await agentSets(second, true);
            await agentSets(first, false);

            expect(await marks(first, second, holder)).toStrictEqual([undefined, true, true]);

            await agentSets(second, false);

            expect(await marks(first, second, holder)).toStrictEqual([undefined, undefined, undefined]);
        });

        it("changes neither when the owner decided for the chat that holds it, or when that chat is closed to the agent", async () => {
            const decided = await comparison({ keepAfterMerge: { by: "owner", keep: false } });
            const locked = await comparison({ lockedAt: 1 });

            expect(await agentSets(decided.columns[0], true)).toStrictEqual({ status: "owner_decided" });
            expect(await agentSets(locked.columns[0], true)).toStrictEqual({ status: "not_allowed" });
            expect(await marks(decided.columns[0], decided.holder, locked.columns[0], locked.holder)).toStrictEqual([undefined, false, undefined, undefined]);
        });
    });

    it("is the owner's to change: not another person's, nor an admin's acting as them", async () => {
        const threadId = await thread();

        await expect(ownerSets(threadId, true, OTHER)).rejects.toThrow("Thread not found");

        impersonation.by = "admin";

        await expect(ownerSets(threadId, true)).rejects.toThrow("while impersonating");
        expect(await read(threadId)).not.toHaveProperty("keepAfterMerge");
    });

    it.each([
        ["another person's chat", { userId: OTHER }],
        ["a temporary chat", { isTemporary: true }],
        ["a locked chat", { lockedAt: 1 }],
        ["a chat in the trash", { deleted: true }],
        ["a chat being deleted", { deletingAt: 1 }],
        ["a public chat", { isPublic: true }],
        ["a sub-agent's chat", { tags: ["sub-agent"] }],
    ])("is refused to the agent in %s", async (_case, extra) => {
        const threadId = await thread(extra);

        expect(await agentSets(threadId, true)).toStrictEqual({ status: "not_allowed" });
        expect(await read(threadId)).not.toHaveProperty("keepAfterMerge");
    });

    it("is refused to the agent once someone else was given the chat", async () => {
        const threadId = await thread();

        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("threadAccess", { grantedAt: 1, grantedBy: OWNER, ownerId: OWNER, permission: "write", threadId, userId: OTHER }),
        );

        expect(await agentSets(threadId, true)).toStrictEqual({ status: "not_allowed" });
    });

    it("is offered to the agent only while the owner archives merged chats", async () => {
        const threadId = await thread();
        const offered = async (): Promise<unknown> =>
            await harness.run(async (ctx: any) => await ctx.runQuery(keepAfterMergeOffered, { threadId, userId: OWNER }));

        expect(await offered()).toBe(false);

        await harness.run(async (ctx: any) => await ctx.db.insert("userSettings", { autoArchiveMergedChats: true, userId: OWNER }));

        expect(await offered()).toBe(true);
    });
});
