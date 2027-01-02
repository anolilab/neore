/**
 * A model request sent for a chat outside a run (a suggestion, a title, a remember request) and the paths that close or remove the chat,
 * in both orders: the request begun first holds the path back, and the path landed first leaves no request begun. A request that died
 * holds its claim until it lapses, and not longer.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { measureDb } from "../../test/db-cost";
import { registeredApi, registerModule } from "../../test/registered-api";

import { FOLLOWUP_DISPATCH_TTL_MS, beginFollowupDispatch, endFollowupDispatch } from "../agent/followup-suggestions";
import { modelRequestInFlight } from "../agent/model-requests";
import { SWITCH_SUMMARY_CLAIM_TTL_MS, SWITCH_SUMMARY_SCOPE } from "../agent/switch-summary-claim";
import { beginSwitchSummaryHandler } from "./agent-switch";
import { changeThreadPasscode, enableThreadLock } from "../agent/thread-lock";
import { THREAD_FOLD_CLAIM_SCOPE, THREAD_FOLD_CLAIM_TTL_MS } from "../agent/thread-compaction-logic";
import { claimCut } from "../agent/thread-summaries";
import { beginTitleDispatch, endTitleDispatch, TITLE_DISPATCH_TTL_MS } from "../agent/thread-title";
import { deleteAllForThreadIdAsync } from "../agent/threads";
import { _deletePageForUserId } from "../agent/users";
import { deleteUserThreadCascade } from "../gdpr/steps/deletion-steps";
import { claimFence } from "../lib/claim-once";
import { beginRememberDispatch, endRememberDispatch } from "../memory/functions";
import { REMEMBER_DISPATCH_TTL_MS } from "../memory/remember-dispatch";
import schema from "../schema";
import { deleteThread, deleteThreads, softDeleteThread } from "./functions";
import { MODEL_REQUEST_BUSY_CODE } from "./lib/model-request-codes";

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

beforeAll(async () => {
    registerModule(registry, "chat_functions", await import("./functions"));
    registerModule(registry, "acp_functions", await import("../acp/functions"));
    registerModule(registry, "agent_threads", await import("../agent/threads"));
    registerModule(registry, "lib_document_history", await import("../lib/document-history"));
});

const { sessionFrom } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId
                ? {
                      activeOrganization: null,
                      email: `${context.auth.userId}@example.com`,
                      id: context.auth.userId,
                      isAdmin: false,
                      name: context.auth.userId,
                      userId: context.auth.userId,
                  }
                : null,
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
    return {
        ...(await importOriginal<typeof import("../lib/rate-limiter")>()),
        rateLimitGuard: async () => undefined,
    };
});

const OWNER = "owner";
const CLOSED_CHAT_REFUSAL = /^(?:FORBIDDEN|NOT_FOUND)$/u;
const NOW = 1_800_000_000_000;
const DISPATCH_SCOPES = new Set(["followup-dispatch", "memory-remember-dispatch", SWITCH_SUMMARY_SCOPE, THREAD_FOLD_CLAIM_SCOPE, "title-dispatch"]);

let harness: ReturnType<typeof lunoraTest>;
const prompts = new Map<string, string>();

const as = (userId: string) => harness.withIdentity({ userId } as never);
const mutate = async (reference: unknown, args: Record<string, unknown>): Promise<any> =>
    await harness.action(async (context: any) => await context.runMutation(reference, args));
const row = async (threadId: string): Promise<any> => await harness.run(async (ctx: any) => await ctx.db.get("threads", threadId));
const deletingAtOf = async (threadId: string): Promise<number | undefined> => {
    const thread = await row(threadId);

    return thread?.deletingAt;
};
const inFlight = async (threadId: string) => await harness.run(async (ctx: any) => await modelRequestInFlight(ctx, threadId as never));
const claimRows = async (): Promise<unknown[]> =>
    await harness.run(async (ctx: any) => {
        const claims = await ctx.db.query("idempotencyClaims").collect();

        return claims.filter((claim: any) => DISPATCH_SCOPES.has(claim.scope));
    });

/** A chat of the owner's with one prompt, as a remember request needs it. */
const chat = async (fields: Record<string, unknown> = {}): Promise<string> =>
    await harness.run(async (ctx: any) => {
        const threadId = (await ctx.db.insert("threads", { status: "active", title: "T", userId: OWNER, ...fields })) as string;
        const promptId = (await ctx.db.insert("messages", {
            message: { content: "Remember that I am vegan.", role: "user" },
            order: 0,
            status: "success",
            stepOrder: 0,
            text: "Remember that I am vegan.",
            threadId,
            tool: false,
        })) as string;

        prompts.set(threadId, promptId);

        return threadId;
    });

