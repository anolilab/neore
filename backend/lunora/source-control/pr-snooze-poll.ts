/**
 * The host reads behind "snooze until its pull request changes" (`pr-snooze.ts`). They are the watch poller's (`pr-watch-poll.ts`): the
 * same read, lease, interval and give-up rule, kept on the links that wait instead of the ones that are watched.
 *
 * One read serves every chat of the person that waits on the pull request: its links share one lease and one next read. The interval grows
 * with the number of pull requests waited on, so a person who snoozes many chats costs the host no more reads than one who snoozes ten.
 * Each read arms its successor; the housekeeping sweep restarts a chain that was lost. A signed webhook of the repository brings the next
 * read forward (`hurrySnoozedReads`), never past that rate.
 */
import { v } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import { internalAction, internalMutation, internalQuery, type MutationCtx } from "../_generated/server";
import { currentUserShard } from "../lib/shard-context";
import { runAfterOnShard } from "../lib/shard-scheduler";
import type { OpenHost } from "./open-host";
import { openHost } from "./open-host";
import type { PullRequestKey } from "./pr-snooze";
import { countsFrom, endFollower, followersOf, pullRequestKeyOf, wakeFollower } from "./pr-snooze";
import type { PullRequestSnoozeState } from "./pr-snooze-logic";
import { decideSnooze } from "./pr-snooze-logic";
import { pullRequestLinksOf } from "./pr-thread-links";
import type { WatchTarget } from "./pr-watch-poll";
import {
    failureRunOf,
    PR_WATCH_LEASE_MS,
    PR_WATCH_MAX_TERMINAL_FAILURES,
    PR_WATCH_POLL_INTERVAL_MS,
    readObservation,
    runWatchPoll,
    TERMINAL_FAILURES,
    vObservation,
    vReadFailure,
} from "./pr-watch-poll";

/** Pull requests read per interval, as many as a person may watch. More than that share the interval's reads between them. */
const READS_PER_INTERVAL = 10;
/** Waiting links read at once: to count the pull requests, and to find the due ones. */
const SCAN_LIMIT = 500;
/** Between two reads a webhook asked for, per pull request waited on: three a minute for all of them, which is the poller's own rate. */
const HURRIED_READ_SPACING_MS = 20 * 1000;
/** The least time between two reads of one pull request, however often its repository calls. */
const HURRIED_READ_MIN_MS = 60 * 1000;

const vKey = { number: v.number(), repository: v.string(), userId: v.string() };

/** The person's waiting links by the pull request they wait on. */
const waitingByPullRequest = async (ctx: Pick<MutationCtx, "db">, userId: string): Promise<Doc<"pullRequestThreads">[][]> => {
    const links = await ctx.db
        .query("pullRequestThreads")
        .withIndex("by_user_and_snoozeActive", (q) => q.eq("userId", userId).eq("snoozeActive", true))
        .take(SCAN_LIMIT);

    return [...Map.groupBy(links, pullRequestKeyOf).values()];
};

const schedulePoll = async (ctx: Pick<MutationCtx, "scheduler">, { number, repository, userId }: PullRequestKey, delayMs: number): Promise<void> => {
    await runAfterOnShard(ctx.scheduler, delayMs, internal.source_control.pr_snooze_poll.pollSnoozedPullRequest, { number, repository, userId }, userId);
};

/** When the pull request is due: a chat that just started to wait on it makes it due at once, for all of them. */
const nextReadOf = (links: ReadonlyArray<Pick<Doc<"pullRequestThreads">, "snooze">>): number => Math.min(...links.map((link) => link.snooze?.nextReadAt ?? 0));

/** Shard sweep: asks for the reads that are due and that no chain asked for, the longest overdue first. */
export const dispatchDueSnoozes = internalMutation
    .input({})
    .output(v.object({ dispatched: v.number() }))
    .mutation(async ({ ctx }) => {
        const userId = currentUserShard();

        if (userId === undefined) {
            return { dispatched: 0 };
        }

        const waiting = await waitingByPullRequest(ctx, userId);
        const due = waiting
            .filter((links) => nextReadOf(links) <= ctx.now)
            .toSorted((a, b) => nextReadOf(a) - nextReadOf(b))
            .slice(0, READS_PER_INTERVAL);

        for (const [link] of due) {
            if (link !== undefined) {
                await schedulePoll(ctx, link, 0);
            }
        }

        return { dispatched: due.length };
    });

