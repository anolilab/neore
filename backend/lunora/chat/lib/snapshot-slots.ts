/**
 * A maker's cap of live snapshot links, held by places rather than counted (`chatSnapshotSlots`).
 *
 * Counting links and backing out when the count ran over is not atomic: two creates on different owners' shards can both back out, and
 * a create that stops between its insert and its recount leaves the link in. A place is one row under the unique
 * `(createdBy, slot)` index, so the store itself refuses a second claim of it, whichever shard asks and whatever order the writes land
 * in: at most {@link SNAPSHOT_MAX_PER_MAKER} places exist for a maker, so at most that many links hold one.
 *
 * The place is claimed FIRST, before the body and the link, and freed by every way a link ends (`snapshot-store.ts#deleteSnapshotRows`:
 * revoke, sweep, the end of a chat's sharing, erasure) because the link names it (`slotId`). A place a create claimed and then never
 * used (it stopped before its link) lapses with the expiry it named, 30 days at most: the cap errs low by that place, never high.
 *
 * A link that holds none of the maker's own places is counted here and the range of places is the cap less those links: a link made
 * before places existed (no `slotId`), and a link a guest merge moved to the maker, which keeps the place it was made under (the
 * guest's id, freed with the link by its `slotId`). Nothing makes a link of the first kind any more, and the merge is the only way to
 * the second, so the range shrinks only by a merge. Every place the maker holds must then sit inside the range, or the account is
 * past what places can hold and is refused until links lapse or are revoked: a free place below a held one above the range would
 * otherwise let the count run over the cap.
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
 * Claims the lowest free place in the maker's range, or answers `null` when there is none (the maker is at the cap). A place whose link
 * has lapsed is free: its row is deleted here (one) and taken, so a create never waits for the sweep. `expiresAt` is the link's.
 */
export const claimMakerSlot = async (
    ctx: Pick<MutationCtx, "db" | "now">,
    makerId: string,
    expiresAt: number,
): Promise<{ id: Id<"chatSnapshotSlots">; slot: number } | null> => {
    const db = systemDb(ctx);
    // The maker's live links, read once: a page as long as the cap is a maker at it, whatever their places say.
    const live = await db.chatSnapshots.findMany({
        consistency: "primary",
        limit: SNAPSHOT_MAX_PER_MAKER,
        where: { createdBy: makerId, expiresAt: { gt: ctx.now } },
    });

    if (live.page.length >= SNAPSHOT_MAX_PER_MAKER) {
        return null;
    }

    for (let round = 0; round < SLOT_CLAIM_ROUNDS; round += 1) {
        // At most one row a place, so at most the cap's worth: the page is the whole of the maker's places.
        const { page } = await db.chatSnapshotSlots.findMany({ consistency: "primary", limit: SNAPSHOT_MAX_PER_MAKER, where: { createdBy: makerId } });
        const own = new Set<string>(page.map((row) => row._id as string));
        const unplaced = live.page.filter((link) => link.slotId === undefined || !own.has(link.slotId as string)).length;
        const range = SNAPSHOT_MAX_PER_MAKER - unplaced;

        // A place held above the range (a merge shrank it after the place was claimed): no free place below is safe to hand out.
        if (page.some((row) => row.slot >= range && row.expiresAt > ctx.now)) {
            return null;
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
            return null;
        }

        if (lapsed !== undefined) {
            await db.delete("chatSnapshotSlots", lapsed);
        }

        try {
            const id = await db.insert("chatSnapshotSlots", { claimedAt: ctx.now, createdBy: makerId, expiresAt, slot });

            return { id, slot };
        } catch (error) {
            if (!isUniqueViolation(error)) {
                throw error;
            }
        }
    }

    return null;
};
