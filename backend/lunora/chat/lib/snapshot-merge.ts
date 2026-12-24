/**
 * What a guest's merge does with the snapshot links that name the guest, so the account they land on is never above the caps.
 *
 * A link names its chat's owner (`ownerId`) and its maker (`createdBy`), and a guest is often both. The account the guest merges into
 * holds at most {@link SNAPSHOT_MAX_PER_OWNER} live links as owner and {@link SNAPSHOT_MAX_PER_MAKER} as maker, and the guest's links come
 * on top of what it has. The merge keeps the NEWEST links, as many as fit under each cap, and revokes the rest (their body, their place
 * and the link itself, in that order, through `deleteSnapshotRows`). Expired links count against nothing: they move as they are.
 *
 * Every call decides from the state it reads, so a call repeated or cut off at any statement is safe: a link is moved by one write that
 * changes both columns, a revoked link is gone, and what is left is read again by the next call, newest first.
 *
 * - The owner cap is counted: the account's live links as owner are read and the room left is spent newest first. Every create that names
 *   the account's chats, and this merge, run on the account's shard one at a time, so the count cannot move while the call spends it.
 * - The maker cap is held by places, never counted: an admin grantee's creates on other people's chats run on other shards. The merge moves
 *   the link's place with it, to the lowest free place of the account's range through the unique `(createdBy, slot)` index
 *   ({@link adoptMakerSlot}), BEFORE the link follows, so the place is the account's from the moment the link counts, and a create that
 *   takes the place first leaves the merge a different one or, with none left, `full`: the link is revoked. A link with no place of the
 *   guest's own (made before places existed) claims a new one.
 *
 * The three writes of a link (its place, its row, its body) are not one transaction; the order leaves a state the next call finishes:
 * after the place, the link still names the guest and its place already the account (found again, nothing to place); after the link, the
 * body still names the guest (moved by the next call, or handed to the link's accounts by the guest's erasure).
 */
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { authLogger } from "../../lib/logger";
import { withoutUndefined } from "../../lib/patch";
import { SNAPSHOT_MAX_PER_OWNER } from "./snapshot";
import type { SlotClaim } from "./snapshot-slots";
import { adoptMakerSlot, claimMakerSlotOnce } from "./snapshot-slots";
import { SNAPSHOT_DELETES_PER_LINK, deleteSnapshotRows } from "./snapshot-store";

/**
 * The guest's links one call reads, live and expired. Far above what the caps allow a guest (50 as owner and 50 as maker), so only expired
 * links the sweep has not taken can fill it, and a call that meets more moves what it read and reads again.
 */
const SNAPSHOT_MERGE_READ = 200;

/** `.global()` statements of a link that only changes hands: its patch (2), its body's read (1) and its body's patch (2). */
const MOVE_STATEMENTS = 5;

/**
 * The most statements a link the guest made takes to move: its place's read (1), the placement of it (the maker's links and places read
 * 1 each, a lapsed holder's delete 2, the patch of the place 2, and a read again on the way to `full` 1) and the move itself.
 */
const MOVE_PLACED_STATEMENTS = 1 + 7 + MOVE_STATEMENTS;

/** A revoked link: its body, its place and its row, each a delete that reads before it writes. */
const REVOKE_STATEMENTS = SNAPSHOT_DELETES_PER_LINK * 2;

export interface SnapshotMergePage {
    /** A place another claim took first: the call stopped, a later one decides the link again. */
    busy?: boolean;
    /** Nothing of the guest's is left: the read found no link, or all it found moved or revoked with none more behind. */
    done: boolean;
    moved: number;
    revoked: number;
    /** `.global()` statements the call used, the worst case of each link counted. */
    statements: number;
}

/** Moves the guest's two columns of a link's body (`ownerId`, `createdBy`) to the new account, each only where it still names the guest. */
const moveSnapshotBody = async (ctx: Pick<MutationCtx, "db">, bodyId: Id<"chatSnapshotBodies">, from: string, to: string): Promise<void> => {
    const body = await ctx.db.chatSnapshotBodies.findFirst({ consistency: "primary", where: { _id: bodyId } });

    if (body === null) {
        return;
    }

    const moved = withoutUndefined({
        createdBy: body.createdBy === from ? to : undefined,
        ownerId: body.ownerId === from ? to : undefined,
    });

    if (Object.keys(moved).length > 0) {
        await ctx.db.patch("chatSnapshotBodies", body._id, moved);
    }
};