interface Kind {
    /** Begins the request; what `end` needs, or `null` when it is refused. */
    begin: (threadId: string) => Promise<unknown>;
    end: (threadId: string, held: unknown) => Promise<void>;
    name: string;
    /** The time its claim lives if nothing ends it. */
    ttl: number;
}

const KINDS: Kind[] = [
    {
        begin: async (threadId) => await mutate(beginFollowupDispatch, { requestId: "reply-1", threadId }),
        end: async (threadId, held) => {
            await mutate(endFollowupDispatch, { claimedAt: held, requestId: "reply-1", threadId });
        },
        name: "a suggestion",
        ttl: FOLLOWUP_DISPATCH_TTL_MS,
    },
    {
        begin: async (threadId) => await mutate(beginTitleDispatch, { requestId: "title-1", threadId }),
        end: async (threadId, held) => {
            await mutate(endTitleDispatch, { claimedAt: held, requestId: "title-1", threadId });
        },
        name: "a title",
        ttl: TITLE_DISPATCH_TTL_MS,
    },
    {
        begin: async (threadId) => {
            const result = await mutate(beginRememberDispatch, {
                request: 1,
                requested: { promptMessageId: prompts.get(threadId), replyKey: "stream-1", threadId, userId: OWNER },
            });

            return "claimedAt" in result ? result.claimedAt : null;
        },
        end: async (threadId, held) => {
            await mutate(endRememberDispatch, { claimedAt: held, promptMessageId: prompts.get(threadId), request: 1, threadId });
        },
        name: "a memory",
        ttl: REMEMBER_DISPATCH_TTL_MS,
    },
];

const previousSecret = process.env.STORAGE_SIGNING_SECRET;

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    process.env.STORAGE_SIGNING_SECRET = "test-unlock-secret";
    vi.useFakeTimers({ now: NOW, toFake: ["Date"] });
    prompts.clear();
    await harness.run(async (ctx: any) => await ctx.db.insert("userSettings", { memoryEnabled: true, timezone: "UTC", userId: OWNER }));
});

afterEach(() => {
    vi.useRealTimers();
    harness.close();

    if (previousSecret === undefined) {
        delete process.env.STORAGE_SIGNING_SECRET;
    } else {
        process.env.STORAGE_SIGNING_SECRET = previousSecret;
    }
});

/** A path a person or a job takes to close or remove a chat. It throws `CONFLICT` while a request is in flight and changes nothing then. */
const PATHS = [
    {
        landed: (thread: any) => thread.lockedAt !== undefined,
        name: "the lock",
        run: async (threadId: string) => await as(OWNER).mutation(enableThreadLock as never, { passcode: "correct horse battery", threadId } as never),
    },
    {
        landed: (thread: any) => thread.deleted === true,
        name: "the trash",
        run: async (threadId: string) => await as(OWNER).mutation(softDeleteThread as never, { threadId } as never),
    },
    {
        landed: (thread: any) => thread === null || thread.deletingAt !== undefined,
        name: "a person's delete",
        run: async (threadId: string) => await as(OWNER).mutation(deleteThread as never, { threadId } as never),
    },
    {
        landed: (thread: any) => thread === null || thread.deletingAt !== undefined,
        name: "a job's delete",
        run: async (threadId: string) => await mutate(deleteAllForThreadIdAsync, { threadId }),
    },
];

