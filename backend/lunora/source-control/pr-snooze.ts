/**
 * A chat snoozed until a pull request linked to it changes. It waits on every open one at once, and the first that changes brings it back.
 * No run starts and nothing is written in the chat: only the snooze ends, and the row says why (`threads.snoozeWake`).
 *
 * The condition lives on the thread (`snoozePullRequestSince`, beside the time of `snoozedUntil`), and that column alone decides: whatever
 * wakes the chat clears it, and a link that still waits for a thread without it is let go before the host is asked again. The links carry
 * what was seen of each pull request (`pr-snooze-logic.ts`) and when it is read next (`pr-snooze-poll.ts`). A watch of the same pull
 * request (`pr-watch.ts`) has its own columns: neither reads or writes the other's.
 */
import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { MutationCtx } from "../_generated/server";
import { setThreadSnooze, wakeSnoozedThread } from "../agent/table-writes";
import type { SnoozeWakeReason } from "../chat/lib/snooze-wake";
import { SNOOZE_MAX_MS } from "../chat/lib/thread-state-logic";
import { patchRow } from "../lib/patch";
import { runAfterOnShard } from "../lib/shard-scheduler";
import { pullRequestLinksOf, someLinkOfThread } from "./pr-thread-links";

type PullRequestLink = Doc<"pullRequestThreads">;
type LinkSnooze = NonNullable<PullRequestLink["snooze"]>;

/** One pull request, as the person's shard holds its links. */
export interface PullRequestKey {
    number: number;
    repository: string;
    userId: string;
}

/** A chat that waits on a pull request, and the link it waits through. */
interface SnoozeFollower {
    link: PullRequestLink & { snooze: LinkSnooze };
    thread: Doc<"threads">;
}

/** Whether the pull request can still change, as far as is known. One whose state nobody read yet counts as open: the first look tells. */
export const isOpenLink = (link: Pick<PullRequestLink, "mergedAt" | "state" | "threadDeleted">): boolean =>
    link.threadDeleted !== true && link.mergedAt === undefined && link.state !== "closed" && link.state !== "merged";

export const pullRequestKeyOf = (link: Pick<PullRequestLink, "number" | "repository">): string => `${link.repository}#${String(link.number)}`;

/** Has the pull request read for the first time as soon as the shard gets to it. */
const askForFirstLook = async (ctx: Pick<MutationCtx, "scheduler">, { number, repository, userId }: PullRequestKey): Promise<void> => {
    await runAfterOnShard(ctx.scheduler, 0, internal.source_control.pr_snooze_poll.pollSnoozedPullRequest, { number, repository, userId }, userId);
};

/** From when on something counts as a change: the snooze, or the link when the pull request joined the chat after it. */
export const countsFrom = ({ createdAt, snooze }: { createdAt: number; snooze: LinkSnooze }): number => Math.max(snooze.since, createdAt);

/**
 * A pull request was just linked to the chat. One that is snoozed until its pull requests change waits on this one too, from now on: "its pull
 * requests" are those it has, not those it had. A link that is waited on through another row of the chat is not waited on twice.
 */
export const waitOnNewLink = async (ctx: Pick<MutationCtx, "db" | "now" | "scheduler">, linkId: Id<"pullRequestThreads">): Promise<void> => {
    const link = await ctx.db.get("pullRequestThreads", linkId);
    const thread = link === null ? null : await ctx.db.get("threads", link.threadId);
    const since = thread?.snoozePullRequestSince;

    if (link === null || since === undefined || (thread?.snoozedUntil ?? 0) <= ctx.now || !isOpenLink(link)) {
        return;
    }

    const isWaitedOn = await someLinkOfThread(
        ctx,
        link.userId,
        link.threadId,
        (other) => other._id !== link._id && other.snooze?.since === since && pullRequestKeyOf(other) === pullRequestKeyOf(link),
    );

    if (!isWaitedOn) {
        await ctx.db.patch("pullRequestThreads", link._id, { snooze: { nextReadAt: 0, since }, snoozeActive: true });
        await askForFirstLook(ctx, link);
    }
};

/** Lets a link go: its thread no longer waits on the pull request. */
const releaseLink = async (ctx: Pick<MutationCtx, "db">, link: PullRequestLink, state?: "closed" | "merged"): Promise<void> => {
    await patchRow(ctx.db, "pullRequestThreads", link, { snooze: undefined, snoozeActive: false, ...(state !== undefined && { state }) });
};

