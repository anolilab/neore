/**
 * Develop mode: attaching pull requests that already exist to a thread, by hand, and the lists a thread shows.
 *
 * The person names pull requests; each one is read from the host with their own connector first, so only a pull
 * request they can see is linked, and its branch names are the host's own text (a long one is cut short). The link is written by an
 * internal mutation, which checks the thread is the caller's own and not deleted. A pull request that is already
 * linked to the thread is named, not added twice.
 */
import { LunoraError, v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { MutationCtx } from "../_generated/server";
import { internalMutation, internalQuery } from "../_generated/server";
import { authAction, authQuery, rateLimit } from "../lib/crpc";
import { isThreadLocked } from "../lib/thread-lock";
import { MAX_LENGTH } from "../lib/validators";
import type { HostTokenOutcome } from "./host-token";
import { openHost } from "./open-host";
import { isOpenLink, pullRequestKeyOf, waitOnNewLink } from "./pr-snooze";
import { rereadRelinkedLink } from "./pr-state";
import { linksFor, MAX_THREADS_PER_PULL_REQUEST, partitionLinks, pullRequestUrlOf, requireAddress, toOutput, vPullRequestThread } from "./pr-threads";
import { readFromHost } from "./read-host";

/** Pull requests one call may attach. Each one is a host read, so the list is short by design. */
const MAX_ATTACH_PER_CALL = 10;
/** Links one attach call keeps per thread, so its list stays a list. Agent-opened links are recorded past it (they are the agent's own record), so reads go wider. */
const MAX_LINKS_PER_THREAD = 20;
/** Link rows one thread's list reads: above the attach cap, so an agent-opened link past it still shows. */
const MAX_LINKS_READ_PER_THREAD = 100;
/** Threads one count read takes: the sidebar asks for the rows it shows, up to this many. */
const MAX_COUNT_THREADS = 200;
/** Link rows read per thread for its badge: above the attach cap, so one read is the whole unless agents opened many more. */
const MAX_COUNT_ROWS_PER_THREAD = 25;
/** Link rows read of a thread that has more than that, its newest first. Few threads do, and one call reads this many of them all together at most. */
const MAX_COUNT_ROWS_OF_A_LARGE_THREAD = 500;
const MAX_COUNT_ROWS_OF_LARGE_THREADS = 5000;

const vAddress = v.object({ number: v.number(), repository: v.string().max(MAX_LENGTH.key) });

const vAttachStatus = v.union(
    v.literal("attached"),
    v.literal("already_linked"),
    v.literal("forbidden"),
    v.literal("host_error"),
    v.literal("needs_reconnect"),
    v.literal("not_connected"),
    v.literal("not_found"),
    v.literal("rate_limited"),
    v.literal("pull_request_full"),
    v.literal("thread_full"),
);

const vAttachResult = v.object({ number: v.number(), repository: v.string(), status: vAttachStatus });

const fitText = (value: string | undefined): string | undefined => value?.slice(0, MAX_LENGTH.short);

const vVerifiedLink = v.object({
    baseBranch: v.optional(v.string().max(MAX_LENGTH.short)),
    headBranch: v.optional(v.string().max(MAX_LENGTH.short)),
    number: v.number(),
    repository: v.string().max(MAX_LENGTH.key),
});

type LinkStatus = "already_linked" | "attached" | "pull_request_full" | "thread_full";

/** Links one pull request to one of the user's live threads, within the bounds of both. */
const linkToThread = async (
    ctx: MutationCtx,
    userId: string,
    thread: Doc<"threads">,
    link: { baseBranch?: string; headBranch?: string; number: number; repository: string },
): Promise<LinkStatus> => {
    const address = requireAddress(link.repository, link.number);
    const { live } = await partitionLinks(ctx, await linksFor(ctx, userId, address.repository, address.number));
    const own = live.find((row) => row.threadId === thread._id);

    if (own !== undefined) {
        await rereadRelinkedLink(ctx, own);

        return "already_linked";
    }

    if (live.length >= MAX_THREADS_PER_PULL_REQUEST) {
        return "pull_request_full";
    }

    const onThread = await ctx.db
        .query("pullRequestThreads")
        .withIndex("by_user_and_threadId", (q) => q.eq("userId", userId).eq("threadId", thread._id))
        .take(MAX_LINKS_PER_THREAD);

    if (onThread.length >= MAX_LINKS_PER_THREAD) {
        return "thread_full";
    }

    const linkId = await ctx.db.insert("pullRequestThreads", {
        ...(link.baseBranch !== undefined && { baseBranch: link.baseBranch }),
        createdAt: ctx.now,
        ...(link.headBranch !== undefined && { headBranch: link.headBranch }),
        kind: "linked",
        number: address.number,
        repository: address.repository,
        threadId: thread._id,
        // The thread's title, as every other kind of link stores it: the header and the Work-on list read this field.
        // A locked chat's title is its content: the row keeps the address instead, and a read shows the live title.
        title: isThreadLocked(thread) ? `${address.repository}#${String(address.number)}` : (thread.title ?? `${address.repository}#${String(address.number)}`),
        url: await pullRequestUrlOf(ctx, userId, address),
        userId,
    });

    await waitOnNewLink(ctx, linkId);

    return "attached";
};

/** The host read said yes for these; the mutation decides which of them become rows. */
export const recordAttachedPullRequests = internalMutation
    .input({ links: v.array(vVerifiedLink), threadId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.array(vAttachResult))
    .mutation(async ({ args, ctx }) => {
        const thread = await ctx.db.get("threads", args.threadId as Id<"threads">);

        if (!thread || thread.deleted === true) {
            throw new LunoraError("NOT_FOUND", "That thread is not there");
        }

        if (thread.userId !== args.userId) {
            throw new LunoraError("FORBIDDEN", "That thread belongs to someone else");
        }

        const results: { number: number; repository: string; status: LinkStatus }[] = [];

        // Sequential on purpose: a pull request named twice in one call sees the row its first copy wrote.
        for (const link of args.links) {
            results.push({ ...requireAddress(link.repository, link.number), status: await linkToThread(ctx, args.userId, thread, link) });
        }

        return results;
    });

/**
 * Links a revert to every chat of the caller that is linked to the pull request it takes back, within the bounds a link by hand has: the
 * people who worked on the change see there that it is being undone.
 */
export const linkRevert = internalMutation
    .input({
        revert: v.object({ number: v.number(), repository: v.string().max(MAX_LENGTH.key) }),
        reverted: v.object({ number: v.number(), repository: v.string().max(MAX_LENGTH.key) }),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.object({ linked: v.number() }))
    .mutation(async ({ args, ctx }) => {
        const address = requireAddress(args.reverted.repository, args.reverted.number);
        const { live, threads } = await partitionLinks(ctx, await linksFor(ctx, args.userId, address.repository, address.number));
        const threadIds = new Set(live.map((row) => row.threadId));
        let linked = 0;

        for (const threadId of threadIds) {
            const thread = threads.get(threadId);

            if (thread != null && (await linkToThread(ctx, args.userId, thread, args.revert)) === "attached") {
                linked += 1;
            }
        }

        return { linked };
    });

/** The thread exists and is the caller's, checked before any host read so a refused request costs nothing. */
export const checkThreadForAttach = internalQuery
    .input({ threadId: v.string().max(MAX_LENGTH.id), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ ok: v.literal(true) }))
    .query(async ({ args, ctx }) => {
        const thread = await ctx.db.get("threads", args.threadId as Id<"threads">);

        if (!thread || thread.deleted === true) {
            throw new LunoraError("NOT_FOUND", "That thread is not there");
        }

        if (thread.userId !== args.userId) {
            throw new LunoraError("FORBIDDEN", "That thread belongs to someone else");
        }

        return { ok: true as const };
    });

/**
 * Attaches existing pull requests to one of your threads. Every one is read from the host first; a read the host
 * refuses is reported for that pull request and the rest still go through.
 */
export const attachPullRequests = authAction
    .use(rateLimit("sourceControl/write"))
    .input({
        pullRequests: v.array(vAddress).check((value) => value.length <= MAX_ATTACH_PER_CALL, { message: "Attach at most 10 pull requests at a time" }),
        threadId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.object({ results: v.array(vAttachResult) }))
    .action(async ({ args, ctx }) => {
        if (args.pullRequests.length === 0) {
            throw new LunoraError("BAD_REQUEST", "Attach between 1 and 10 pull requests at a time");
        }

        await ctx.runQuery(internal.source_control.pr_thread_attach.checkThreadForAttach, { threadId: args.threadId, userId: ctx.user.userId });

        // Every address is checked before the first host call, so a malformed one costs no reads.
        const addresses = args.pullRequests.map((pr) => requireAddress(pr.repository, pr.number));
        // A token by the host it is for. One renewed during a read is the one the next read there starts from, so a batch refreshes it once.
        const tokens = new Map<string, HostTokenOutcome>();
        const remember = (host: string, outcome: HostTokenOutcome): HostTokenOutcome => {
            const kept: HostTokenOutcome =
                "problem" in outcome ? outcome : { accessToken: outcome.accessToken, renew: async () => remember(host, await outcome.renew()) };

            tokens.set(host, kept);

            return kept;
        };
        const reads = [];

        for (const address of addresses) {
            const { driver, readToken } = await openHost(ctx, ctx.user.userId, address.repository);
            // By kind too: an address can name one host's origin and still belong to another host's driver.
            const host = `${driver.kind} ${driver.webOrigin}`;
            const token = tokens.get(host) ?? remember(host, await readToken());

            reads.push({ address, outcome: await readFromHost(driver, token, (request) => driver.getPullRequest(request, address)) });
        }

        const verified = reads.flatMap(({ address, outcome }) =>
            outcome.status === "ok"
                ? [
                      {
                          // A name longer than the stored shape is cut short, rather than failing the batch.
                          baseBranch: fitText(outcome.baseBranch),
                          headBranch: fitText(outcome.headBranch),
                          number: address.number,
                          repository: address.repository,
                      },
                  ]
                : [],
        );
        const recorded =
            verified.length === 0
                ? []
                : await ctx.runMutation(internal.source_control.pr_thread_attach.recordAttachedPullRequests, {
                      links: verified,
                      threadId: args.threadId,
                      userId: ctx.user.userId,
                  });
        // `recorded` answers the verified reads in order, so a pull request named twice gets an answer for each copy.
        let nextRecorded = 0;

        ctx.log.event("source_control.attach_pull_requests", { count: args.pullRequests.length, verified: verified.length });

        return {
            results: reads.map(({ address, outcome }) => {
                if (outcome.status !== "ok") {
                    return { number: address.number, repository: address.repository, status: outcome.status };
                }

                const status = recorded[nextRecorded]?.status ?? "host_error";

                nextRecorded += 1;

                return { number: address.number, repository: address.repository, status };
            }),
        };
    });

/** Every pull request one thread is linked to, newest first: the ones it attached and the one a run opened it from. */
export const listForThread = authQuery
    .input({ threadId: v.string().max(MAX_LENGTH.id) })
    .output(v.array(vPullRequestThread))
    .query(async ({ args, ctx }) => {
        const rows = await ctx.db
            .query("pullRequestThreads")
            .withIndex("by_user_and_threadId", (q) => q.eq("userId", ctx.user.userId).eq("threadId", args.threadId as Id<"threads">))
            // Newest rows first, so the cap drops the oldest links: the page reads the state of the first few it gets.
            .order("desc")
            .take(MAX_LINKS_READ_PER_THREAD);
        const { live, threads } = await partitionLinks(ctx, rows);

        // A pull request that is linked twice to one thread (an agent's link and a hand link) is one entry, the newest.
        const seen = new Set<string>();
        const newestFirst = live.toSorted((left, right) => right.createdAt - left.createdAt || right._id.localeCompare(left._id));

        return newestFirst
            .filter((row) => {
                const key = `${row.repository}#${String(row.number)}`;
                const duplicate = seen.has(key);

                seen.add(key);

                return !duplicate;
            })
            .map((row) => toOutput(row, threads.get(row.threadId)));
    });

/**
 * How many pull requests each of the given threads is linked to, for the sidebar's badges: the sidebar asks once, for
 * the threads it shows, and each row reads its number from that one answer. Link rows only, a few per thread and more for the
 * few threads that have many, so a change to a thread or its size never re-runs or outgrows it. A thread whose links were not all
 * read has `count` 0, so its badge is never a partial count; its `open` still tells that some are. A deleted thread is not in the sidebar, and a link its soft delete flagged is not counted.
 * `open` is how many of them can still change, as far as is known: a chat with none is not offered to be snoozed until one does.
 */
export const countsForThreads = authQuery
    .input({
        threadIds: v
            .array(v.string().max(MAX_LENGTH.id))
            .check((value) => value.length <= MAX_COUNT_THREADS, { message: "Ask for at most 200 threads at a time" }),
    })
    .output(v.array(v.object({ count: v.number(), open: v.number(), threadId: v.string() })))
    .query(async ({ args, ctx }) => {
        const counts: { count: number; open: number; threadId: string }[] = [];

        const threadIds = new Set(args.threadIds);
        let left = MAX_COUNT_ROWS_OF_LARGE_THREADS;

        for (const threadId of threadIds) {
            const newest = async (limit: number) =>
                await ctx.db
                    .query("pullRequestThreads")
                    .withIndex("by_user_and_threadId", (q) => q.eq("userId", ctx.user.userId).eq("threadId", threadId as Id<"threads">))
                    .order("desc")
                    .take(limit);
            let limit = MAX_COUNT_ROWS_PER_THREAD;
            let rows = await newest(limit + 1);

            if (rows.length > limit && left > 0) {
                limit = Math.min(MAX_COUNT_ROWS_OF_A_LARGE_THREAD, left);
                rows = await newest(limit + 1);
                left -= rows.length;
            }

            // A pull request counts once per thread, however many links name it.
            const distinct = new Set(rows.filter((row) => row.threadDeleted !== true).map((row) => pullRequestKeyOf(row)));
            const open = new Set(rows.filter((row) => isOpenLink(row)).map((row) => pullRequestKeyOf(row)));

            if (distinct.size > 0) {
                counts.push({ count: rows.length > limit ? 0 : distinct.size, open: open.size, threadId });
            }
        }

        return counts;
    });