describe.each(PATHS)("$name and a model request", ({ landed, run }) => {
    describe.each(KINDS)("$name", (kind) => {
        it("the request begun first holds the path back, and the path lands once it has ended", async () => {
            const threadId = await chat();
            const held = await kind.begin(threadId);

            expect(held).toEqual(expect.any(Number));
            // A client tells this refusal from any other by its code, and asks again; the public API and the CLI keep the `CONFLICT`.
            await expect(run(threadId)).rejects.toMatchObject({ code: "CONFLICT", data: { code: MODEL_REQUEST_BUSY_CODE } });
            expect(landed(await row(threadId))).toBe(false);

            await kind.end(threadId, held);

            await run(threadId);
            expect(landed(await row(threadId))).toBe(true);
        });

        it("the path landed first: no request begins, and no claim is left behind", async () => {
            const threadId = await chat();

            await run(threadId);

            await expect(kind.begin(threadId)).resolves.toBeNull();
            await expect(claimRows()).resolves.toEqual([]);
        });

        it("a request that died frees the path when its claim has lapsed, and not before", async () => {
            const threadId = await chat();

            await kind.begin(threadId);
            vi.setSystemTime(NOW + kind.ttl - 1000);
            await expect(run(threadId)).rejects.toMatchObject({ code: "CONFLICT" });

            vi.setSystemTime(NOW + kind.ttl + 1000);
            await run(threadId);
            expect(landed(await row(threadId))).toBe(true);
        });
    });
});

describe.each(KINDS)("a chat closed to model requests refuses $name", (kind) => {
    it.each([
        ["locked", { lockedAt: 1 }],
        ["in the trash", { deleted: true, deletedAt: 1 }],
        ["being deleted", { deletingAt: 1 }],
    ])("a chat that is %s", async (_state, fields) => {
        const threadId = await chat(fields);

        await expect(kind.begin(threadId)).resolves.toBeNull();
        await expect(claimRows()).resolves.toEqual([]);
    });
});

describe.each([
    ["a guest's", { userId: "guest-1" }],
    ["a shared", { isPublic: true, publicAccessToken: "token-1" }],
    ["a comparison", { tags: ["comparison"] }],
    ["a sub-agent's", { tags: ["sub-agent"] }],
    ["a computer's", { runner: "host" }],
    ["a temporary", { isTemporary: true }],
])("the delete of %s chat", (_kind, fields) => {
    it("waits for a request in flight, and goes once it has ended", async () => {
        const threadId = await chat(fields);
        const held = await KINDS[0]!.begin(threadId);

        await expect(mutate(deleteAllForThreadIdAsync, { threadId })).rejects.toMatchObject({ code: "CONFLICT" });
        expect(await deletingAtOf(threadId)).toBeUndefined();

        await KINDS[0]!.end(threadId, held);
        await mutate(deleteAllForThreadIdAsync, { threadId });

        const thread = await row(threadId);

        expect(thread === null || thread.deletingAt !== undefined).toBe(true);
    });
});

describe("the question", () => {
    it("reads the chat's own shard only: a row and one claim lookup per kind, and no `.global()` statement", async () => {
        const threadId = await chat();
        const { cost, result } = await measureDb(async () => await harness.run(async (ctx: any) => await modelRequestInFlight(ctx, threadId as never)));

        expect(result).toBeNull();
        expect(cost.global).toBe(0);
        expect(cost.statements).toBeLessThanOrEqual(6);
    });
});