const releaseLinksOfThread = async (ctx: Pick<MutationCtx, "db">, userId: string, threadId: Id<"threads">): Promise<void> => {
    await someLinkOfThread(ctx, userId, threadId, async (link) => {
        if (link.snooze !== undefined) {
            await releaseLink(ctx, link);
        }

        return false;
    });
};

/**
 * Snoozes the owner's chat until one of its open pull requests changes, as they chose it at `chosenAt` (`snoozeChoiceStamp`). What counts
 * is what came after that choice, however late it arrived. The first look is asked for at once.
 */
export const snoozeUntilPullRequestChange = async (
    ctx: Pick<MutationCtx, "db" | "now" | "scheduler">,
    thread: Doc<"threads">,
    chosenAt: number,
): Promise<"applied" | "no_open_pull_request" | "stale"> => {
    const { userId } = thread;

    if (thread.snoozeChosenAt !== undefined && chosenAt < thread.snoozeChosenAt) {
        return "stale";
    }

    const open = new Map<string, PullRequestLink>();
    const others: PullRequestLink[] = [];

    if (userId !== undefined) {
        await someLinkOfThread(ctx, userId, thread._id, (link) => {
            // A pull request linked twice (by the agent and by hand) is waited on once.
            if (isOpenLink(link) && !open.has(pullRequestKeyOf(link))) {
                open.set(pullRequestKeyOf(link), link);
            } else if (link.snooze !== undefined) {
                others.push(link);
            }

            return false;
        });
    }

    if (userId === undefined || open.size === 0) {
        return "no_open_pull_request";
    }

    const since = Math.min(chosenAt, ctx.now);

    await setThreadSnooze(ctx.db, thread, ctx.now + SNOOZE_MAX_MS, chosenAt, since);

    for (const link of others) {
        await releaseLink(ctx, link);
    }

    for (const link of open.values()) {
        await ctx.db.patch("pullRequestThreads", link._id, { snooze: { nextReadAt: 0, since }, snoozeActive: true });
        await askForFirstLook(ctx, link);
    }

    return "applied";
};

/**
 * The person's chats that wait on the pull request now. A link whose chat does not any more is let go here, before any host read: one that
 * woke, was snoozed in another way, or is gone. A chat put in the trash or the archive while it waited ends its snooze too, or it would
 * come back from there hidden, with nothing left to wake it.
 */
export const followersOf = async (ctx: Pick<MutationCtx, "db" | "now">, key: PullRequestKey): Promise<SnoozeFollower[]> => {
    const followers: SnoozeFollower[] = [];
    const links = await pullRequestLinksOf(ctx, key.userId, key.repository, key.number);

    for (const link of links) {
        const { snooze } = link;

        if (snooze === undefined) {
            continue;
        }

        const thread = await ctx.db.get("threads", link.threadId);

        if (thread === null || thread.deletingAt !== undefined || thread.userId !== key.userId || thread.snoozePullRequestSince !== snooze.since) {
            await releaseLink(ctx, link);
        } else if (thread.deleted === true || thread.status === "archived" || (thread.snoozedUntil ?? 0) <= ctx.now) {
            await wakeSnoozedThread(ctx.db, thread);
            await releaseLinksOfThread(ctx, key.userId, thread._id);
        } else {
            followers.push({ link: { ...link, snooze }, thread });
        }
    }

    return followers;
};

/** Brings the chat back, marked with the pull request and what happened to it, and lets all of its links go. */
export const wakeFollower = async (ctx: Pick<MutationCtx, "db">, { link, thread }: SnoozeFollower, reason: SnoozeWakeReason): Promise<void> => {
    await wakeSnoozedThread(ctx.db, thread, { number: link.number, reason, repository: link.repository });
    await releaseLinksOfThread(ctx, link.userId, thread._id);
};

/**
 * One of the chat's pull requests has ended, and that is no news to the person: it had ended before the snooze, or they merged it here.
 * The chat goes on waiting for its others, and comes back when this was the last: nothing would ever wake it.
 */
export const endFollower = async (ctx: Pick<MutationCtx, "db">, follower: SnoozeFollower, reason: "closed" | "merged"): Promise<void> => {
    const { link, thread } = follower;
    const waitsOnAnother = await someLinkOfThread(ctx, link.userId, thread._id, (other) => other._id !== link._id && other.snooze?.since === link.snooze.since);

    if (!waitsOnAnother) {
        await wakeFollower(ctx, follower, reason);
    }

    await releaseLink(ctx, link, reason);
};
