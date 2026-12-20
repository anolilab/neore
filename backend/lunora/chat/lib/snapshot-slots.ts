/**
 * A maker's cap of live snapshot links, held by places rather than counted (`chatSnapshotSlots`).
 *
 * Counting links and backing out when the count ran over is not atomic: two creates on different owners' shards can both back out, and
 * a create that stops between its insert and its recount leaves the link in. A place is one row under the unique
 * `(createdBy, slot)` index, so the store itself refuses a second claim of it, whichever shard asks and whatever order the writes land
 * in: at most {@link SNAPSHOT_MAX_PER_MAKER} places exist for a maker, so at most that many links hold one.
 *
 * The place is claimed FIRST, before the body and the link, and freed by every way a link ends (`snapshot-store.ts#deleteSnapshotRows`:
 * revoke, sweep, the end of a chat's sharing, erasure) because the link names it (`slotId`), and freed BEFORE the link goes, so the link
 * is the record that a release is still owed: a removal that stops after the place is gone leaves a link that counts against the range
 * (it holds no place any more, and a deleted place's id is never given to another link) and that a retry finds by its row. A place a
 * create claimed and then never used (it stopped before its link) lapses with the expiry it named, 30 days at most: the cap errs low by
 * that place, never high.
 *
 * A link that holds none of the maker's own places is counted here and the range of places is the cap less those links: a link made
 * before places existed (no `slotId`), and a link a build before the guest merge moved places with its links left under the guest's id.
 * Nothing makes either kind any more: the guest merge moves a link's place under the maker with it ({@link adoptMakerSlot}), through the
 * same unique index, and revokes the links that would not fit. A place the maker holds above the range (made while such links were
 * counted) stays and counts against it: only the lowest `n` places are handed out, where `n` and the live places held at `n` or above fit
 * in the range together, so the places never run past what the cap allows (a maker whose held places fill the range is refused until
 * links lapse or are revoked). The unique index still caps the places below `n`, whichever shard claims them.
 */