describe("a bulk delete", () => {
    describe.each(KINDS)("with $name in flight for one of its chats", (kind) => {
        it("leaves that chat out and deletes the others, whichever place it has in the list", async () => {
            for (const place of ["first", "last"]) {
                const busy = await chat();
                const others = [await chat(), await chat()];

                await kind.begin(busy);

                const threadIds = place === "first" ? [busy, ...others] : [...others, busy];
                const result = await as(OWNER).mutation(deleteThreads as never, { threadIds } as never);

                expect(result).toMatchObject({ busyIds: [busy], deletedCount: 2, deletedIds: expect.not.arrayContaining([busy]) });
                expect(await deletingAtOf(busy)).toBeUndefined();

                await expect(inFlight(busy)).resolves.not.toBeNull();
            }
        });

        it("names only the busy chat as busy: a chat that is not the person's is left out without a reason to ask again", async () => {
            const busy = await chat();
            const foreign = await chat({ userId: "someone-else" });

            await kind.begin(busy);

            await expect(as(OWNER).mutation(deleteThreads as never, { threadIds: [busy, foreign] } as never)).resolves.toMatchObject({
                busyIds: [busy],
                deletedIds: [],
            });
        });

        it("the delete landed first: no request begins for the chat, and no claim is left behind", async () => {
            const threadId = await chat();

            await as(OWNER).mutation(deleteThreads as never, { threadIds: [threadId] } as never);

            await expect(kind.begin(threadId)).resolves.toBeNull();
            await expect(claimRows()).resolves.toEqual([]);
        });
    });
});

describe("an account's erasure", () => {
    const cascade = async () => await mutate(deleteUserThreadCascade, { userId: OWNER });
    const walkPage = async (): Promise<any> =>
        await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(_deletePageForUserId, { messagesCursor: null, threadInProgress: null, threadsCursor: null, userId: OWNER }),
        );
    const messageCount = async (threadId: string): Promise<number> =>
        await harness.run(async (ctx: any) => {
            const rows = await ctx.db
                .query("messages")
                .withIndex("by_threadId_order_stepOrder", (q: any) => q.eq("threadId", threadId))
                .collect();

            return rows.length;
        });

    /** The walk until it says it is done, or holds: how many pages it took. */
    const walkToTheEnd = async (): Promise<{ held: boolean; pages: number }> => {
        let at: any = { isDone: false, threadInProgress: null };

        for (let pages = 0; pages < 60; pages += 1) {
            at = await harness.run(
                async (ctx: any) =>
                    await ctx.runMutation(_deletePageForUserId, {
                        messagesCursor: null,
                        streamsInProgress: at.streamsInProgress,
                        threadInProgress: at.threadInProgress,
                        threadsCursor: null,
                        userId: OWNER,
                    }),
            );

            if (at.isDone || at.held) {
                return { held: at.held === true, pages };
            }
        }

        throw new Error("the walk did not end");
    };

    describe.each(KINDS)("with $name in flight", (kind) => {
        it("marks the chat going, deletes none of its messages while the request is sent, and finishes once it has ended", async () => {
            const threadId = await chat();
            const held = await kind.begin(threadId);

            await cascade();
            expect(await deletingAtOf(threadId)).toBeTypeOf("number");

            await expect(walkToTheEnd()).resolves.toMatchObject({ held: true });
            await expect(messageCount(threadId)).resolves.toBe(1);

            await kind.end(threadId, held);

            await expect(walkToTheEnd()).resolves.toMatchObject({ held: false });
            await expect(row(threadId)).resolves.toBeNull();
        });

        it("no request begins once the chat is marked, so nothing can hold the erasure off", async () => {
            const threadId = await chat();

            await cascade();

            await expect(kind.begin(threadId)).resolves.toBeNull();
            await expect(walkToTheEnd()).resolves.toMatchObject({ held: false });
        });

        it("ends with a request that died and never released its claim, once the claim has lapsed", async () => {
            const threadId = await chat();

            await kind.begin(threadId);
            await cascade();

            await expect(walkToTheEnd()).resolves.toMatchObject({ held: true });
            vi.setSystemTime(NOW + kind.ttl - 1000);
            await expect(walkToTheEnd()).resolves.toMatchObject({ held: true });

            vi.setSystemTime(NOW + kind.ttl + 1000);
            await expect(walkToTheEnd()).resolves.toMatchObject({ held: false });
            await expect(row(threadId)).resolves.toBeNull();
        });

        it("marks a chat the cascade had not reached before it waits for it", async () => {
            const threadId = await chat();

            await kind.begin(threadId);

            await expect(walkPage()).resolves.toMatchObject({ held: true });
            expect(await deletingAtOf(threadId)).toBeTypeOf("number");
            await expect(kind.begin(threadId)).resolves.toBeNull();
        });
    });

    it("asks nothing of a chat with no request, so its walk is as before", async () => {
        const threadId = await chat();

        await cascade();

        await expect(walkToTheEnd()).resolves.toMatchObject({ held: false });
        await expect(row(threadId)).resolves.toBeNull();
    });
});

