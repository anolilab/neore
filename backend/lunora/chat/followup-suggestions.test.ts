/**
 * The next-prompt suggestion after a reply: the setting, guests, locked and host-run threads gate the paid call, and a reply
 * is paid for once. The job calls `getAgent` (the model) only after every gate has passed, so "no call" is `getAgent` not
 * being called.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { measureDb } from "../../test/db-cost";
import { registeredApi, registerModule } from "../../test/registered-api";

import {
    activePathIds,
    admitFollowupSuggestions,
    beginFollowupDispatch,
    cacheFollowupSuggestions,
    endFollowupDispatch,
    FOLLOWUP_CACHE_ROWS,
    FOLLOWUP_DISPATCH_TTL_MS,
    followupDispatchInFlight,
    holdFollowupClaim,
    holdFollowupRevoke,
    localBrowserRowIds,
    markFollowupCharged,
    stampRunLocality,
    newestShownRowIdHandler,
    releaseFollowupRevoke,
    followupInFlight,
    followupModelRows,
    getCachedFollowupSuggestionsHandler,
    releaseFollowupSuggestions,
    replyAnchorRow,
    suggestionTexts,
    withDeadline,
} from "../agent/followup-suggestions";
import { enableThreadLock } from "../agent/thread-lock";
import { deleteAllForThreadIdAsync, softDeleteThread } from "../agent/threads";
import { purgeExpiredClaims } from "../lib/claim-once";
import schema from "../schema";
import { generateFollowupSuggestionsForThread } from "./functions";

const OWNER = "owner-user";
const COLLAB = "collaborator-user";

const registry = vi.hoisted(() => new Map<string, unknown>());
const getAgent = vi.hoisted(() => vi.fn());
// Every shard-routed call the job makes: the shard key it names, and the run that answers it on the test database.
const routed = vi.hoisted(() => {
    return { keys: [] as string[], run: async (_ref: unknown, _args: unknown): Promise<unknown> => null };
});

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("./lib/get-agent", () => {
    return { default: getAgent };
});
vi.mock("../lib/cross-shard", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/cross-shard")>()),
        callOnShard: async (ref: unknown, args: unknown, options?: { shardKey?: string }) => {
            routed.keys.push(options?.shardKey ?? "");

            return await routed.run(ref, args);
        },
    };
});

// The owner's lock attempt reads their identity from the harness.
vi.mock("../auth/session", async (importOriginal) => {
    const resolvedFor = (context: { auth: { userId?: string | null } }) =>
        context.auth.userId
            ? {
                  identity: { subject: context.auth.userId, userId: context.auth.userId },
                  user: { _id: context.auth.userId },
              }
            : null;

    return {
        ...(await importOriginal<typeof import("../auth/session")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) => resolvedFor(context)?.identity ?? null,
        getAuthUserWithIdentity: async (context: { auth: { userId?: string | null } }) => resolvedFor(context),
    };
});

const REACHED = "getAgent reached";

beforeAll(async () => {
    registerModule(registry, "agent_threads", await import("../agent/threads"));
    registerModule(registry, "agent_sharing", await import("../agent/sharing"));
    registerModule(registry, "auth_functions", await import("../auth/functions"));
    registerModule(registry, "agent_followup_suggestions", await import("../agent/followup-suggestions"));
});

let harness: ReturnType<typeof lunoraTest>;
let threadId: string;

beforeEach(async () => {
    harness = lunoraTest(schema as never);
    getAgent.mockReset();
    getAgent.mockRejectedValue(new Error(REACHED));
    routed.keys.length = 0;
    routed.run = async (ref, args) => await harness.run(async (ctx: any) => await ctx.runQuery(ref, args));
    threadId = await harness.run(
        async (ctx: any) => await ctx.db.insert("threads", { createdAt: 1, status: "active", title: "T", updatedAt: 1, userId: OWNER }),
    );
});

afterEach(() => {
    harness.close();
});

const runJob = async (id = threadId, userId = OWNER) =>
    await harness.action(async (context: any) => await context.runAction(generateFollowupSuggestionsForThread, { threadId: id, userId }));

describe("the setting", () => {
    // A row lives on its owner's shard: the collaborator's own setting is read on their shard, not the owner's where the job runs.
    it("a collaborator's own setting is read on the collaborator's shard", async () => {
        await runJob(threadId, COLLAB);

        expect(routed.keys).toContain(COLLAB);
    });

    it("off: the job picks no model and makes no call", async () => {
        await harness.run(async (ctx: any) => await ctx.db.insert("userSettings", { enableFollowupSuggestions: false, userId: OWNER }));

        await runJob();

        expect(getAgent).not.toHaveBeenCalled();
    });

    it("on, or never set: the job reaches the model", async () => {
        await runJob();

        expect(getAgent).toHaveBeenCalledTimes(1);
    });
});

describe("threads that never get a suggestion", () => {
    // A branched thread is read along its active path (`activePathIds`), not its raw rows: a leaf that is not a stored message has no path.
    it("a branched thread whose leaf is not a stored message reads no path rows, so no reply is keyed", async () => {
        const branched = await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("threads", { activeLeafMessageId: "leaf-1", createdAt: 1, status: "active", title: "B", updatedAt: 1, userId: OWNER }),
        );

        await expect(harness.run(async (ctx: any) => await ctx.runQuery(activePathIds, { leafId: "leaf-1", threadId: branched }))).resolves.toEqual([]);
    });

    it("a locked thread gets no model call", async () => {
        const locked = await harness.run(
            async (ctx: any) => await ctx.db.insert("threads", { createdAt: 1, lockedAt: 1000, status: "active", title: "L", updatedAt: 1, userId: OWNER }),
        );

        await runJob(locked);

        expect(getAgent).not.toHaveBeenCalled();
    });

    it("a host-run thread gets no cloud model call", async () => {
        const host = await harness.run(
            async (ctx: any) => await ctx.db.insert("threads", { createdAt: 1, runner: "host", status: "active", title: "H", updatedAt: 1, userId: OWNER }),
        );

        await runJob(host);

        expect(getAgent).not.toHaveBeenCalled();
    });
});

describe("one paid call per reply", () => {
    const admit = async (lastMessageId: string, id = threadId) =>
        await harness.action(async (context: any) => await context.runMutation(admitFollowupSuggestions, { lastMessageId, threadId: id, userId: OWNER }));

    it("the first run of a reply is admitted, a second run of the same reply is not", async () => {
        await expect(admit("reply-1")).resolves.toEqual(expect.any(Number));
        await expect(admit("reply-1")).resolves.toBeNull();
    });

    // The cache retry renews the claim that took the reply, and only that one: another claim time renews nothing.
    it("renews the claim that took a reply, and not any other", async () => {
        const claimedAt = (await admit("reply-renew")) as number;
        const hold = async (at: number) =>
            await harness.action(
                async (context: any) => await context.runMutation(holdFollowupClaim, { claimedAt: at, lastMessageId: "reply-renew", threadId, userId: OWNER }),
            );

        await expect(hold(claimedAt)).resolves.toBe(true);
        await expect(hold(claimedAt + 1)).resolves.toBe(false);
    });

    // A retry whose claim is gone (another run took and released the reply) renews nothing: it must not bring the claim back.
    it("does not renew a reply whose claim row is gone", async () => {
        const claimedAt = (await admit("reply-gone")) as number;

        await harness.action(
            async (context: any) => await context.runMutation(releaseFollowupSuggestions, { claimedAt, lastMessageId: "reply-gone", threadId, userId: OWNER }),
        );

        await expect(
            harness.action(
                async (context: any) => await context.runMutation(holdFollowupClaim, { claimedAt, lastMessageId: "reply-gone", threadId, userId: OWNER }),
            ),
        ).resolves.toBe(false);
    });

    it("the next reply is admitted on its own claim", async () => {
        await admit("reply-1");

        await expect(admit("reply-2")).resolves.toEqual(expect.any(Number));
    });

    it("a locked thread is not admitted", async () => {
        const locked = await harness.run(
            async (ctx: any) => await ctx.db.insert("threads", { createdAt: 1, lockedAt: 1000, status: "active", title: "L", updatedAt: 1, userId: OWNER }),
        );

        await expect(admit("reply-1", locked)).resolves.toBeNull();
    });
});

describe("a late run cannot free a later run's claim", () => {
    const admitRun = async (lastMessageId: string) =>
        await harness.action(async (context: any) => await context.runMutation(admitFollowupSuggestions, { lastMessageId, threadId, userId: OWNER }));

    const releaseRun = async (claimedAt: number, lastMessageId: string) =>
        await harness.action(
            async (context: any) => await context.runMutation(releaseFollowupSuggestions, { claimedAt, lastMessageId, threadId, userId: OWNER }),
        );

    it("a release with another run's claimedAt leaves the claim held; the right one frees it", async () => {
        const claimedAt = await admitRun("reply-1");

        expect(claimedAt).toEqual(expect.any(Number));

        await releaseRun((claimedAt as number) + 1, "reply-1");

        await expect(admitRun("reply-1")).resolves.toBeNull();

        await releaseRun(claimedAt as number, "reply-1");

        await expect(admitRun("reply-1")).resolves.toEqual(expect.any(Number));
    });
});

describe("a late run cannot replace a newer cache", () => {
    // `replyAt` defaults to the turn's order: a plain turn's replies are told apart by their turn alone.
    // `pathIds` is a branched thread's active path: without it every stored reply counts (one branch).
    // A written reply's unit is taken by the job right after the write: the helper marks it, as the job does, so it is read.
    const cache = async (lastMessageId: string, order: number, suggestions: string[], replyAt = order, pathIds?: string[]) => {
        const written = await harness.action(
            async (context: any) =>
                await context.runMutation(cacheFollowupSuggestions, {
                    lastMessageId,
                    order,
                    replyAt,
                    suggestions,
                    threadId,
                    ...(pathIds && { pathIds }),
                }),
        );

        if (written && suggestions.length > 0) {
            await harness.action(async (context: any) => await context.runMutation(markFollowupCharged, { lastMessageId, threadId }));
        }

        return written;
    };

    // Without a reply id, the thread's newest reply; with one, that reply's own row.
    const cached = async (lastMessageId?: string) =>
        await harness.run(async (ctx: any) => await getCachedFollowupSuggestionsHandler(ctx, { threadId, ...(lastMessageId && { lastMessageId }) }));

    // Suggestions are shown only once their unit is taken: an uncharged row is not read.
    it("a written reply is not read until its unit is taken", async () => {
        await harness.action(
            async (context: any) =>
                await context.runMutation(cacheFollowupSuggestions, {
                    lastMessageId: "reply-unpaid",
                    order: 5,
                    replyAt: 5,
                    suggestions: ["unpaid?"],
                    threadId,
                }),
        );

        await expect(cached("reply-unpaid")).resolves.toBeNull();
        await harness.action(async (context: any) => await context.runMutation(markFollowupCharged, { lastMessageId: "reply-unpaid", threadId }));
        await expect(cached("reply-unpaid")).resolves.toEqual({ lastMessageId: "reply-unpaid", suggestions: ["unpaid?"] });
    });

    it("an older turn that finishes after a newer one is refused", async () => {
        await cache("reply-new", 5, ["newer?"]);
        await cache("reply-old", 3, ["older?"]);

        await expect(cached()).resolves.toEqual({ lastMessageId: "reply-new", suggestions: ["newer?"] });
    });

    it("a newer turn replaces an older cache", async () => {
        await cache("reply-old", 3, ["older?"]);
        await cache("reply-new", 5, ["newer?"]);

        await expect(cached()).resolves.toEqual({ lastMessageId: "reply-new", suggestions: ["newer?"] });
    });

    it("an earlier sibling of the same turn that finishes after a later one is refused", async () => {
        await cache("sibling-later", 5, ["later?"], 2000);

        await expect(cache("sibling-earlier", 5, ["earlier?"], 1000)).resolves.toBe(false);
        await expect(cached()).resolves.toEqual({ lastMessageId: "sibling-later", suggestions: ["later?"] });
    });

    it("a later sibling of the same turn replaces an earlier one", async () => {
        await cache("sibling-earlier", 5, ["earlier?"], 1000);
        await cache("sibling-later", 5, ["later?"], 2000);

        await expect(cached()).resolves.toEqual({ lastMessageId: "sibling-later", suggestions: ["later?"] });
    });

    // A refused charge clears the reply's suggestions with an empty write under the same guard, so nothing shows without its unit.
    it("an empty write clears the reply's suggestions, and an older run's clear does not clear a newer reply's", async () => {
        await cache("reply-new", 5, ["newer?"]);
        await cache("reply-new", 5, []);

        await expect(cached()).resolves.toEqual({ lastMessageId: "reply-new", suggestions: [] });

        await cache("reply-newer", 7, ["newest?"]);
        await cache("reply-new", 5, []);

        await expect(cached()).resolves.toEqual({ lastMessageId: "reply-newer", suggestions: ["newest?"] });
    });

    // The write reports whether it landed: the unit is taken for a written reply only, so a refused one is charged nothing.
    it("reports true for a written reply and false for a refused one", async () => {
        await expect(
            harness.action(
                async (context: any) =>
                    await context.runMutation(cacheFollowupSuggestions, {
                        lastMessageId: "reply-new",
                        order: 5,
                        replyAt: 5,
                        suggestions: ["newer?"],
                        threadId,
                    }),
            ),
        ).resolves.toBe(true);
        await expect(
            harness.action(
                async (context: any) =>
                    await context.runMutation(cacheFollowupSuggestions, {
                        lastMessageId: "reply-old",
                        order: 3,
                        replyAt: 3,
                        suggestions: ["older?"],
                        threadId,
                    }),
            ),
        ).resolves.toBe(false);
    });

    // A branched thread's composer shows its active path. A stored reply on another branch is not a newer reply on this one, and
    // each reply keeps its own row: the selected branch is read by its id, and the inactive one still shows when switched back to.
    it("a stored reply on an inactive branch does not block a reply on the selected branch", async () => {
        await cache("reply-inactive", 5, ["inactive?"]);
        await cache("reply-selected", 3, ["selected?"], 3, ["root", "reply-selected"]);

        await expect(cached("reply-selected")).resolves.toEqual({ lastMessageId: "reply-selected", suggestions: ["selected?"] });
        await expect(cached("reply-inactive")).resolves.toEqual({ lastMessageId: "reply-inactive", suggestions: ["inactive?"] });
    });

    it("an earlier sibling on an inactive branch does not block the selected branch's sibling", async () => {
        await cache("sibling-later", 5, ["later?"], 2000);
        await cache("sibling-earlier", 5, ["earlier?"], 1000, ["root", "sibling-earlier"]);

        await expect(cached("sibling-earlier")).resolves.toEqual({ lastMessageId: "sibling-earlier", suggestions: ["earlier?"] });
        await expect(cached("sibling-later")).resolves.toEqual({ lastMessageId: "sibling-later", suggestions: ["later?"] });
    });

    it("each reply's suggestions are read by its own id, and a reply with none reads nothing", async () => {
        await cache("reply-a", 3, ["a?"]);
        await cache("reply-b", 5, ["b?"]);

        await expect(cached("reply-a")).resolves.toEqual({ lastMessageId: "reply-a", suggestions: ["a?"] });
        await expect(cached("reply-b")).resolves.toEqual({ lastMessageId: "reply-b", suggestions: ["b?"] });
        await expect(cached("reply-none")).resolves.toBeNull();
    });

    // A thread keeps its newest replies: the oldest row makes room, so the cache does not grow with every reply.
    it("keeps the newest replies, dropping the oldest once the thread is full", async () => {
        for (let order = 0; order <= FOLLOWUP_CACHE_ROWS; order += 1) {
            await cache(`reply-${order}`, order, [`s${order}?`]);
        }

        await expect(cached("reply-0")).resolves.toBeNull();
        await expect(cached(`reply-${FOLLOWUP_CACHE_ROWS}`)).resolves.toEqual({
            lastMessageId: `reply-${FOLLOWUP_CACHE_ROWS}`,
            suggestions: [`s${FOLLOWUP_CACHE_ROWS}?`],
        });

        // A reply older than every kept one is refused, and nothing is evicted for it.
        await expect(cache("reply-stale", 0, ["stale?"])).resolves.toBe(false);
        await expect(cached("reply-1")).resolves.toEqual({ lastMessageId: "reply-1", suggestions: ["s1?"] });
    });

    it("a newer reply on the selected branch still refuses an older one on it", async () => {
        await cache("reply-new", 5, ["newer?"], 5, ["root", "reply-new", "reply-old"]);
        await cache("reply-old", 3, ["older?"], 3, ["root", "reply-new", "reply-old"]);

        await expect(cached()).resolves.toEqual({ lastMessageId: "reply-new", suggestions: ["newer?"] });
    });
});

describe("a thread is not deleted while a suggestion is being sent", () => {
    it("its first deletion write is refused while the chat's dispatch claim is held, and the thread is left as it was", async () => {
        await harness.action(async (context: any) => await context.runMutation(beginFollowupDispatch, { requestId: "reply-3", threadId }));

        await expect(
            harness.action(async (context: any) => await context.runMutation(deleteAllForThreadIdAsync, { threadId: threadId as never })),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        const row = await harness.run(async (ctx: any) => await ctx.db.get("threads", threadId));

        expect(row?.deletingAt).toBeUndefined();
    });

    it("is deleted once the request has settled", async () => {
        const claimedAt = (await harness.action(
            async (context: any) => await context.runMutation(beginFollowupDispatch, { requestId: "reply-4", threadId }),
        )) as number;

        await harness.action(async (context: any) => await context.runMutation(endFollowupDispatch, { claimedAt, requestId: "reply-4", threadId }));

        await expect(
            harness.action(async (context: any) => await context.runMutation(deleteAllForThreadIdAsync, { threadId: threadId as never })),
        ).resolves.toEqual(expect.objectContaining({ isDone: expect.any(Boolean) }));
    });
});

// A grant's removal holds the chat's requests back: the hold waits for a request in flight, and while it is held no request starts.
describe("a grant's removal holds the chat's suggestion requests back", () => {
    const hold = async () => await harness.action(async (context: any) => await context.runMutation(holdFollowupRevoke, { threadId }));
    const begin = async (requestId: string) =>
        await harness.action(async (context: any) => await context.runMutation(beginFollowupDispatch, { requestId, threadId }));

    it("is refused while a request is in flight, so the removal waits for it", async () => {
        await begin("reply-1");

        await expect(hold()).resolves.toBeNull();
    });

    it("while held, no request can start on the chat; once released, one can", async () => {
        const claimedAt = (await hold()) as number;

        expect(claimedAt).toEqual(expect.any(Number));
        await expect(begin("reply-2")).resolves.toBeNull();

        await harness.action(async (context: any) => await context.runMutation(releaseFollowupRevoke, { claimedAt, threadId }));

        await expect(begin("reply-3")).resolves.toEqual(expect.any(Number));
    });

    it("a second removal of the same chat is refused while the first holds it", async () => {
        await hold();

        await expect(hold()).resolves.toBeNull();
    });
});

describe("a model request in flight holds the chat's lock", () => {
    const begin = async (requestId: string, id = threadId) =>
        await harness.action(async (context: any) => await context.runMutation(beginFollowupDispatch, { requestId, threadId: id }));

    const end = async (requestId: string, claimedAt: number) =>
        await harness.action(async (context: any) => await context.runMutation(endFollowupDispatch, { claimedAt, requestId, threadId }));

    const inFlight = async () => await harness.run(async (ctx: any) => await followupDispatchInFlight(ctx, threadId));

    // One request at a time per chat: the claim is keyed by the chat, and the lock reads it on the same shard (`agent/thread-lock.ts`).
    it("admits one request at a time on a chat, and the next waits for the lease to settle", async () => {
        const first = (await begin("reply-a")) as number;

        await expect(begin("reply-b")).resolves.toBeNull();
        await end("reply-a", first);
        await expect(begin("reply-b")).resolves.toEqual(expect.any(Number));
    });

    it("is taken for an open thread, and holds until the request settles", async () => {
        const claimedAt = await begin("reply-1");

        expect(typeof claimedAt).toBe("number");
        await expect(inFlight()).resolves.toBe(true);

        await end("reply-1", claimedAt as number);

        await expect(inFlight()).resolves.toBe(false);
    });

    it("the delete actions read it through the internal query, which answers the same", async () => {
        const claimedAt = await begin("reply-2");

        await expect(harness.run(async (ctx: any) => await ctx.runQuery(followupInFlight, { threadId }))).resolves.toBe(true);

        await end("reply-2", claimedAt as number);

        await expect(harness.run(async (ctx: any) => await ctx.runQuery(followupInFlight, { threadId }))).resolves.toBe(false);
    });

    it("is not taken for a locked thread, so nothing is sent", async () => {
        const locked = await harness.run(
            async (ctx: any) => await ctx.db.insert("threads", { createdAt: 1, lockedAt: 1000, status: "active", title: "L", updatedAt: 1, userId: OWNER }),
        );

        await expect(begin("reply-1", locked)).resolves.toBeNull();
    });
});

describe("the row a reply is keyed by", () => {
    type Row = { _id: string; message: { role: string } | null; order: number; stepOrder: number };
    const row = (_id: string, role: string, stepOrder: number, order = 2): Row => {
        return { _id, message: { role }, order, stepOrder };
    };

    it("a turn that starts with an agent-switch divider is keyed by the reply after it, not the divider", () => {
        const turn = [row("switch", "system", 0), row("text", "assistant", 1), row("tool", "tool", 2), row("final", "assistant", 3)];

        expect(replyAnchorRow(turn, turn[3]!)._id).toBe("text");
    });

    it("a divider in the middle of a turn keys the reply after it, the composer's last group", () => {
        const turn = [row("first", "assistant", 1), row("switch", "system", 2), row("second", "assistant", 3)];

        expect(replyAnchorRow(turn, turn[2]!)._id).toBe("second");
    });

    it("a plain turn is keyed by its first assistant row, not a row from an older turn", () => {
        const turn = [row("user", "user", 0, 1), row("text", "assistant", 1), row("final", "assistant", 2)];
        const older = row("older", "assistant", 5, 0);

        expect(replyAnchorRow([...turn, older], turn[2]!)._id).toBe("text");
    });

    it("a task divider appended after a multi-row reply does not move its key to the final row", () => {
        const turn = [row("user", "user", 0, 1), row("text", "assistant", 1, 1), row("tool", "tool", 2, 1), row("final", "assistant", 3, 1)];
        const divider = row("divider", "system", 4, 1);

        expect(replyAnchorRow([...turn, divider], turn[3]!)._id).toBe("text");
    });
});

describe("the rows the suggestion model reads", () => {
    type Row = { _id: string };
    const ids = (rows: Row[]) => rows.map((row) => row._id);

    it("a tool turn longer than one page is read whole, its user prompt included, then the older rows of the page", () => {
        // Newest first: the reply's rows, the user prompt that began it (on the second page), then an older turn on the first page.
        const turnRows = [{ _id: "final" }, { _id: "tool" }, { _id: "text" }, { _id: "prompt" }];
        const pageRows = [{ _id: "final" }, { _id: "tool" }, { _id: "text" }, { _id: "older" }];

        expect(ids(followupModelRows(turnRows, pageRows))).toEqual(["final", "tool", "text", "prompt", "older"]);
    });

    it("a turn that fits in one page is read as that page", () => {
        const page = [{ _id: "final" }, { _id: "text" }, { _id: "prompt" }];

        expect(ids(followupModelRows(page, page))).toEqual(["final", "text", "prompt"]);
    });
});

describe("withDeadline", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("aborts the call once its deadline passes, and nothing before it", async () => {
        let seen: AbortSignal | undefined;

        const outcome = withDeadline(1000, (signal) => {
            seen = signal;

            return new Promise<never>((_resolve, reject) => {
                signal.addEventListener("abort", () => reject(new Error("aborted")));
            });
        })
            .then(() => "resolved")
            .catch((error: Error) => error.message);

        vi.advanceTimersByTime(999);
        expect(seen?.aborted).toBe(false);

        vi.advanceTimersByTime(1);
        expect(seen?.aborted).toBe(true);
        await expect(outcome).resolves.toBe("aborted");
    });

    it("clears its deadline once a call succeeds, so no timer is left behind", async () => {
        await expect(withDeadline(1000, async () => "done")).resolves.toBe("done");
        expect(vi.getTimerCount()).toBe(0);
    });

    it("clears its deadline once a call fails, and the failure is the call's own", async () => {
        await expect(
            withDeadline(1000, async () => {
                throw new Error("provider failed");
            }),
        ).rejects.toThrow("provider failed");
        expect(vi.getTimerCount()).toBe(0);
    });
});

// A run's rows keep where the run ran, whatever its provider is later changed to. An unstamped row (written before the stamp) follows the endpoint.
describe("a run's rows keep where the run ran", () => {
    const row = async (extra: Record<string, unknown> = {}) =>
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("messages", {
                    message: { role: "assistant" },
                    model: "custom:p1/m1",
                    order: 1,
                    status: "complete",
                    stepOrder: 0,
                    threadId,
                    ...extra,
                }),
        );
    const localIds = async (messageIds: string[]) =>
        await harness.action(async (context: any) => await context.runQuery(localBrowserRowIds, { messageIds, userId: OWNER }));
    const localEndpoint = async () =>
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("aiUserPreferences", {
                    customAIProviders: { p1: { name: "Local", type: "local-browser" } },
                    userId: OWNER,
                }),
        );

    it("a row stamped as cloud stays cloud after its endpoint becomes local-browser", async () => {
        await localEndpoint();
        const stamped = await row({ localRun: false });

        await expect(localIds([stamped])).resolves.toEqual([]);
    });

    it("a row stamped as local stays local, and an unstamped row follows the endpoint", async () => {
        await localEndpoint();
        const local = await row({ localRun: true });
        const unstamped = await row();

        await expect(localIds([local, unstamped])).resolves.toEqual([local, unstamped]);
    });

    it("the stamp takes the run's locality when the run finishes", async () => {
        await localEndpoint();
        const id = await row();

        await harness.action(async (context: any) => await context.runMutation(stampRunLocality, { messageIds: [id], model: "custom:p1/m1", userId: OWNER }));

        await expect(localIds([id])).resolves.toEqual([id]);
    });
});

// The retry writes a reply's suggestions only while it is still the newest the composer shows, even when the leaf has not moved.
describe("the newest row the composer shows", () => {
    const addRow = async (order: number, role: string) =>
        await harness.run(async (ctx: any) => await ctx.db.insert("messages", { message: { role }, order, status: "complete", stepOrder: 0, threadId }));

    it("moves to a newer message in a thread without a leaf, so the older reply's write is stale", async () => {
        const reply = await addRow(1, "assistant");

        await expect(harness.run(async (ctx: any) => await newestShownRowIdHandler(ctx, { threadId }))).resolves.toBe(reply);

        const next = await addRow(2, "user");

        await expect(harness.run(async (ctx: any) => await newestShownRowIdHandler(ctx, { threadId }))).resolves.toBe(next);
    });

    // The write itself refuses a reply a newer message has superseded: the check and the write share one transaction.
    it("refuses the cache write of a superseded reply, and writes the one still shown", async () => {
        const reply = await addRow(1, "assistant");
        const next = await addRow(2, "user");
        const write = (lastMessageId: string, order: number, newestId: string) =>
            harness.action(
                async (context: any) =>
                    await context.runMutation(cacheFollowupSuggestions, {
                        lastMessageId,
                        order,
                        replyAt: order,
                        shown: { newestId },
                        suggestions: ["s?"],
                        threadId,
                    }),
            );

        await expect(write(reply, 1, reply)).resolves.toBe(false);
        await expect(write(next, 2, next)).resolves.toBe(true);
    });

    // A reset the job did not see (a `/clear` since it read the context) refuses the write too.
    it("refuses a write whose context reset is not the thread's current one", async () => {
        const reply = await addRow(1, "assistant");

        await expect(
            harness.action(
                async (context: any) =>
                    await context.runMutation(cacheFollowupSuggestions, {
                        lastMessageId: reply,
                        order: 1,
                        replyAt: 1,
                        shown: { newestId: reply, resetOrder: 7 },
                        suggestions: ["s?"],
                        threadId,
                    }),
            ),
        ).resolves.toBe(false);
    });
});

// The request's lease is a claim on the chat's own shard, not a field of the chat's row: each write of that row re-runs every live
// query that read it, and a claim re-runs none. The guards (lock, trash, delete, revoke) read the claim in their own mutation.
describe("the request's lease is a claim, and every guard reads it", () => {
    const SCOPE = "followup-dispatch";

    const begin = async (requestId: string, id = threadId) =>
        await harness.action(async (context: any) => await context.runMutation(beginFollowupDispatch, { requestId, threadId: id }));
    const end = async (requestId: string, claimedAt: number) =>
        await harness.action(async (context: any) => await context.runMutation(endFollowupDispatch, { claimedAt, requestId, threadId }));
    const hold = async () => await harness.action(async (context: any) => await context.runMutation(holdFollowupRevoke, { threadId }));
    const lease = async () =>
        await harness.run(
            async (ctx: any) =>
                await ctx.db
                    .query("idempotencyClaims")
                    .withIndex("by_scope_key", (q: any) => q.eq("scope", SCOPE).eq("key", threadId))
                    .first(),
        );
    const row = async () => await harness.run(async (ctx: any) => await ctx.db.get("threads", threadId));
    const inFlight = async () => await harness.run(async (ctx: any) => await followupDispatchInFlight(ctx, threadId));
    const lock = async () =>
        await harness.withIdentity({ userId: OWNER } as never).mutation(enableThreadLock as never, { passcode: "correct horse battery", threadId } as never);
    const trash = async () => await harness.action(async (context: any) => await context.runMutation(softDeleteThread, { threadId: threadId as never }));
    const hardDelete = async () =>
        await harness.action(async (context: any) => await context.runMutation(deleteAllForThreadIdAsync, { threadId: threadId as never }));

    const previousSecret = process.env.STORAGE_SIGNING_SECRET;

    beforeEach(() => {
        process.env.STORAGE_SIGNING_SECRET = "test-unlock-secret";
        vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ["Date"] });
    });

    afterEach(() => {
        vi.useRealTimers();

        if (previousSecret === undefined) {
            delete process.env.STORAGE_SIGNING_SECRET;
        } else {
            process.env.STORAGE_SIGNING_SECRET = previousSecret;
        }
    });

    it("begin and end write no row of the chat: the lease is one claim, taken and removed", async () => {
        const before = await row();
        const { cost, result: claimedAt } = await measureDb(async () => await begin("reply-1"));

        expect(claimedAt).toEqual(expect.any(Number));
        // Nothing is written to the chat, so no live query that read it runs again (its one read is the un-hinted `get`).
        expect(cost.byTable["threads"] ?? 0).toBe(0);
        await expect(row()).resolves.toEqual(before);
        await expect(lease()).resolves.toMatchObject({ claimedAt, key: threadId, scope: SCOPE });

        await end("reply-1", claimedAt as number);

        await expect(row()).resolves.toEqual(before);
        await expect(lease()).resolves.toBeNull();
    });

    describe.each([
        {
            guard: "the lock",
            refused: { code: "CONFLICT" },
            run: async () => await lock(),
            unchanged: (thread: any) => thread.lockedAt === undefined,
        },
        {
            guard: "the trash",
            refused: { code: "CONFLICT" },
            run: async () => await trash(),
            unchanged: (thread: any) => thread.deleted === undefined && thread.deletedAt === undefined,
        },
        {
            guard: "a hard delete",
            refused: { code: "CONFLICT" },
            run: async () => await hardDelete(),
            unchanged: (thread: any) => thread.deletingAt === undefined,
        },
    ])("$guard and a request, in both orders", ({ refused, run, unchanged }) => {
        it("the request begun first holds the guard back, and the guard lands once it has ended", async () => {
            const claimedAt = (await begin("reply-1")) as number;

            await expect(run()).rejects.toMatchObject(refused);
            expect(unchanged(await row())).toBe(true);

            await end("reply-1", claimedAt);

            await expect(run()).resolves.toBeDefined();
        });

        it("the guard landed first: no request begins, and no lease is left behind", async () => {
            await run();

            await expect(begin("reply-1")).resolves.toBeNull();
            await expect(lease()).resolves.toBeNull();
        });
    });

    describe("a grant's removal and a request, in both orders", () => {
        it("the request begun first: the removal's hold is refused", async () => {
            await begin("reply-1");

            await expect(hold()).resolves.toBeNull();
        });

        it("the hold taken first: no request begins, and none is left behind", async () => {
            await expect(hold()).resolves.toEqual(expect.any(Number));
            await expect(begin("reply-1")).resolves.toBeNull();
            await expect(lease()).resolves.toBeNull();
        });
    });

    it("refuses a second request on the chat while the first holds it, and does not queue it", async () => {
        const first = (await begin("reply-1")) as number;

        await expect(begin("reply-2")).resolves.toBeNull();
        await expect(lease()).resolves.toMatchObject({ claimedAt: first });

        await end("reply-1", first);

        // Nothing waited: the refused request took no place, so the chat is free for a new one.
        await expect(inFlight()).resolves.toBe(false);
    });

    it("a release from a request whose lease lapsed leaves the lease another request has taken", async () => {
        const stale = (await begin("reply-1")) as number;

        vi.setSystemTime(Date.now() + FOLLOWUP_DISPATCH_TTL_MS + 1000);

        const current = (await begin("reply-2")) as number;

        expect(current).toBeGreaterThan(stale);

        await end("reply-1", stale);

        await expect(inFlight()).resolves.toBe(true);
        await expect(lease()).resolves.toMatchObject({ claimedAt: current });
        await expect(lock()).rejects.toMatchObject({ code: "CONFLICT" });
    });

    it("a release that names another request leaves the lease", async () => {
        const claimedAt = (await begin("reply-1")) as number;

        await end("reply-other", claimedAt);

        await expect(inFlight()).resolves.toBe(true);
    });

    it("an expired lease frees the chat, for a lock and for the next request", async () => {
        await begin("reply-1");
        vi.setSystemTime(Date.now() + FOLLOWUP_DISPATCH_TTL_MS + 1000);

        await expect(inFlight()).resolves.toBe(false);
        await expect(begin("reply-2")).resolves.toEqual(expect.any(Number));

        vi.setSystemTime(Date.now() + FOLLOWUP_DISPATCH_TTL_MS + 1000);

        await expect(lock()).resolves.toBeDefined();
    });

    it("the purge takes an expired lease and leaves a live one", async () => {
        await begin("reply-1");
        await harness.action(async (context: any) => await context.runMutation(purgeExpiredClaims, {}));

        await expect(lease()).resolves.not.toBeNull();

        vi.setSystemTime(Date.now() + FOLLOWUP_DISPATCH_TTL_MS + 1000);
        await harness.action(async (context: any) => await context.runMutation(purgeExpiredClaims, {}));

        await expect(lease()).resolves.toBeNull();
    });

    // A version from before the claim wrote its lease on the chat's row. Until none is running, a live one still counts.
    describe("a live lease on the chat's row, from a version that wrote it there", () => {
        const legacy = async (expiresAt: number) =>
            await harness.run(async (ctx: any) => await ctx.db.patch("threads", threadId, { followupDispatch: { claimedAt: Date.now(), expiresAt } }));

        it("holds the lock, the delete, a request and a revoke hold back", async () => {
            await legacy(Date.now() + 60_000);

            await expect(inFlight()).resolves.toBe(true);
            await expect(lock()).rejects.toMatchObject({ code: "CONFLICT" });
            await expect(hardDelete()).rejects.toMatchObject({ code: "CONFLICT" });
            await expect(begin("reply-1")).resolves.toBeNull();
            await expect(hold()).resolves.toBeNull();
        });

        it("counts for nothing once it has expired", async () => {
            await legacy(Date.now() - 1);

            await expect(inFlight()).resolves.toBe(false);
            await expect(begin("reply-1")).resolves.toEqual(expect.any(Number));
        });
    });
});

describe("the suggestion chips a reply gets", () => {
    it("trims them and drops a blank one", () => {
        expect(suggestionTexts(["  Is it paid? ", " ".repeat(3), ""])).toEqual(["Is it paid?"]);
    });

    it("reads a placeholder the model echoed from a shared chat as the label, so no placeholder reaches the cache", () => {
        expect(suggestionTexts(["Write to ⟦N0a1b2c3d⟧?", "⟦N0a1b2c3d⟧"])).toEqual(["Write to [sensitive term]?", "[sensitive term]"]);
    });
});
