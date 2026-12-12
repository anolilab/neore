/**
 * The share card of a chat: a `.global()` row (`threadShareCards`) that gives a list of shared chats a title and an activity time
 * without a request to each owner's shard.
 *
 * THE CARD DECORATES, IT NEVER DECIDES. Who may see or open a chat is the grant (`threadAccess`) or the organization share row
 * (`threadShares`); a card is joined to those by `threadId` for its title and time only, and a card with neither is inert. So every
 * failure here ends in a missing or stale title, never in access.
 *
 * Lifecycle. The thread's `shareCard` is the gate: unset until a writer makes the card, then a number (0, or the due time of a
 * pending activity sync). Everything below runs on the owner's shard and looks at that field alone, never at the `.global()` table,
 * to decide whether a chat has a card.
 *
 * - Written (insert, or patch when one is there) by `createThreadInvite` and `setThreadOrgShare` ({@link ensureShareCard}).
 * - Refreshed by the `threads` trigger (`share-card-triggers.ts`): a rename, a lock, a trash or a temporary flip at once, a reply
 *   debounced. The job only PATCHES a card, so it never brings back one the sweep removed.
 * - Deleted inline by {@link endShareCard} where every kind of sharing ends: the trash and the delete for good
 *   (`sharing.ts#revokeThreadGrants`, the purge's first page, the account erase). A lock, a refile or one grant being revoked leaves
 *   the card, because another share may remain, and there is no counting of shares. Two housekeeping passes (per shard, `share-card-jobs.ts`)
 *   also end one: the reconcile pass deletes an old card whose chat a complete scan finds referenced by nothing (and then clears the gate),
 *   and the sweep does the same for a card whose chat is gone or has no gate.
 * - Reconciled (`reconcileShareCards`, once a day per shard): the writers above and the trigger's job run outside the `.global()`
 *   write's transaction, so a failure can leave a card with a title it should not show, or a share with no card. The pass recomputes each
 *   gated chat's card from its fields and what references it, bounding both to a day. It is the only place a gate is cleared after the fact.
 * - Discovered (`discoverShareCards`, once a day per shard): a chat whose live grant, invite or share row exists with no gate (a writer
 *   that failed part way) gets its card and gate.
 * - Swept (`sweepShareCards`) once nothing references a card whose chat is gone or ungated: no live grant, no current organization share
 *   row, no pending invite. A card it keeps has its title refreshed.
 *
 * | thread.shareCard | card | grant / org row / pending invite | meaning                          | repair                                          |
 * | ---------------- | ---- | -------------------------------- | -------------------------------- | ----------------------------------------------- |
 * | set              | yes  | any                              | shared, or was                   | reconcile refreshes the title; keeps the card   |
 * | set              | yes  | none, card young                 | a share being written            | keeps                                           |
 * | set              | yes  | none, card old                   | orphan                           | reconcile deletes the card and clears the gate  |
 * | set              | none | some                             | a delete rolled back took it     | reconcile makes the card again                  |
 * | set              | none | none                             | swept, or its insert failed      | reconcile clears the gate                       |
 * | unset            | yes  | some                             | the gate write failed            | discovery sets the gate; sweep refreshes title  |
 * | unset            | yes  | none, card old                   | its thread is gone, or ended     | sweep deletes the card                          |
 * | unset            | none | some                             | the card write failed            | discovery makes the card and the gate           |
 * | unset            | none | -                                | never shared                     | -                                               |
 *
 * A title is never copied for a chat that is locked, temporary or deleted; a card that holds one loses it when the chat becomes one.
 */
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { patchRow } from "../lib/patch";
import { systemDb } from "../lib/rls/scope";
import { isThreadLocked } from "../lib/thread-lock";
import { type StoredRow, storedRows } from "../lib/stored-row";
import { MAX_LENGTH } from "../lib/validators";

type Writer = Pick<MutationCtx, "db" | "now">;

/** The longest title a card keeps: a thread's own title limit (`MAX_LENGTH.short`), so a card never holds more than the chat can; cut in `cardFields`. */
export const CARD_TITLE_MAX = MAX_LENGTH.short;

/** The thread fields a card is made from. */
export type CardSource = Pick<Doc<"threads">, "_creationTime" | "deleted" | "deletingAt" | "isTemporary" | "lastReplyAt" | "lockedAt" | "title" | "updatedAt">;

/** Whether the chat's title may be copied to a card: not locked, temporary or deleted (the review checklist's "locked threads" rule). */
export const cardMayShowTitle = (thread: Pick<CardSource, "deleted" | "deletingAt" | "isTemporary" | "lockedAt">): boolean =>
    !isThreadLocked(thread) && thread.isTemporary !== true && thread.deleted !== true && thread.deletingAt === undefined;

