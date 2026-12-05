/**
 * The jobs of the share card (`share-card.ts`, which holds the state table), on the owner's shard.
 *
 * - {@link syncShareCard}: the trigger's job. Reads the thread now, patches the card when its title or activity moved, and only
 *   then writes (one `.global()` statement, none when nothing changed). It never inserts, so it cannot bring back a swept card.
 * - {@link reconcileShareCards}: the housekeeping pass, once a day per shard, that repairs a card its writers or job missed (a title on a locked chat's card, a share
 *   whose card a rolled-back delete took), from the thread's fields and what references it.
 * - {@link discoverShareCards}: once a day per shard, the other half of that repair, for a chat the gate never reached: the owner's live grants, pending invites and current
 *   organization shares are paged by owner, and a chat among them with no gate gets its gate and its card.
 * - {@link sweepShareCards}: the housekeeping sweep (`shardSweeps()`) over the cards of a chat that is gone or has no gate (a gated chat is
 *   {@link reconcileShareCards}'s). Deletes a card nothing references: no grant that is not being deleted, no current organization share
 *   row, no pending invite, once the card's `updatedAt` (the last time a writer made or reused it) is older than `SHARE_GRACE_MS`. A card it
 *   keeps has its title refreshed from the chat's own state. It waits out an account merge, and any doubt keeps the card.
 */
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import { internalMutation, type MutationCtx } from "../_generated/server";
import type { Doc } from "../_generated/dataModel";
import { patchRow } from "../lib/patch";
import { claimOnce } from "../lib/claim-once";
import { currentUserShard } from "../lib/shard-context";
import { runAfterOnShard } from "../lib/shard-scheduler";
import { storedPage, storedRows } from "../lib/stored-row";
import { MAX_LENGTH } from "../lib/validators";
import { GRANT_COPIES_SCANNED, isTombstonedGrant } from "./live-grant";
import { SHARE_GRACE_MS } from "./org-share";
import { mergeRunning } from "./org-share-jobs";
import { cardFields, ensureShareCard, findShareCard } from "./share-card";

/**
 * Cards one sweep page takes, planned for the 25 statements each sibling job keeps (`org-share-jobs.ts`), the rest of the invocation's
 * 50 being headroom for a retry or a race. {@link referenceOf} reads exactly 4 at most (two filtered grant reads, the share row, one
 * invite read), and a card it finds unreferenced then costs a delete (2): worst 2 merge checks + 1 page read + 3 * (4 + 2) = 21.
 */
export const CARD_PAGE = 3;

/**
 * Chats one reconcile page takes, on the same plan. Per chat: the card read (1), {@link referenceOf}'s 4 and a write (2: an insert, a
 * patch or the card's delete): worst 2 + 3 * (1 + 4 + 2) = 23 (the page of chats is the shard's own table, no D1 statement).
 */
export const RECONCILE_PAGE = 3;

/**
 * Makes an existing card's title and activity right from the chat's own fields (the title is cut, and off for a locked, temporary,
 * deleted or trashed chat), writing only on a change. Never `updatedAt`: that is the last time a WRITER made or reused the card, which the
 * sweep ages it by, so a card nothing references does not stay young because its chat keeps being renamed. Visibility is the chat's own
 * state, so it never waits on whether the chat is still referenced.
 */
const refreshCard = async (ctx: MutationCtx, card: Doc<"threadShareCards">, thread: Doc<"threads">): Promise<void> => {
    const next = cardFields(thread, ctx.now);
    // A chat that moved to another account (a merged guest's) keeps the card its old owner made: this shard holds the thread, so the
    // thread's owner is the card's.
    const owner = thread.userId !== undefined && card.ownerId !== thread.userId ? { ownerId: thread.userId } : {};

    if (card.title !== next.title || card.lastActivityAt !== next.lastActivityAt || "ownerId" in owner) {
        await patchRow(ctx.db, "threadShareCards", card, { lastActivityAt: next.lastActivityAt, title: next.title, ...owner });
    }
};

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

        // No card: nothing to refresh, and the gate STAYS. A card a rolled-back delete took leaves the chat shared, and only the reconcile
        // pass can tell that from one nothing shares (it reads the references); it makes the card again or clears the gate.
        if (card !== null) {
            await refreshCard(ctx, card, thread);
        }

        return null;
    });

/**
 * Whether anything still references the chat's card: `yes` (a grant, a current share row or a pending invite that still holds), `no`
 * (none does), `unknown` (a page of grants came back full of tombstones, which proves nothing about the live ones: keep the card). Primary
 * reads, four at most. The database does the filtering, so a heap of expired grants or invites never fills a page: a grant holds until its
 * `expiresAt` has passed (`thread-read-access.ts`, so one expiring this very millisecond still holds) or for ever without one, an invite
 * until its own has passed (`acceptThreadInvite` refuses `expiresAt < now`).
 */