/**
 * The requests a path that closes the chat cancels instead of waiting for: a summary or compaction of the chat and the summary of a hand-over
 * run up to a minute, and nobody reads their result once the chat is closed. The path lands at once and the claim is gone, so the run
 * does not send and stores nothing after.
 */
const CANCELLED_KINDS = [
    {
        /** The begin of every fold: the claim is taken in the transaction that reads the chat. */
        begin: async (threadId: string): Promise<unknown> =>
            await harness.run(async (ctx: any) => {
                const thread = await ctx.db.get("threads", threadId);

                return thread === null ? null : await claimCut(ctx, thread, prompts.get(threadId) as never);
            }),
        name: "a summary or a compaction",
        scope: THREAD_FOLD_CLAIM_SCOPE,
        ttl: THREAD_FOLD_CLAIM_TTL_MS,
    },
    {
        /** The claim the hand-over's begin takes (`beginSwitchSummaryHandler`, tested with a real account in `agent-switch.handoff.test.ts`). */
        begin: async (threadId: string): Promise<unknown> =>
            await harness.run(async (ctx: any) => await claimFence(ctx, SWITCH_SUMMARY_SCOPE, threadId, { ttlMs: SWITCH_SUMMARY_CLAIM_TTL_MS, userId: OWNER })),
        name: "the summary of a hand-over",
        scope: SWITCH_SUMMARY_SCOPE,
        ttl: SWITCH_SUMMARY_CLAIM_TTL_MS,
    },
];

/** The claims of `scope` that still stand: a lapsed one that the purge has not reached yet holds nothing. */
const claimsOf = async (scope: string): Promise<unknown[]> => {
    const claims = await claimRows();

    return claims.filter((claim: any) => claim.scope === scope && claim.expiresAt > Date.now());
};

describe.each(PATHS)("$name and a request it cancels", ({ landed, run }) => {
    describe.each(CANCELLED_KINDS)("$name", (kind) => {
        it("the request begun first does not hold the path back: it lands at once and the claim is gone", async () => {
            const threadId = await chat();

            await expect(kind.begin(threadId)).resolves.toEqual(expect.anything());
            expect(await claimsOf(kind.scope)).toHaveLength(1);

            await run(threadId);

            expect(landed(await row(threadId))).toBe(true);
            expect(await claimsOf(kind.scope)).toEqual([]);
        });

        it("lands the same with no claim at all, and with one that died and lapsed", async () => {
            const threadId = await chat();

            await kind.begin(threadId);
            vi.setSystemTime(NOW + kind.ttl + 1000);
            await run(threadId);

            expect(landed(await row(threadId))).toBe(true);
            expect(await claimsOf(kind.scope)).toEqual([]);
        });

        it("keeps the claim when the path is refused for a request it has to wait for: a refusal takes nothing back but its own", async () => {
            const threadId = await chat();

            await kind.begin(threadId);
            await KINDS[1]!.begin(threadId);

            await expect(run(threadId)).rejects.toMatchObject({ code: "CONFLICT", data: { code: MODEL_REQUEST_BUSY_CODE } });
            expect(landed(await row(threadId))).toBe(false);
            expect(await claimsOf(kind.scope)).toHaveLength(1);
        });
    });
});