/**
 * Leases one read of the pull request for every chat that waits on it, when it is due. The next poll is armed here, for a read that never
 * lands; one that lands arms its own.
 */
export const pollSnoozedPullRequest = internalMutation
    .input(vKey)
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const followers = await followersOf(ctx, args);

        if (followers.length === 0 || nextReadOf(followers.map(({ link }) => link)) > ctx.now) {
            return null;
        }

        const lease = crypto.randomUUID();

        for (const { link } of followers) {
            await ctx.db.patch("pullRequestThreads", link._id, { snooze: { ...link.snooze, lease, nextReadAt: ctx.now + PR_WATCH_LEASE_MS } });
        }

        await runAfterOnShard(ctx.scheduler, 0, internal.source_control.pr_snooze_poll.readSnoozedPullRequest, { ...args, lease }, args.userId);
        await schedulePoll(ctx, args, PR_WATCH_LEASE_MS);

        return null;
    });

/** What the host read needs, or null once its lease is no longer the current one. */
export const readSnoozeTarget = internalQuery
    .input({ ...vKey, lease: v.string() })
    .output(v.union(v.null(), v.object({ noteAt: v.number() })))
    .query(async ({ args, ctx }) => {
        const links = await pullRequestLinksOf(ctx, args.userId, args.repository, args.number);
        const since = links.flatMap(({ createdAt, snooze }) => (snooze?.lease === args.lease ? [countsFrom({ createdAt, snooze })] : []));

        // From the second before the earliest snooze: the host's times are whole seconds, and a comment must be later than what is asked for.
        return since.length === 0 ? null : { noteAt: Math.min(...since) - 1000 };
    });

/** One host read for every chat that waits on the pull request, with the person's own token. */
export const readSnoozedPullRequest = internalAction
    .input({ ...vKey, lease: v.string() })
    .output(v.null())
    .action(async ({ args, ctx }) => {
        // Opened once a read: the token and the driver it is sent through must come from the same answer.
        let opened: OpenHost | undefined;
        const host = async (): Promise<OpenHost> => {
            opened ??= await openHost(ctx, args.userId, args.repository);

            return opened;
        };

        await runWatchPoll({
            fail: async (status) => await ctx.runMutation(internal.source_control.pr_snooze_poll.recordSnoozeFailure, { ...args, status }),
            read: async (): Promise<WatchTarget | null> => {
                const target = await ctx.runQuery(internal.source_control.pr_snooze_poll.readSnoozeTarget, args);

                return target === null
                    ? null
                    : { noteAt: target.noteAt, number: args.number, repository: args.repository, skipsBase: true, userId: args.userId };
            },
            readHost: async (target, token, stillCurrent) => {
                const { driver } = await host();

                return await readObservation(driver, target, token, stillCurrent);
            },
            record: async (observation) => await ctx.runMutation(internal.source_control.pr_snooze_poll.recordSnoozeObservation, { ...args, observation }),
            token: async () => {
                const { readToken } = await host();

                return await readToken();
            },
        });

        return null;
    });