/** Newest first: the link made last, then by id so two made in the same millisecond keep one order across calls. */
export const newestFirst = (first: Doc<"chatSnapshots">, second: Doc<"chatSnapshots">): number =>
    second.createdAt - first.createdAt || second._id.localeCompare(first._id);

/**
 * The place `link` holds under the new account once it moves: the one it already holds there (an earlier call moved it and stopped), the
 * guest's own place moved under the account, or a new one for a link that has none of the guest's.
 */
const placeFor = async (ctx: Pick<MutationCtx, "db" | "now">, link: Doc<"chatSnapshots">, from: string, to: string): Promise<SlotClaim> => {
    const held = link.slotId === undefined ? null : await ctx.db.chatSnapshotSlots.findFirst({ consistency: "primary", where: { _id: link.slotId } });

    if (held !== null && held.createdBy === to) {
        return { id: held._id, kind: "claimed", slot: held.slot };
    }

    return held !== null && held.createdBy === from ? await adoptMakerSlot(ctx, to, held._id) : await claimMakerSlotOnce(ctx, to, link.expiresAt);
};

/**
 * One call's share of the guest's snapshot links, within `budget` `.global()` statements: the live links newest first, each moved while
 * the account has room under every cap it takes and revoked once it has none, then the expired ones moved as they are.
 */
export const mergeSnapshotLinksPage = async (ctx: MutationCtx, from: string, to: string, budget: number): Promise<SnapshotMergePage> => {
    const { page } = await ctx.db.chatSnapshots.findMany({
        consistency: "primary",
        limit: SNAPSHOT_MERGE_READ + 1,
        where: { OR: [{ ownerId: from }, { createdBy: from }] },
    });
    let statements = 1;
    let moved = 0;
    let revoked = 0;

    const finish = (done: boolean, busy = false): SnapshotMergePage => {
        if (revoked > 0) {
            // A count only: whose links they were is in no log.
            authLogger.info(`[auth] revoked ${String(revoked)} snapshot links of guest ${from} that did not fit the caps of the account they merged into`);
        }

        return { ...(busy && { busy }), done, moved, revoked, statements };
    };

    const links = page.slice(0, SNAPSHOT_MERGE_READ);
    const live = links.filter((link) => link.expiresAt > ctx.now).toSorted(newestFirst);
    // The room the account has as the chats' owner: counted once, then spent. Only read when a link of the guest's takes some.
    let ownerRoom = 0;

    if (live.some((link) => link.ownerId === from)) {
        const owned = await ctx.db.chatSnapshots.findMany({
            consistency: "primary",
            limit: SNAPSHOT_MAX_PER_OWNER,
            where: { expiresAt: { gt: ctx.now }, ownerId: to },
        });

        statements += 1;
        ownerRoom = SNAPSHOT_MAX_PER_OWNER - owned.page.length;
    }

    for (const link of live) {
        const takesOwner = link.ownerId === from;
        const takesMaker = link.createdBy === from;
        const cost = Math.max(REVOKE_STATEMENTS, takesMaker ? MOVE_PLACED_STATEMENTS : MOVE_STATEMENTS);

        if (statements + cost > budget) {
            return finish(false);
        }

        statements += cost;

        const ownerFull = takesOwner && ownerRoom <= 0;
        const place = takesMaker && !ownerFull ? await placeFor(ctx, link, from, to) : undefined;

        if (place?.kind === "busy") {
            // Contention, not the cap: the call ends and the next one decides this link again from what it reads.
            return finish(false, true);
        }

        if (ownerFull || place?.kind === "full") {
            await deleteSnapshotRows(ctx, [link]);
            revoked += 1;

            continue;
        }

        await ctx.db.patch("chatSnapshots", link._id, {
            ...(takesOwner && { ownerId: to }),
            ...(takesMaker && { createdBy: to }),
            ...(place?.kind === "claimed" && place.id !== link.slotId && { slotId: place.id }),
        });
        await moveSnapshotBody(ctx, link.bodyId, from, to);
        moved += 1;
        ownerRoom -= Number(takesOwner);
    }

    const expired = links.filter((row) => row.expiresAt <= ctx.now);

    for (const link of expired) {
        if (statements + MOVE_STATEMENTS > budget) {
            return finish(false);
        }

        statements += MOVE_STATEMENTS;
        await ctx.db.patch("chatSnapshots", link._id, {
            ...(link.ownerId === from && { ownerId: to }),
            ...(link.createdBy === from && { createdBy: to }),
        });
        await moveSnapshotBody(ctx, link.bodyId, from, to);
        moved += 1;
    }

    return finish(page.length <= SNAPSHOT_MERGE_READ);
};