describe.each(PATHS)("$name landing first, and the claims of a fold and a hand-over", ({ run }) => {
    it("leaves no request to begin: both are refused and no claim is left", async () => {
        const threadId = await chat();

        await run(threadId);

        await expect(CANCELLED_KINDS[0]!.begin(threadId)).resolves.toBeNull();
        await expect(
            harness.run(async (ctx: any) => await beginSwitchSummaryHandler(ctx, { threadId: threadId as never, userId: OWNER })),
        ).rejects.toMatchObject({ code: expect.stringMatching(CLOSED_CHAT_REFUSAL) });
        await expect(claimsOf(THREAD_FOLD_CLAIM_SCOPE)).resolves.toEqual([]);
        await expect(claimsOf(SWITCH_SUMMARY_SCOPE)).resolves.toEqual([]);
    });
});

describe("a chat closed to model requests refuses the claim of a summary or a compaction", () => {
    it.each([
        ["locked", { lockedAt: 1 }],
        ["in the trash", { deleted: true, deletedAt: 1 }],
        ["being deleted", { deletingAt: 1 }],
    ])("a chat that is %s", async (_state, fields) => {
        const threadId = await chat(fields);

        await expect(CANCELLED_KINDS[0]!.begin(threadId)).resolves.toBeNull();
        await expect(claimsOf(THREAD_FOLD_CLAIM_SCOPE)).resolves.toEqual([]);
    });
});

describe("a bulk delete and a request it cancels", () => {
    it.each(CANCELLED_KINDS)("deletes a chat with $name in flight, and names none as busy", async (kind) => {
        const threadId = await chat();
        const other = await chat();

        await kind.begin(threadId);

        const result = await as(OWNER).mutation(deleteThreads as never, { threadIds: [threadId, other] } as never);

        expect(result).toMatchObject({ busyIds: [], deletedIds: expect.arrayContaining([threadId, other]) });
        expect(await claimsOf(kind.scope)).toEqual([]);
    });
});

describe("an account's erasure and a request it cancels", () => {
    it.each(CANCELLED_KINDS)("does not wait for $name: it marks the chat, cancels the claim and finishes", async (kind) => {
        const threadId = await chat();

        await kind.begin(threadId);
        await mutate(deleteUserThreadCascade, { userId: OWNER });

        let at: any = { isDone: false, threadInProgress: null };

        for (let pages = 0; pages < 60 && !at.isDone; pages += 1) {
            expect(at.held).toBeUndefined();
            at = await harness.run(
                async (ctx: any) =>
                    await ctx.runMutation(_deletePageForUserId, {
                        messagesCursor: null,
                        streamsInProgress: at.streamsInProgress,
                        threadInProgress: at.threadInProgress,
                        threadsCursor: null,
                        userId: OWNER,
                    }),
            );
        }

        expect(at.isDone).toBe(true);
        expect(await row(threadId)).toBeNull();
        expect(await claimsOf(kind.scope)).toEqual([]);
    });
});

describe("a passcode changed while a hand-over is being summarised", () => {
    it("ends the claim: the proof the hand-over began with is dead, and no more of the chat is sent", async () => {
        const threadId = await chat();

        await as(OWNER).mutation(enableThreadLock as never, { passcode: "correct horse battery", threadId } as never);
        await CANCELLED_KINDS[1]!.begin(threadId);
        expect(await claimsOf(SWITCH_SUMMARY_SCOPE)).toHaveLength(1);

        await as(OWNER).mutation(
            changeThreadPasscode as never,
            { currentPasscode: "correct horse battery", newPasscode: "another long passcode", threadId } as never,
        );

        expect(await claimsOf(SWITCH_SUMMARY_SCOPE)).toEqual([]);
    });
});
