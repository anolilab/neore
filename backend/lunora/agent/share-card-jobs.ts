/**
 * The jobs of the share card (`share-card.ts`, which holds the state table), on the owner's shard.
 *
 * - {@link syncShareCard}: the trigger's job. Reads the thread now, patches the card when its title or activity moved, and only
 *   then writes (one `.global()` statement, none when nothing changed). It never inserts, so it cannot bring back a swept card.
 * - {@link reconcileShareCards}: the housekeeping pass that repairs a card its writers or job missed (a title on a locked chat's card, a share
 *   whose card a rolled-back delete took), from the thread's fields and what references it.
 * - {@link sweepShareCards}: the housekeeping sweep (`shardSweeps()`). Deletes a card nothing references: no grant that is not being
 *   deleted, no current organization share row, no pending invite, once the card's `updatedAt` (the last time a writer made or reused it) is older than `SHARE_GRACE_MS`. Like its siblings
 *   (`org-share-jobs.ts`) it only ENDS things, never writes a row, and waits out an account merge. Any doubt keeps the card.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalMutation, type MutationCtx } from "../_generated/server";
import type { Doc } from "../_generated/dataModel";
import { patchRow } from "../lib/patch";
import { currentUserShard } from "../lib/shard-context";
import { runAfterOnShard } from "../lib/shard-scheduler";
import { storedPage, storedRows } from "../lib/stored-row";
import { MAX_LENGTH } from "../lib/validators";
import { GRANT_COPIES_SCANNED, isTombstonedGrant } from "./live-grant";
import { SHARE_GRACE_MS } from "./org-share";
import { mergeRunning } from "./org-share-jobs";
import { cardFields, findShareCard } from "./share-card";

/**
 * Cards one sweep page takes. Per card, in the common case: the grants read, the share row read by marker, the invites read, and a
 * delete (two statements): 2 merge checks + 1 page read + 4 * (3 + 2) = 23. A thread with many records pages its reads
 * ({@link REFERENCE_PAGES}), so the worst case is 2 + 1 + 4 * (7 + 2) = 39, under a Worker invocation's 50.
 */
export const CARD_PAGE = 4;

/** Chats one reconcile page takes: per chat the card read, {@link referenceOf}'s reads and at most one write (two statements), worst 2 + 1 + 3 * (1 + 7 + 2) = 33. */
export const RECONCILE_PAGE = 3;

/** What a paged read of a `.global()` table answers, as far as the reference scan needs it. */
interface Page<T> {
    continueCursor: string | null;
    isDone: boolean;
    page: ReadonlyArray<T>;
}

/** Pages of a chat's grants, and of its invites, one reference check reads (each of {@link GRANT_COPIES_SCANNED} rows). */
const REFERENCE_PAGES = 3;

export const syncShareCard = internalMutation
    .input({ threadId: v.id("threads") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const thread = await ctx.db.get("threads", args.threadId);

        if (thread?.shareCard === undefined) {
            return null;
        }

        // The window's job has come: the next reply schedules a new one. An earlier job (a rename) leaves a later stamp alone.
        if (thread.shareCard !== 0 && thread.shareCard <= ctx.now) {
            await ctx.db.patch("threads", thread._id, { shareCard: 0 });
        }

        const card = await findShareCard(ctx, thread._id);

        // No card (swept, or never made): the gate goes, so a later reply schedules nothing. A writer sets it again with a new card.
        if (card === null) {
            await patchRow(ctx.db, "threads", thread, { shareCard: undefined });

            return null;
        }

        const next = cardFields(thread, ctx.now);

        if (card.title !== next.title || card.lastActivityAt !== next.lastActivityAt) {
            // Not `updatedAt`: that is the last time a WRITER made or reused the card, which the sweep ages it by. A card nothing
            // references must not stay young because its chat keeps being renamed.
            await patchRow(ctx.db, "threadShareCards", card, { lastActivityAt: next.lastActivityAt, title: next.title });
        }

        return null;
    });

/**
 * Whether anything still references the chat's card: `yes` (a grant, a current share row or a pending invite that still holds), `no`
 * (a complete scan found none), `unknown` (the scan did not finish within {@link REFERENCE_PAGES}, which keeps the card). Primary reads.
 * The rules are the readers': a grant holds until its `expiresAt` has passed (`thread-read-access.ts`), an invite until its own has
 * (`acceptThreadInvite` refuses `expiresAt < now`), so one expiring this very millisecond still holds. Expired records are paged past, so
 * a heap of them never blocks the answer.
 */
const referenceOf = async (ctx: MutationCtx, thread: Doc<"threads">): Promise<"no" | "unknown" | "yes"> => {
    let incomplete = false;
    let cursor: string | null = null;

    for (let page = 0; page < REFERENCE_PAGES; page += 1) {
        const grants: Page<Doc<"threadAccess">> = await ctx.db.threadAccess.findMany({
            consistency: "primary",
            cursor,
            limit: GRANT_COPIES_SCANNED,
            where: { threadId: thread._id },
        });

        if (storedRows(grants.page).some((grant) => !isTombstonedGrant(grant) && (grant.expiresAt === undefined || grant.expiresAt >= ctx.now))) {
            return "yes";
        }

        if (grants.isDone) {
            break;
        }

        cursor = grants.continueCursor;
        incomplete ||= page === REFERENCE_PAGES - 1;
    }

    if (thread.orgShareId !== undefined) {
        const share = await ctx.db.threadShares.findFirst({ consistency: "primary", where: { shareId: thread.orgShareId } });

        if (share !== null && share.threadId === thread._id) {
            return "yes";
        }
    }

    // An invite is written with the card but its grant only when it is accepted, days later: a pending one keeps the card.
    cursor = null;

    for (let page = 0; page < REFERENCE_PAGES; page += 1) {
        const invites: Page<Doc<"threadInvites">> = await ctx.db.threadInvites.findMany({
            consistency: "primary",
            cursor,
            limit: GRANT_COPIES_SCANNED,
            where: { status: "pending", threadId: thread._id },
        });

        if (invites.page.some((invite) => invite.expiresAt >= ctx.now)) {
            return "yes";
        }

        if (invites.isDone) {
            break;
        }

        cursor = invites.continueCursor;
        incomplete ||= page === REFERENCE_PAGES - 1;
    }

    return incomplete ? "unknown" : "no";
};

