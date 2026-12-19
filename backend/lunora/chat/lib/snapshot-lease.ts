/**
 * The time a snapshot create may keep writing, and what an account's erasure waits for before its last drain of the snapshot rows.
 *
 * A create writes three `.global()` rows (a place, a body, a link) with no transaction between them, and an erasure drains those tables
 * by the erased account's id. A create that passed its erasing check before the marker went up can still write after a scan of the
 * drain, and if its process then dies, nothing takes the rows back. The create therefore carries a deadline taken BEFORE that check
 * (`snapshotCreateDeadline`) and writes nothing past it (`chat/snapshots.ts#createSnapshot` asks before each insert, and backs out). A
 * create that saw no marker started before the marker, so its deadline is no later than the marker's time plus
 * {@link SNAPSHOT_CREATE_LEASE_MS}: the erasure waits until then and a margin (`snapshotCreatesInFlightUntil`) before its final drain, and
 * by then every row such a create will ever write is in, found by the ids it carries. The rows need no record of their own: the marker is
 * the durable side of the fence, and a create that dies at any point leaves rows the drain reaches.
 */
import type { QueryCtx } from "../../_generated/server";

/**
 * How long a create may keep writing, counted from the start of its invocation. Far above what three writes take, and the same as a pin
 * write's lease (`lib/account-moves.ts#PIN_WRITE_LEASE_MS`).
 */
export const SNAPSHOT_CREATE_LEASE_MS = 60_000;

/**
 * Added to the lease before the erasure drains: the clock of the shard that wrote the marker and the clock of the create's Worker can
 * differ, and a marker's time is that of its invocation's start, not of its commit. Also what a single write may take between the
 * create's last look at its deadline and its commit before it could outlive the wait.
 */
export const SNAPSHOT_ERASE_MARGIN_MS = 60_000;

/** The moment a create that starts now must have stopped writing by. Taken before the create's first read of an erasing marker. */
export const snapshotCreateDeadline = (): number => Date.now() + SNAPSHOT_CREATE_LEASE_MS;

/** Whether a create with this deadline may still write. The wall clock, never the invocation's `now`: a create that stalled must see it. */
export const snapshotCreateMayWrite = (deadline: number): boolean => Date.now() <= deadline;

/**
 * The moment after which no create that began before the account's erasing marker can write any more, or null when that has passed (or no
 * erasure marks the account). The earliest of the account's erasing markers decides: a later one (a cleanup run's heartbeat renews its own)
 * only stands for a later time, so it never shortens the wait. Read on the primary.
 */
export const snapshotCreatesInFlightUntil = async (context: Pick<QueryCtx, "db">, userId: string, now: number): Promise<number | null> => {
    const { page } = await context.db.accountMoves.findMany({ consistency: "primary", where: { userId } });
    const marks = page.filter((row) => row.kind === "erasing").map((row) => row.createdAt);

    if (marks.length === 0) {
        return null;
    }

    const until = Math.min(...marks) + SNAPSHOT_CREATE_LEASE_MS + SNAPSHOT_ERASE_MARGIN_MS;

    return until > now ? until : null;
};