/** Decides one read for every chat that asked for it, each against what its own snooze has seen, and arms the next for those that go on waiting. */
export const recordSnoozeObservation = internalMutation
    .input({ ...vKey, lease: v.string(), observation: vObservation })
    .output(v.null())
    .mutation(async ({ args: { lease, observation, ...key }, ctx }) => {
        const all = await followersOf(ctx, key);
        const followers = all.filter(({ link }) => link.snooze.lease === lease);
        const waiting: { link: Doc<"pullRequestThreads">; state: PullRequestSnoozeState }[] = [];

        for (const follower of followers) {
            const { snooze } = follower.link;
            const decision = decideSnooze({ ...snooze, since: countsFrom(follower.link) }, observation);

            if (decision.action === "keep") {
                // The chat's own time stays on the link: it is what ties the two together.
                waiting.push({ link: follower.link, state: { ...decision.state, since: snooze.since } });
            } else if (decision.action === "over") {
                await endFollower(ctx, follower, decision.reason);
            } else {
                await wakeFollower(ctx, follower, decision.reason);
                ctx.log.event("develop.snooze_ended", { reason: decision.reason });
            }
        }

        if (waiting.length === 0) {
            return null;
        }

        const { length } = await waitingByPullRequest(ctx, key.userId);
        const interval = PR_WATCH_POLL_INTERVAL_MS * Math.max(1, Math.ceil(length / READS_PER_INTERVAL));

        for (const { link, state } of waiting) {
            await ctx.db.patch("pullRequestThreads", link._id, { snooze: { ...state, nextReadAt: ctx.now + interval, readAt: ctx.now } });
        }

        await schedulePoll(ctx, key, interval);

        return null;
    });

/**
 * Notes a read that failed. It ends no snooze as a change, and the poll armed with the lease tries again. After as many failures that
 * retrying cannot cure as end a watch, nobody will ever read this pull request: the chat comes back and says so.
 */
export const recordSnoozeFailure = internalMutation
    .input({ ...vKey, lease: v.string(), status: vReadFailure })
    .output(v.null())
    .mutation(async ({ args: { lease, status, ...key }, ctx }) => {
        const followers = await followersOf(ctx, key);

        for (const follower of followers) {
            const { link } = follower;
            const { lease: held, ...snooze } = link.snooze;

            if (held !== lease) {
                continue;
            }

            const attempts = failureRunOf(snooze.readFailure, status);

            if (TERMINAL_FAILURES.has(status) && attempts >= PR_WATCH_MAX_TERMINAL_FAILURES) {
                await wakeFollower(ctx, follower, "unreadable");
                ctx.log.event("develop.snooze_ended", { reason: "unreadable", status });
            } else {
                await ctx.db.patch("pullRequestThreads", link._id, { snooze: { ...snooze, readFailure: { attempts, status } } });
            }
        }

        return null;
    });

/**
 * The person merged the pull request in Neore. That is no change to report to them, so a chat with others to wait on stays snoozed; one that
 * waited on this alone comes back. Called before the merge is recorded on the links, which would wake every one of them.
 */
export const endOwnMergedSnoozes = internalMutation
    .input(vKey)
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const followers = await followersOf(ctx, args);

        for (const follower of followers) {
            await endFollower(ctx, follower, "merged");
        }

        return null;
    });

/**
 * A signed delivery for the repository: something in it moved, so the pull requests waited on there are read sooner. The delivery itself
 * says nothing that is used, and however many come, the reads stay within the poller's own rate.
 */
export const hurrySnoozedReads = async (ctx: Pick<MutationCtx, "db" | "now" | "scheduler">, userId: string, repo: string): Promise<void> => {
    const waiting = await waitingByPullRequest(ctx, userId);
    const spacing = Math.max(HURRIED_READ_MIN_MS, HURRIED_READ_SPACING_MS * waiting.length);

    for (const links of waiting) {
        const [first] = links;

        // A read under way is left alone, and so is the wait after one that failed.
        if (first?.repository !== repo.toLowerCase() || links.some((link) => link.snooze?.lease !== undefined || link.snooze?.readFailure !== undefined)) {
            continue;
        }

        const at = Math.max(ctx.now, Math.max(...links.map((link) => link.snooze?.readAt ?? 0)) + spacing);

        if (at >= nextReadOf(links)) {
            continue;
        }

        for (const link of links) {
            if (link.snooze !== undefined) {
                await ctx.db.patch("pullRequestThreads", link._id, { snooze: { ...link.snooze, nextReadAt: at } });
            }
        }

        await schedulePoll(ctx, first, at - ctx.now);
    }
};