import { isUniqueViolation } from "../../lib/error-helpers";
import type { Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { systemDb } from "../../lib/rls/scope";
import { SNAPSHOT_MAX_PER_MAKER } from "./snapshot";
import { SNAPSHOT_CREATE_LEASE_MS, SNAPSHOT_ERASE_MARGIN_MS } from "./snapshot-lease";

/**
 * Rounds a claim goes: each reads the maker's places, then inserts one. A round is lost only to another create taking the same place
 * in between, and each loss means that create took one, so a few rounds settle a burst of them; a claim that loses them all is refused.
 */
const SLOT_CLAIM_ROUNDS = 3;

/**
 * What a claim came to: a place, no room (the maker is at the cap: a real refusal, answered only on a view whose links and places agree),
 * or `busy`, the rounds used up on creates that took the place first, or on links and places that a revoke made disagree, while room was
 * left (nothing is full, and a retry can succeed).
 */
export type SlotClaim = { id: Id<"chatSnapshotSlots">; kind: "claimed"; slot: number } | { kind: "busy" } | { kind: "full" };

/**
 * How many of the lowest places may be handed out: the largest `n` such that `n` places plus the live ones held at `n` or above fit in `places`
 * (the cap less the links that hold none). Places held above the range count against it, because the unique index caps only the places
 * below `n`: with `n` of them filled and those above still held, the places would run past what the cap allows. A maker whose held
 * places alone fill `places` gets 0.
 */
const claimableRange = (places: number, liveSlots: number[]): number => {
    for (let limit = Math.max(places, 0); limit > 0; limit -= 1) {
        if (limit + liveSlots.filter((slot) => slot >= limit).length <= places) {
            return limit;
        }
    }

    return 0;
};

/**
 * Writes the maker's place once one is picked: a new row (a create) or an existing one moved under the maker (a guest merge). It runs
 * after a lapsed holder's row is deleted, and a unique violation it throws means another claim took the place first: the round is lost.
 */
type SlotWrite = (slot: number) => Promise<Id<"chatSnapshotSlots">>;

/**
 * Picks the lowest free place in the maker's range and writes it through `write`, for at most `rounds` rounds. A place whose link has
 * lapsed is free: its row is deleted here (one) and taken, so a claim never waits for the sweep.
 */
const placeMakerSlot = async (
    ctx: Pick<MutationCtx, "db" | "now">,
    makerId: string,
    write: SlotWrite,
    rounds: number,
    /** A link the maker already holds that is being given its place: it counts as neither a link nor a placeless one, it is the one that will hold the place. */
    placing?: Id<"chatSnapshots">,
): Promise<SlotClaim> => {
    const db = systemDb(ctx);
    const readLive = async () => {
        // A page as long as the cap is a maker at it, whatever their places say (one more when a link of theirs is being placed and left out).
        const { page } = await db.chatSnapshots.findMany({
            consistency: "primary",
            limit: SNAPSHOT_MAX_PER_MAKER + (placing === undefined ? 0 : 1),
            where: { createdBy: makerId, expiresAt: { gt: ctx.now } },
        });

        return placing === undefined ? page : page.filter((link) => link._id !== placing);
    };
    let live = await readLive();
    /**
     * Whether the links and the places read a moment apart disagree, which is the only way a full cap can be a false one: a link counted
     * as holding no place may be one a revoke removed (its place first, then the link) between the two reads. A link that is still there
     * after the places were read held none at that read, so the view was whole and the refusal stands; one that is gone means the view
     * moved, and the links read again are the ones to count in the next round. One read, only on the way to a refusal.
     */
    const viewMoved = async (unplaced: typeof live): Promise<boolean> => {
        if (unplaced.length === 0) {
            return false;
        }

        const again = await readLive();
        const present = new Set(again.map((link) => link._id));

        if (unplaced.every((link) => present.has(link._id))) {
            return false;
        }

        live = again;

        return true;
    };

    for (let round = 0; round < rounds; round += 1) {
        if (live.length >= SNAPSHOT_MAX_PER_MAKER) {
            return { kind: "full" };
        }

        // At most one row a place, so at most the cap's worth: the page is the whole of the maker's places.
        const { page } = await db.chatSnapshotSlots.findMany({ consistency: "primary", limit: SNAPSHOT_MAX_PER_MAKER, where: { createdBy: makerId } });
        const own = new Set(page.map((row) => row._id));
        const unplaced = live.filter((link) => link.slotId === undefined || !own.has(link.slotId));
        const range = claimableRange(
            SNAPSHOT_MAX_PER_MAKER - unplaced.length,
            page.filter((row) => row.expiresAt > ctx.now).map((row) => row.slot),
        );

        if (range === 0) {
            if (await viewMoved(unplaced)) {
                continue;
            }

            return { kind: "full" };
        }

        const held = new Map(page.map((row) => [row.slot, row]));
        let slot = -1;
        let lapsed: Id<"chatSnapshotSlots"> | undefined;

        for (let candidate = 0; candidate < range; candidate += 1) {
            const holder = held.get(candidate);

            if (holder === undefined) {
                slot = candidate;
                lapsed = undefined;

                break;
            }

            if (slot === -1 && holder.expiresAt <= ctx.now) {
                slot = candidate;
                lapsed = holder._id;
            }
        }

        if (slot === -1) {
            if (await viewMoved(unplaced)) {
                continue;
            }

            return { kind: "full" };
        }

        if (lapsed !== undefined) {
            await db.delete("chatSnapshotSlots", lapsed);
        }

        try {
            return { id: await write(slot), kind: "claimed", slot };
        } catch (error) {
            if (!isUniqueViolation(error)) {
                throw error;
            }
        }
    }

    // Every round lost its place to another claim (each took one) or read links and places that disagreed (a revoke landed between the
    // reads): room was left at each look, so this is contention, not the cap, and a retry settles it.
    return { kind: "busy" };
};

/** The write of a new place for a link that expires at `expiresAt`; `beforeInsert` runs right before it. */
const insertingPlace =
    (ctx: Pick<MutationCtx, "db" | "now">, makerId: string, expiresAt: number, beforeInsert: () => void): SlotWrite =>
    async (slot) => {
        beforeInsert();

        return await systemDb(ctx).insert("chatSnapshotSlots", { claimedAt: ctx.now, createdBy: makerId, expiresAt, slot });
    };

/**
 * Claims the lowest free place in the maker's range for a new link. `expiresAt` is the link's. `beforeInsert` runs right before each place
 * is inserted and throws when the create may no longer write (`snapshot-lease.ts`), so a claim that stalled in its rounds writes nothing
 * past its create's deadline.
 */
export const claimMakerSlot = async (ctx: Pick<MutationCtx, "db" | "now">, makerId: string, expiresAt: number, beforeInsert: () => void): Promise<SlotClaim> =>
    await placeMakerSlot(ctx, makerId, insertingPlace(ctx, makerId, expiresAt, beforeInsert), SLOT_CLAIM_ROUNDS);

/**
 * One round of {@link claimMakerSlot}, for a caller with a statement budget to keep (a guest merge's link that holds no place): a place
 * another claim took first answers `busy`, and the caller decides again on its next call.
 */
export const claimMakerSlotOnce = async (ctx: Pick<MutationCtx, "db" | "now">, makerId: string, expiresAt: number): Promise<SlotClaim> =>
    await placeMakerSlot(
        ctx,
        makerId,
        // No deadline to keep: a merge moves links that already exist, it is no create an erasure waits out (`snapshot-lease.ts`).
        insertingPlace(ctx, makerId, expiresAt, () => {}),
        1,
    );

/**
 * One round of giving a link the maker already holds, and that holds no place, the lowest free place of the maker's range (the cap repair,
 * `snapshot-cap-repair.ts`). Unlike {@link claimMakerSlotOnce} the link is left out of the maker's links, which would otherwise count it
 * twice (as a live link and as a link holding none) and answer `full` at the cap whatever the places say. `expiresAt` is the link's. The
 * caller patches the link's `slotId` with the place and frees the place when it cannot.
 */
export const claimMakerSlotForLink = async (
    ctx: Pick<MutationCtx, "db" | "now">,
    makerId: string,
    link: { _id: Id<"chatSnapshots">; expiresAt: number },
): Promise<SlotClaim> =>
    await placeMakerSlot(
        ctx,
        makerId,
        // A repair of links that already exist: no create deadline to keep (`snapshot-lease.ts`).
        insertingPlace(ctx, makerId, link.expiresAt, () => {}),
        1,
        link._id,
    );

/**
 * Moves an existing place (a merged guest's, under the guest's id) under the maker, into the lowest free place of the maker's range, in
 * one round. The unique `(createdBy, slot)` index decides it against every create that claims at the same time, so the link that holds
 * the place can move to the maker with the cap held whichever shard asks: `full` means the maker has no room left (the link does not
 * move), `busy` that a claim took the place first or the view moved (a later call decides again). `claimedAt` is stamped anew, which is
 * the time the orphan reclaim (`chat/snapshots.ts#sweepOrphanSnapshotSlots`) counts its grace from for a place whose link has not
 * followed it yet.
 */
export const adoptMakerSlot = async (ctx: Pick<MutationCtx, "db" | "now">, makerId: string, slotId: Id<"chatSnapshotSlots">): Promise<SlotClaim> =>
    await placeMakerSlot(
        ctx,
        makerId,
        async (slot) => {
            await systemDb(ctx).patch("chatSnapshotSlots", slotId, { claimedAt: ctx.now, createdBy: makerId, slot });

            return slotId;
        },
        1,
    );

/**
 * Whether the maker holds more live links than the cap, read once the create's own link is in. The places hold the cap against other
 * creates, and a guest merge moves a link's place with it, so neither can put the maker over; this is the backstop for a link that holds
 * no place of the maker's (made before places existed, or moved by an earlier build's merge), which a claim counts only when it reads
 * the links. Counting again at commitment is the same decision every claim makes (the live links against the cap), so a create that tips
 * it over takes its rows back. One read, a page of `cap + 1`.
 */
export const makerIsOverCap = async (ctx: Pick<MutationCtx, "db" | "now">, makerId: string): Promise<boolean> => {
    const { page } = await systemDb(ctx).chatSnapshots.findMany({
        consistency: "primary",
        limit: SNAPSHOT_MAX_PER_MAKER + 1,
        where: { createdBy: makerId, expiresAt: { gt: ctx.now } },
    });

    return page.length > SNAPSHOT_MAX_PER_MAKER;
};

/**
 * Places one orphan sweep page reads: the page's own read and the one read of the links that name them are 2 statements, and each orphan
 * is one delete (2), so a page of the most is 42 of an invocation's 50.
 */
export const SNAPSHOT_ORPHAN_PAGE = 20;

/**
 * How long a place is left alone after it was claimed (or moved under a maker by a merge): the create's own deadline and the margin the
 * erasure waits past it (`snapshot-lease.ts`). A create writes its link within that deadline or backs out, so a place older than this
 * that no link names is not one a create is still about to use.
 */
export const SNAPSHOT_ORPHAN_GRACE_MS = SNAPSHOT_CREATE_LEASE_MS + SNAPSHOT_ERASE_MARGIN_MS;

/**
 * One page of the places no link names, deleted: a place a create claimed and never used (it died before its link), and one a build that
 * does not know places leaves behind when it removes the link (a rollback), which nothing else frees before the place's own expiry, up to
 * 30 days later. The pages walk every place with a cursor (the lapsed are skipped: they are the expiry sweep's), so a pass over healthy
 * places advances instead of reading the same ones. A link is asked for by the place's id, whoever made it (`by_slotId`): a link a merge moved
 * names a place under the new account, or the guest, and is found either way.
 */
export const reclaimOrphanSlotsPage = async (
    ctx: Pick<MutationCtx, "db" | "now">,
    cursor: string | null,
): Promise<{ cursor: string | null; deleted: number }> => {
    const db = systemDb(ctx);
    // No `where`: the cursor belongs to one query, and every page is its own invocation with its own clock, so a filter on the time
    // would change between pages. The lapsed are skipped here.
    const slots = await db.chatSnapshotSlots.findMany({ consistency: "primary", cursor, limit: SNAPSHOT_ORPHAN_PAGE });
    const settled = slots.page.filter((slot) => slot.expiresAt > ctx.now && slot.claimedAt <= ctx.now - SNAPSHOT_ORPHAN_GRACE_MS);
    const next = slots.isDone ? null : (slots.continueCursor ?? null);

    if (settled.length === 0) {
        return { cursor: next, deleted: 0 };
    }

    const named = await db.chatSnapshots.findMany({
        consistency: "primary",
        limit: settled.length,
        where: { slotId: { in: settled.map((slot) => slot._id) } },
    });
    const held = new Set(named.page.map((link) => link.slotId));
    const orphans = settled.filter((slot) => !held.has(slot._id));

    for (const slot of orphans) {
        await db.delete("chatSnapshotSlots", slot._id);
    }

    return { cursor: next, deleted: orphans.length };
};