const referenceOf = async (ctx: MutationCtx, thread: Doc<"threads">): Promise<"no" | "unknown" | "yes"> => {
    let incomplete = false;

    for (const expiresAt of [{ gte: ctx.now }, { isNull: true }] as const) {
        const { page } = await ctx.db.threadAccess.findMany({
            consistency: "primary",
            limit: GRANT_COPIES_SCANNED,
            where: { expiresAt, threadId: thread._id },
        });

        if (storedRows(page).some((grant) => !isTombstonedGrant(grant))) {
            return "yes";
        }

        incomplete ||= page.length >= GRANT_COPIES_SCANNED;
    }

    if (thread.orgShareId !== undefined) {
        const share = await ctx.db.threadShares.findFirst({ consistency: "primary", where: { shareId: thread.orgShareId } });

        if (share !== null && share.threadId === thread._id) {
            return "yes";
        }
    }

    // An invite is written with the card but its grant only when it is accepted, days later: a pending one keeps the card.
    const pending = await ctx.db.threadInvites.findFirst({
        consistency: "primary",
        where: { expiresAt: { gte: ctx.now }, status: "pending", threadId: thread._id },
    });

    if (pending !== null) {
        return "yes";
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
        const thread = await ctx.db.get("threads", card.threadId);

        // A chat with a gate is the reconcile pass's (it reads the references and the card itself): scanning it here too would read each
        // shared chat's references twice a cycle. This sweep covers the cards that pass cannot reach, those of a chat that is gone or has no gate.
        if (thread?.shareCard !== undefined) {
            continue;
        }

        // A writer sets `updatedAt` each time it makes or reuses the card, moments before its share commits: a young one is a share in flight.
        const young = ctx.now - card.updatedAt <= SHARE_GRACE_MS;

        if (thread === null) {
            // The chat is gone, so nothing can name the card (a young one waits, as a share may be in flight).
            if (!young) {
                await ctx.db.delete("threadShareCards", card._id);
            }
        } else if (!young && (await referenceOf(ctx, thread)) === "no") {
            await ctx.db.delete("threadShareCards", card._id);
        } else {
            // Kept (young, referenced, or unknown): its title still follows the chat's own state, gate or no gate. A chat whose gate never
            // got written has no trigger and no reconcile page, so this is what takes a locked chat's title off its card.
            await refreshCard(ctx, card, thread);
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
 * - an existing card: its title (cut, or off for a locked, temporary, deleted or trashed chat) and activity time are made right whatever the
 *   references say, since visibility is the chat's own state. Only a change writes, and never `updatedAt`.
 * - referenced (`yes`) with no card: the card is made.
 * - not referenced (`no`, a complete scan) and the card old or absent: the card goes and the gate is cleared. This is the ONLY place a
 *   gate is cleared (the inline delete clears it in the shard transaction, which rolls it back with the delete); `unknown` clears nothing.
 */
const reconcilePage = async (ctx: MutationCtx, cursor: string | null, { firstRun = false }: { firstRun?: boolean } = {}): Promise<void> => {
    const userId = currentUserShard();

    if (userId === undefined || (await mergeRunning(ctx, userId))) {
        return;
    }

    // Once a day, as {@link discoverPage}: the housekeeping visit is every few minutes.
    if (firstRun && !(await takeRepairDay(ctx, "reconcile", userId))) {
        return;
    }

    const threads = await ctx.db
        .query("threads")
        .withIndex("by_user_and_shareCard", (q) => q.eq("userId", userId).gte("shareCard", 0))
        .paginate({ cursor, numItems: RECONCILE_PAGE });

    for (const thread of threads.page) {
        const card = await findShareCard(ctx, thread._id);
        const reference = await referenceOf(ctx, thread);

        if (reference === "no" && (card === null || ctx.now - card.updatedAt > SHARE_GRACE_MS)) {
            // A complete scan found nothing, and the card (if any) is old: the one place the gate is cleared, after the references are known.
            if (card !== null) {
                await ctx.db.delete("threadShareCards", card._id);
            }

            await patchRow(ctx.db, "threads", thread, { shareCard: undefined });
        } else if (card !== null) {
            // Referenced, unknown or young: the title and activity follow the chat's own state, whatever the references say.
            await refreshCard(ctx, card, thread);
        } else if (reference === "yes") {
            const next = cardFields(thread, ctx.now);

            await ctx.db.insert("threadShareCards", {
                lastActivityAt: next.lastActivityAt,
                ownerId: userId,
                threadId: thread._id,
                ...(next.title !== undefined && { title: next.title }),
                updatedAt: next.updatedAt,
            });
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
        await reconcilePage(ctx, null, { firstRun: true });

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

/** How long a shard's repair passes (discovery, reconcile) wait after one has started: they read every sharing record the owner has. */
export const REPAIR_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Takes the shard's once-a-day turn for one repair pass, after the merge check (a pass that waits for a merge does not spend the day). */
const takeRepairDay = async (ctx: MutationCtx, pass: "discover" | "reconcile", userId: string): Promise<boolean> =>
    await claimOnce(ctx, `share-card-${pass}`, userId, REPAIR_INTERVAL_MS, userId);

/** The kinds of live reference {@link discoverShareCards} walks, in order. */
const PHASES = ["grants", "invites", "shares"] as const;

type Phase = (typeof PHASES)[number];

const vPhase = v.union(v.literal("grants"), v.literal("invites"), v.literal("shares"));

/**
 * References one discovery page reads. Per reference: the card read (1) and its write (2), so 2 merge checks + 1 page read +
 * 5 * 3 = 18, under the 25 each sibling job keeps.
 */
export const DISCOVER_PAGE = 5;

/**
 * One page of the owner's LIVE references of one kind, by owner: a grant that has not expired nor is being deleted, an invite still
 * pending and unexpired, an organization share row. Each names a chat; one that is still the owner's, still shared that way and has no
 * gate is made a card and a gate ({@link ensureShareCard}). The gated chats are {@link reconcilePage}'s: this exists for the writer
 * that failed after the `.global()` write of a grant or invite and before the gate (or card), which the gate-driven pass cannot see.
 */
const discoverPage = async (ctx: MutationCtx, phase: Phase, cursor: string | null, { firstRun = false }: { firstRun?: boolean } = {}): Promise<void> => {
    const userId = currentUserShard();

    if (userId === undefined || (await mergeRunning(ctx, userId))) {
        return;
    }

    // The housekeeping visit comes every few minutes; the pass walks every grant, invite and share of the owner, so it runs once a day.
    if (firstRun && !(await takeRepairDay(ctx, "discover", userId))) {
        return;
    }

    let found: { continueCursor: string | null; isDone: boolean; refs: { shareId?: string; threadId: Doc<"threads">["_id"] }[] };

    if (phase === "grants") {
        const page = storedPage(await ctx.db.threadAccess.findMany({ consistency: "primary", cursor, limit: DISCOVER_PAGE, where: { ownerId: userId } }));

        found = {
            continueCursor: page.continueCursor ?? null,
            isDone: page.isDone,
            refs: page.page
                .filter((grant) => !isTombstonedGrant(grant) && (grant.expiresAt === undefined || grant.expiresAt >= ctx.now))
                .map((grant) => {
                    return { threadId: grant.threadId };
                }),
        };
    } else if (phase === "invites") {
        const page = await ctx.db.threadInvites.findMany({
            consistency: "primary",
            cursor,
            limit: DISCOVER_PAGE,
            where: { ownerId: userId, status: "pending" },
        });

        found = {
            continueCursor: page.continueCursor ?? null,
            isDone: page.isDone,
            refs: page.page
                .filter((invite) => invite.expiresAt >= ctx.now)
                .map((invite) => {
                    return { threadId: invite.threadId };
                }),
        };
    } else {
        const page = await ctx.db.threadShares.findMany({ consistency: "primary", cursor, limit: DISCOVER_PAGE, where: { ownerId: userId } });

        found = {
            continueCursor: page.continueCursor ?? null,
            isDone: page.isDone,
            refs: page.page.map((row) => {
                return { shareId: row.shareId, threadId: row.threadId };
            }),
        };
    }

    for (const ref of found.refs) {
        const thread = await ctx.db.get("threads", ref.threadId);

        // A share row names a current share only while the thread carries its marker; a chat that is not the owner's is not ours to card.
        if (thread !== null && thread.userId === userId && thread.shareCard === undefined && (ref.shareId === undefined || thread.orgShareId === ref.shareId)) {
            await ensureShareCard(ctx, thread);
        }
    }

    if (!found.isDone && found.continueCursor) {
        await runAfterOnShard(ctx.scheduler, 0, internal.agent.share_card_jobs.discoverShareCardsContinue, { cursor: found.continueCursor, phase }, userId);
    } else if (PHASES.indexOf(phase) < PHASES.length - 1) {
        await runAfterOnShard(
            ctx.scheduler,
            0,
            internal.agent.share_card_jobs.discoverShareCardsContinue,
            { phase: PHASES[PHASES.indexOf(phase) + 1]! },
            userId,
        );
    }
};

/** Housekeeping sweep (`shardSweeps()`), on the owner's shard: chats with a live reference and no gate (see {@link discoverPage}). */
export const discoverShareCards = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx }) => {
        await discoverPage(ctx, "grants", null, { firstRun: true });

        return null;
    });

/** The next page of {@link discoverShareCards}, or the first of its next kind of reference. */
export const discoverShareCardsContinue = internalMutation
    .input({ cursor: v.optional(v.string().max(MAX_LENGTH.cursor)), phase: vPhase })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await discoverPage(ctx, args.phase, args.cursor ?? null);

        return null;
    });
