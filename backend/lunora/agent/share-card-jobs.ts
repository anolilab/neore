/**
 * The jobs of the share card (`share-card.ts`, which holds the state table), on the owner's shard.
 *
 * - {@link syncShareCard}: the trigger's job. Reads the thread now, patches the card when its title or activity moved, and only
 *   then writes (one `.global()` statement, none when nothing changed). It never inserts, so it cannot bring back a swept card.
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

/** Pending invites one reference check reads; a full page is taken as "referenced". */
const INVITES_SCANNED = 5;

/**
 * Cards one sweep page takes. Per card: the grants read, the share row read by marker, the invites read, and a delete (two statements):
 * 2 merge checks + 1 page read + 4 * (3 + 2) = 23, under the 25 each sibling job is planned for (`org-share-jobs.ts`).
 */
export const CARD_PAGE = 4;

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

/** Whether anything still references the card. Primary reads; a full page, or any doubt, says yes. */
const isReferenced = async (ctx: MutationCtx, card: Doc<"threadShareCards">): Promise<boolean> => {
    const thread = await ctx.db.get("threads", card.threadId);

    // The chat is gone: nothing can name the card.
    if (thread === null) {
        return false;
    }

    const { page: grants } = await ctx.db.threadAccess.findMany({ consistency: "primary", limit: GRANT_COPIES_SCANNED, where: { threadId: card.threadId } });

    if (grants.length >= GRANT_COPIES_SCANNED || storedRows(grants).some((grant) => !isTombstonedGrant(grant))) {
        return true;
    }

    if (thread.orgShareId !== undefined) {
        const share = await ctx.db.threadShares.findFirst({ consistency: "primary", where: { shareId: thread.orgShareId } });

        if (share !== null && share.threadId === card.threadId) {
            return true;
        }
    }

    // An invite is written with the card but its grant only when it is accepted, days later: a pending one keeps the card.
    const { page: invites } = await ctx.db.threadInvites.findMany({
        consistency: "primary",
        limit: INVITES_SCANNED,
        where: { status: "pending", threadId: card.threadId },
    });

    return invites.length >= INVITES_SCANNED || invites.some((invite) => invite.expiresAt > ctx.now);
};

const sweepCardsPage = async (ctx: MutationCtx, cursor: string | null): Promise<void> => {
    const userId = currentUserShard();

    if (userId === undefined || (await mergeRunning(ctx, userId))) {
        return;
    }

    const cards = storedPage(await ctx.db.threadShareCards.findMany({ consistency: "primary", cursor, limit: CARD_PAGE, where: { ownerId: userId } }));

    for (const card of cards.page) {
        // A writer sets `updatedAt` each time it makes or reuses the card, moments before its share commits: a young one is a share in flight.
        if (ctx.now - card.updatedAt > SHARE_GRACE_MS && !(await isReferenced(ctx, card))) {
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
