/**
 * The repair that brings a maker back under the cap of live snapshot links when a rollout left one above it.
 *
 * The maker's cap is held by places (`snapshot-slots.ts`), and a placed link can never run past it. What can is a link that holds no place:
 * one a build from before places inserted, whose create then died before its recount (a new build's recount normally backs the create
 * out). Such a link is the only way to 51, so the candidates are the placeless live links, found by `slotId` unset, and a maker is
 * looked at only through them.
 *
 * Per maker, from their SETTLED links (made longer ago than the create's deadline plus margin, {@link SNAPSHOT_ORPHAN_GRACE_MS}: a
 * younger one may belong to a create that is still about to recount, and counting it would revoke an old link of someone who made
 * nothing wrong):
 *
 * 1. above the cap, the surplus is revoked by the rule of the guest merge (the newest links are kept, the oldest go, through
 *    `deleteSnapshotRows`: body, place, the link last), whether or not the oldest holds a place;
 * 2. a placeless link left is given a free place in the range (`claimMakerSlotForLink`), so the cap is held by the index again.
 *
 * Only a maker AT the cap or above it is touched: below it a placeless link costs nothing, it lapses with its expiry, and giving every
 * link of the last 30 days a place would be work with no effect on the cap.
 *
 * Every step decides from what it reads, so a call repeated or cut off at any statement is safe: a revoked link is gone and a placed link
 * is not a candidate. A place claimed for a link and never written to it (the process died, or the link was revoked in between) is a place
 * no link names, which the orphan reclaim takes after its grace. A page ends when the statement budget is spent and the same page is read
 * again by the next call.
 */
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { chatLogger } from "../../lib/logger";
import { systemDb } from "../../lib/rls/scope";
import type { StatementBudget } from "../../lib/statement-budget";
import { SNAPSHOT_MAX_PER_MAKER } from "./snapshot";
import { newestFirst } from "./snapshot-merge";
import { claimMakerSlotForLink, SNAPSHOT_ORPHAN_GRACE_MS } from "./snapshot-slots";
import { SNAPSHOT_DELETES_PER_LINK, deleteSnapshotRows } from "./snapshot-store";

/** Placeless links one call reads to find makers. A few makers a call: each costs a read and, at the cap, up to a few writes. */
export const SNAPSHOT_REPAIR_PAGE = 10;

/** What one call may spend of an invocation's 50 `.global()` statements (a write counts 2): the removal batch's 44, the rest left as headroom. */
export const SNAPSHOT_REPAIR_BUDGET = 44;

/** A maker's links read at once: twice the cap, far above what a rollout overlap can reach, so the page is never the cap itself. */
const MAKER_READ = SNAPSHOT_MAX_PER_MAKER * 2;

/** A revoked link: its body, its place and its row, each a delete that reads before it writes. */
const REVOKE_STATEMENTS = SNAPSHOT_DELETES_PER_LINK * 2;

/**
 * A link's placement, worst case: the link read again (1), the claim (the maker's links 1, their places 1, a lapsed holder's delete 2,
 * the new place 2, a read again on the way to `full` 1) and the patch of the link (2), or the delete of the place when it is gone (2).
 */
const PLACE_STATEMENTS = 1 + 7 + 2;

export interface SnapshotCapRepairPage {
    /** The cursor of the call to run next: the page after this one, or this page again when the budget stopped it with work written. */
    cursor: string | null;
    /** Whether a next call is owed. */
    more: boolean;
    /** Links given a place. */
    placed: number;
    /** Links revoked. */
    revoked: number;
}

/** Takes `cost` statements from the budget when it has them. */
const charge = (budget: StatementBudget, cost: number): boolean => {
    if (budget.left < cost) {
        return false;
    }

    budget.left -= cost;

    return true;
};

/**
 * One page of the placeless live links and the repair of the makers it names, within `budget` statements.
 *
 * `cursor` belongs to one query (`slotId` unset, no filter on time: every page is its own invocation with its own clock), the expired
 * and the young are skipped in memory.
 */