const sweepCardsPage = async (ctx: MutationCtx, cursor: string | null): Promise<void> => {
    const userId = currentUserShard();

    if (userId === undefined || (await mergeRunning(ctx, userId))) {
        return;
    }

    const cards = storedPage(await ctx.db.threadShareCards.findMany({ consistency: "primary", cursor, limit: CARD_PAGE, where: { ownerId: userId } }));

    for (const card of cards.page) {
        // A writer sets `updatedAt` each time it makes or reuses the card, moments before its share commits: a young one is a share in flight.
        if (ctx.now - card.updatedAt <= SHARE_GRACE_MS) {
            continue;
        }

        const thread = await ctx.db.get("threads", card.threadId);

        // The chat is gone, so nothing can name the card; otherwise only a complete scan that found nothing deletes it.
        if (thread === null || (await referenceOf(ctx, thread)) === "no") {
            await ctx.db.delete("threadShareCards", card._id);
        }
    }

    if (!cards.isDone && cards.continueCursor) {
        await runAfterOnShard(ctx.scheduler, 0, internal.agent.share_card_jobs.sweepShareCardsContinue, { cursor: cards.continueCursor }, userId);
    }
};

/** Housekeeping sweep (`shardSweeps()`), on the owner's shard: cards nothing references (see {@link sweepCardsPage}). */
export const sweepShareCards = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx }) => {
        await sweepCardsPage(ctx, null);

        return null;
    });

/** The next page of {@link sweepShareCards}. */
export const sweepShareCardsContinue = internalMutation
    .input({ cursor: v.string().max(MAX_LENGTH.cursor) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await sweepCardsPage(ctx, args.cursor);

        return null;
    });

/**
 * One page of the owner's chats that have a card (the thread's `shareCard`, read by index), recomputing what each card should be. The
 * writers, the trigger's job and the inline delete are outside the shard transaction's rollback (the card is `.global()`, the
 * job is handed to the scheduler after the commit), so each can miss: a title left on a locked chat's card, a card deleted by a
 * delete that then rolled back. This pass bounds both to a housekeeping cycle.
 *
 * - referenced (`yes`): a missing card is made; otherwise the title (cut, or off for a locked, temporary, deleted or trashed chat) and
 *   the activity time are made right. Only a change writes, and never `updatedAt`.
 * - not referenced (`no`): the gate is cleared, and the card goes unless it is young (a share may be in flight).
 * - `unknown`: nothing is touched.
 */
const reconcilePage = async (ctx: MutationCtx, cursor: string | null): Promise<void> => {
    const userId = currentUserShard();

    if (userId === undefined || (await mergeRunning(ctx, userId))) {
        return;
    }

    const threads = await ctx.db
        .query("threads")
        .withIndex("by_user_and_shareCard", (q) => q.eq("userId", userId).gte("shareCard", 0))
        .paginate({ cursor, numItems: RECONCILE_PAGE });

    for (const thread of threads.page) {
        const card = await findShareCard(ctx, thread._id);
        const reference = await referenceOf(ctx, thread);

        if (reference === "yes") {
            const next = cardFields(thread, ctx.now);

            if (card === null) {
                await ctx.db.insert("threadShareCards", {
                    lastActivityAt: next.lastActivityAt,
                    ownerId: userId,
                    threadId: thread._id,
                    ...(next.title !== undefined && { title: next.title }),
                    updatedAt: next.updatedAt,
                });
            } else if (card.title !== next.title || card.lastActivityAt !== next.lastActivityAt) {
                await patchRow(ctx.db, "threadShareCards", card, { lastActivityAt: next.lastActivityAt, title: next.title });
            }
        } else if (reference === "no" && (card === null || ctx.now - card.updatedAt > SHARE_GRACE_MS)) {
            if (card !== null) {
                await ctx.db.delete("threadShareCards", card._id);
            }

            await patchRow(ctx.db, "threads", thread, { shareCard: undefined });
        }
    }

    if (!threads.isDone) {
        await runAfterOnShard(ctx.scheduler, 0, internal.agent.share_card_jobs.reconcileShareCardsContinue, { cursor: threads.continueCursor }, userId);
    }
};

/** Housekeeping sweep (`shardSweeps()`), on the owner's shard: the cards of its chats made right (see {@link reconcilePage}). */
export const reconcileShareCards = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx }) => {
        await reconcilePage(ctx, null);

        return null;
    });

/** The next page of {@link reconcileShareCards}. */
export const reconcileShareCardsContinue = internalMutation
    .input({ cursor: v.string().max(MAX_LENGTH.cursor) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await reconcilePage(ctx, args.cursor);

        return null;
    });
