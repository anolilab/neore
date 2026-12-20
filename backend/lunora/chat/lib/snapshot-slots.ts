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
 * before places existed (no `slotId`), and a link a guest merge moved to the maker, which keeps the place it was made under (the
 * guest's id, freed with the link by its `slotId`). Nothing makes a link of the first kind any more, and the merge is the only way to
 * the second, so the range shrinks only by a merge. A place the maker holds above the range (made before the merge shrank it) stays and
 * counts against it: only the lowest `n` places are handed out, where `n` and the live places held at `n` or above fit in the range
 * together, so the places never run past what the cap allows (a maker whose held places fill the range is refused until links lapse or are
 * revoked). The unique index still caps the places below `n`, whichever shard claims them.
 */
import { isUniqueViolation } from "../../lib/error-helpers";
import type { Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { systemDb } from "../../lib/rls/scope";
import { SNAPSHOT_MAX_PER_MAKER } from "./snapshot";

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
 * Claims the lowest free place in the maker's range. A place whose link has lapsed is free: its row is deleted here (one) and taken, so a
 * create never waits for the sweep. `expiresAt` is the link's. `beforeInsert` runs right before each place is inserted and throws when the
 * create may no longer write (`snapshot-lease.ts`), so a claim that stalled in its rounds writes nothing past its create's deadline.
 */
export const claimMakerSlot = async (
    ctx: Pick<MutationCtx, "db" | "now">,
    makerId: string,
    expiresAt: number,
    beforeInsert: () => void = () => {},
): Promise<SlotClaim> => {
    const db = systemDb(ctx);
    const readLive = async () => {
        // A page as long as the cap is a maker at it, whatever their places say.
        const { page } = await db.chatSnapshots.findMany({
            consistency: "primary",
            limit: SNAPSHOT_MAX_PER_MAKER,
            where: { createdBy: makerId, expiresAt: { gt: ctx.now } },
        });

        return page;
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

    for (let round = 0; round < SLOT_CLAIM_ROUNDS; round += 1) {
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

        beforeInsert();

        try {
            const id = await db.insert("chatSnapshotSlots", { claimedAt: ctx.now, createdBy: makerId, expiresAt, slot });

            return { id, kind: "claimed", slot };
        } catch (error) {
            if (!isUniqueViolation(error)) {
                throw error;
            }
        }
    }

    // Every round lost its place to another create (each took one) or read links and places that disagreed (a revoke landed between the
    // reads): room was left at each look, so this is contention, not the cap, and a retry settles it.
    return { kind: "busy" };
};

/**
 * Whether the maker holds more live links than the cap, read once the create's own link is in. The places hold the cap against other
 * creates, but a guest merge adds links that take no place, and one that lands between a create's claim and its insert leaves the create
 * past the range it was given. Counting again at commitment is the same decision every claim makes (the live links against the cap), so
 * the create that tips it over takes its rows back. A merge that lands after this look is the same as one after the create, which
 * leaves the account over the cap exactly as a merge always does and is cured by revoking (an unplaced link still counts in the range).
 * One read, a page of `cap + 1`.
 */
export const makerIsOverCap = async (ctx: Pick<MutationCtx, "db" | "now">, makerId: string): Promise<boolean> => {
    const { page } = await systemDb(ctx).chatSnapshots.findMany({
        consistency: "primary",
        limit: SNAPSHOT_MAX_PER_MAKER + 1,
        where: { createdBy: makerId, expiresAt: { gt: ctx.now } },
    });

    return page.length > SNAPSHOT_MAX_PER_MAKER;
};