export const repairOverCapMakersPage = async (
    ctx: Pick<MutationCtx, "db" | "now">,
    cursor: string | null,
    budget: StatementBudget,
): Promise<SnapshotCapRepairPage> => {
    const db = systemDb(ctx);
    const settledBefore = ctx.now - SNAPSHOT_ORPHAN_GRACE_MS;

    charge(budget, 1);

    const placeless = await db.chatSnapshots.findMany({ consistency: "primary", cursor, limit: SNAPSHOT_REPAIR_PAGE, where: { slotId: { isNull: true } } });
    const next = placeless.isDone ? null : (placeless.continueCursor ?? null);
    const makers = [...new Set(placeless.page.filter((link) => link.expiresAt > ctx.now && link.createdAt <= settledBefore).map((link) => link.createdBy))];
    let placed = 0;
    let revoked = 0;
    let stopped = false;

    const finish = (): SnapshotCapRepairPage => {
        if (placed > 0 || revoked > 0) {
            // Counts only: whose links they were is in no log.
            chatLogger.info(`snapshot cap repair: revoked ${String(revoked)} links above the cap, gave ${String(placed)} a place`);
        }

        // Stopped by the budget with something written: the same page again, which now finds that much less to do. Stopped with nothing
        // written (a link that cannot be placed, however often it is asked) moves on, so a chain always ends.
        return stopped && placed + revoked > 0 ? { cursor, more: true, placed, revoked } : { cursor: next, more: next !== null, placed, revoked };
    };

    for (const makerId of makers) {
        if (!charge(budget, 1)) {
            stopped = true;

            break;
        }

        const { page } = await db.chatSnapshots.findMany({
            consistency: "primary",
            limit: MAKER_READ,
            where: { createdBy: makerId, expiresAt: { gt: ctx.now } },
        });
        const settled = page.filter((link) => link.createdAt <= settledBefore).toSorted(newestFirst);

        if (settled.length < SNAPSHOT_MAX_PER_MAKER) {
            continue;
        }

        // The newest are kept, the oldest go, whether or not they hold a place: a place the revoke frees is one a link left takes below.
        const surplus = settled.slice(SNAPSHOT_MAX_PER_MAKER);

        for (const link of surplus) {
            if (!charge(budget, REVOKE_STATEMENTS)) {
                stopped = true;

                break;
            }

            await deleteSnapshotRows(ctx, [link]);
            revoked += 1;
        }

        if (stopped) {
            break;
        }

        const unplaced = settled.slice(0, SNAPSHOT_MAX_PER_MAKER).filter((row) => row.slotId === undefined);

        for (const link of unplaced) {
            if (!charge(budget, PLACE_STATEMENTS)) {
                stopped = true;

                break;
            }

            if (await placeLink(ctx, makerId, link._id)) {
                placed += 1;
            }
        }

        if (stopped) {
            break;
        }
    }

    return finish();
};

/**
 * Gives one placeless link a place: the link is read again (it may be revoked since the page), the place is claimed, then the link names
 * it. A claim that finds no place (`full`, or `busy`: another claim took it first) leaves the link as it is for the next run. A link that
 * vanished between the claim and its patch leaves a place no link names, which the orphan reclaim takes.
 */
const placeLink = async (ctx: Pick<MutationCtx, "db" | "now">, makerId: string, linkId: Id<"chatSnapshots">): Promise<boolean> => {
    const db = systemDb(ctx);
    const link: Doc<"chatSnapshots"> | null = await db.chatSnapshots.findFirst({ consistency: "primary", where: { _id: linkId } });

    if (link === null || link.slotId !== undefined || link.expiresAt <= ctx.now) {
        return false;
    }

    const claim = await claimMakerSlotForLink(ctx, makerId, link);

    if (claim.kind !== "claimed") {
        return false;
    }

    await db.patch("chatSnapshots", link._id, { slotId: claim.id });

    return true;
};