/** What a card holds for `thread`, built field by field. `title` is `undefined` when it is not to be shown. */
export const cardFields = (thread: CardSource, now: number): { lastActivityAt: number; title: string | undefined; updatedAt: number } => {
    return {
        lastActivityAt: thread.lastReplyAt ?? thread.updatedAt ?? thread._creationTime,
        title: cardMayShowTitle(thread) ? thread.title?.slice(0, CARD_TITLE_MAX) : undefined,
        updatedAt: now,
    };
};

/** The card of a chat, on the primary, past row-level security (a decision read: the row is never handed to a caller). */
export const findShareCard = async (ctx: Pick<MutationCtx, "db">, threadId: Id<"threads">) =>
    await systemDb(ctx).threadShareCards.findFirst({ consistency: "primary", where: { threadId } });

/** Chats per read of their cards, as the sidebar's participants read batches its chats. */
const CARDS_PER_READ = 25;

/**
 * The cards of `threadIds`, by thread, past row-level security: a card is the owner's alone, and a list shows it to a reader the
 * grant or the share row already admitted (the card DECORATES, so what is read here is never an admission). One statement per
 * {@link CARDS_PER_READ} chats; a chat with no card is absent from the map.
 */
export const findShareCards = async (
    ctx: Pick<QueryCtx, "db">,
    threadIds: ReadonlyArray<Id<"threads">>,
): Promise<Map<string, StoredRow<Doc<"threadShareCards">>>> => {
    const cards = new Map<string, StoredRow<Doc<"threadShareCards">>>();

    for (let from = 0; from < threadIds.length; from += CARDS_PER_READ) {
        const ids = threadIds.slice(from, from + CARDS_PER_READ);
        const { page } = await systemDb(ctx).threadShareCards.findMany({ limit: ids.length, where: { threadId: { in: [...ids] } } });

        for (const card of storedRows(page)) {
            cards.set(card.threadId, card);
        }
    }

    return cards;
};

/**
 * Makes sure the owner's chat has a card carrying its current title and activity, and sets the gate. Called by the two writers of a
 * share, on the owner's shard. The card's owner is the thread's, never an argument. An insert when there is none, a patch when a
 * swept-late or earlier card is still there, so a chat never holds two (`by_thread` is unique).
 *
 * `.global()` (D1) does not roll back with the shard: if the shard commit fails after this, the card stays and the sweep removes it.
 */
export const ensureShareCard = async (ctx: Writer, thread: Doc<"threads">): Promise<void> => {
    if (thread.userId === undefined) {
        return;
    }

    const fields = cardFields(thread, ctx.now);
    const existing = await findShareCard(ctx, thread._id);

    if (existing === null) {
        await ctx.db.insert("threadShareCards", {
            lastActivityAt: fields.lastActivityAt,
            ownerId: thread.userId,
            threadId: thread._id,
            ...(fields.title !== undefined && { title: fields.title }),
            updatedAt: fields.updatedAt,
        });
    } else {
        // The owner too: a chat that moved to another account (a guest's merged into the account it converted to) keeps the card the guest
        // made, which must now name the new owner, so the guest's erasure (`auth/hooks.ts#deleteMergedGuest`) never takes it. Through the
        // unguarded database when the owner differs: the guarded one refuses to update a row the caller does not own yet, and the thread
        // row, which is on this shard and owned by `thread.userId`, is what proves the new owner's claim.
        await patchRow(existing.ownerId === thread.userId ? ctx.db : systemDb(ctx), "threadShareCards", existing, { ...fields, ownerId: thread.userId });
    }

    if (thread.shareCard === undefined) {
        // Not through `patchRow`'s replace: a plain patch of the one field, so a stale copy of the row cannot undo another write.
        await ctx.db.patch("threads", thread._id, { shareCard: 0 });
    }
};

/**
 * Deletes the chat's card where every kind of sharing ends, and clears the gate. The card is `.global()` (D1) and goes at once, while the
 * shard transaction around it may still roll back (a delete that fails after this): the chat then keeps its share and has no card, which
 * the housekeeping pass (`share-card-jobs.ts#reconcileShareCards`) makes again. A chat that never had a card (the field unset) costs
 * no read of the `.global()` table. Returns the `.global()` statements it planned, as the repo counts them (a read is one, a delete is
 * two: 3 with a card, 1 when the card is already gone), for a caller that also drains global rows in the same invocation.
 */
export const endShareCard = async (ctx: Pick<MutationCtx, "db">, threadId: Id<"threads">): Promise<number> => {
    const thread = await ctx.db.get("threads", threadId);

    if (thread?.shareCard === undefined) {
        return 0;
    }

    let statements = 1;
    const card = await findShareCard(ctx, threadId);

    if (card !== null) {
        await ctx.db.delete("threadShareCards", card._id);
        statements += 2;
    }

    await patchRow(ctx.db, "threads", thread, { shareCard: undefined });

    return statements;
};
