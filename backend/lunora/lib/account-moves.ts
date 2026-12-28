/**
 * An account whose pins are being moved or erased. A guest merge (`lib/account-merge.ts`) and an account erasure
 * (`gdpr/workflows/deletion-workflow.ts`) mark the account before they touch its pins; a pin write by a marked account is refused
 * (`chat/pins/functions.ts`), and so is a run webhook save or rotation (`run-webhooks/functions.ts`), which the merge copies before it
 * clears the guest's shard. The marker is global and read on the primary, so every shard sees a move that has started.
 *
 * A marker belongs to the operation that wrote it: a merge ends only its own marker, so an erasure that overlaps it keeps its fence.
 *
 * A pin write checks the marker and renews the account's lease. A refused write renews nothing, so a marked account's retries cannot hold
 * a move back. Every pin write checks the marker again right before its insert (`refusesPinWrite`, `chat/pins/functions.ts`). A write
 * that passed the check cannot commit unseen: the move waits until no lease is in flight (`pinWritesInFlightUntil`) before it sweeps.
 */
import { v } from "lunorash/server";

import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { isUniqueViolation } from "./error-helpers";
import { MAX_LENGTH } from "./validators";

/**
 * The marker kinds. An erasure and a guest merge fence the account's pins; an importing marker only fences the erasure of the account a
 * merge imports rows into (the destination), so it does not block the destination's own pin writes.
 */
export type AccountMoveKind = "erasing" | "importing" | "merging";

/**
 * How long a pin write holds the account's lease. Longer than any pin mutation runs, so a lease that has run out has nothing left in
 * flight.
 */
export const PIN_WRITE_LEASE_MS = 60_000;

/** Expired lease rows a move's end or its reclaim call deletes at most. Each delete is two global statements, so 20 is 40. */
const LEASE_RECLAIM_BATCH = 20;

/**
 * Expired lease rows one pin admission deletes at most. An admission runs inside a pin write, which may also refuse and clean up its
 * routes, so it keeps to 10 (20 statements); the rest are reclaimed by later admissions. Worst case for a refused write is in
 * `chat/pins/functions.ts` (`REFUSED_WRITE_WORST`).
 */
export const ADMISSION_RECLAIM_BATCH = 10;

/**
 * Every lease row of the account. Lunora returns a read one page at a time, so a lease past the first page is read too: a missed writer
 * could let a refused write take back a route it still needs, or let an erasure sweep before that write commits.
 */
const leasesOf = async (context: Pick<QueryCtx, "db">, userId: string) => {
    const leases = [];
    let result = await context.db.pinWriteLeases.findMany({ consistency: "primary", where: { userId } });

    leases.push(...result.page);

    while (!result.isDone) {
        result = await context.db.pinWriteLeases.findMany({ consistency: "primary", cursor: result.continueCursor ?? undefined, where: { userId } });
        leases.push(...result.page);
    }

    return leases;
};

/** Whether the account's pins are being moved or erased right now. */
export const isAccountMoving = async (context: Pick<QueryCtx, "db">, userId: string, now: number): Promise<boolean> => {
    const { page } = await context.db.accountMoves.findMany({ consistency: "primary", where: { userId } });

    return page.some((row) => row.kind !== "importing" && isLiveMarker(row, now));
};

/**
 * How long a guest merge's marker fences the account. A merge that fails and is given up on leaves its marker; past this age the marker
 * stops blocking, so the account can pin again and its erasure can run. It is well past the merge's retry window and lease deferrals.
 */
export const MERGE_MARKER_MAX_AGE_MS = 60 * 60 * 1000;

/** Whether a marker still fences its account: an erasure always does; a merge does until it is too old to be a live merge. */
export const isLiveMarker = (row: { createdAt: number; kind: AccountMoveKind }, now: number): boolean =>
    row.kind === "erasing" || row.createdAt > now - MERGE_MARKER_MAX_AGE_MS;

/** Whether a guest merge is moving the account's rows right now: a live `merging` marker (the one a guest's plugin claims check). */
export const isAccountMerging = async (context: Pick<QueryCtx, "db">, userId: string, now: number): Promise<boolean> => {
    const { page } = await context.db.accountMoves.findMany({ consistency: "primary", where: { userId } });

    return page.some((row) => row.kind === "merging" && isLiveMarker(row, now));
};

/** Whether an incoming merge is importing into the account right now: a live `importing` marker. */
export const isAccountImporting = async (context: Pick<QueryCtx, "db">, userId: string, now: number): Promise<boolean> => {
    const { page } = await context.db.accountMoves.findMany({ consistency: "primary", where: { userId } });

    return page.some((row) => row.kind === "importing" && isLiveMarker(row, now));
};

/**
 * Marks the account as moving for one operation. Idempotent for that operation: a retry or a redelivery keeps its one marker, renewed, so a
 * move that runs over several jobs (a guest merge marks again at each run) stays live past {@link MERGE_MARKER_MAX_AGE_MS}. Another
 * operation's marker is left alone, so an overlapping move adds its own.
 */
export const beginAccountMove = async (context: Pick<MutationCtx, "db">, userId: string, kind: AccountMoveKind, now: number): Promise<void> => {
    const { page } = await context.db.accountMoves.findMany({ consistency: "primary", where: { userId } });

    // An erasure of the account is its own marker, never a cleanup's (the one that carries a `cleanupKey`): the cleanup releases or loses its
    // own, and that must not lift the fence of an account deletion that began meanwhile.
    const marker = page.find((row) => row.kind === kind && (kind !== "erasing" || row.cleanupKey === undefined || row.cleanupKey === null));

    if (marker === undefined) {
        await context.db.insert("accountMoves", { createdAt: now, kind, userId });

        return;
    }

    // A stale marker no longer fences the account: renewing it fences again. A live one is renewed so it does not lapse mid-move.
    if (marker.createdAt < now) {
        await context.db.patch("accountMoves", marker._id, { createdAt: now });
    }
};

/**
 * Adds the lease of one admitted pin write, and returns its writer id. Each write has its own row, which the move's wait reads until it
 * expires, and which a refused write's route cleanup reads to see whether another write is still in flight. Rows the account's earlier
 * writes left past their expiry are reclaimed here, a batch per admission, so one admission's writes stay within its budget.
 */
export const admitPinWrite = async (context: Pick<MutationCtx, "db">, userId: string, now: number): Promise<string> => {
    const writerId = crypto.randomUUID();
    const leases = await leasesOf(context, userId);
    let reclaimed = 0;

    for (const lease of leases) {
        if (lease.expiresAt > now || reclaimed >= ADMISSION_RECLAIM_BATCH) {
            continue;
        }

        await context.db.delete("pinWriteLeases", lease._id);
        reclaimed += 1;
    }

    await context.db.insert("pinWriteLeases", { expiresAt: now + PIN_WRITE_LEASE_MS, userId, writerId });

    return writerId;
};

/**
 * Admits a pin write: checks the marker once, then adds its lease. Returns the writer id, or null when the account is moving, in which
 * case the write is refused and adds no lease. An admitted write is not yet safe: it must call `refusesPinWrite` again as the last step
 * before its insert, after its route write (`chat/pins/functions.ts`).
 */
export const admitPinWriteAs = async (context: MutationCtx, userId: string, now: number): Promise<string | null> => {
    if (await refusesPinWrite(context, userId, now)) {
        return null;
    }

    return await admitPinWrite(context, userId, now);
};

/** Whether the account's refused write may take back a route: no other admitted pin write of the account can still be in flight. */
export const otherPinWritesInFlight = async (context: Pick<QueryCtx, "db">, userId: string, writerId: string | null, now: number): Promise<boolean> => {
    const leases = await leasesOf(context, userId);

    return leases.some((lease) => lease.expiresAt > now && lease.writerId !== writerId);
};

/** Removes one admitted write's own lease, so the refused write does not hold back its own cleanup. */
export const releasePinWrite = async (context: Pick<MutationCtx, "db">, userId: string, writerId: string): Promise<void> => {
    const leases = await leasesOf(context, userId);

    for (const lease of leases) {
        if (lease.writerId === writerId) {
            await context.db.delete("pinWriteLeases", lease._id);
        }
    }
};

/**
 * Whether a pin write of the account must be refused on this shard: a move is marking it, or this shard is fenced by an erasure. A
 * pin write calls it once before it renews its lease, and again as the last step before its insert (`chat/pins/functions.ts`).
 *
 * The last call names the write (`writerId`). It is refused too when that write's own lease is no longer live, or when the account row is
 * gone. A move can finish between a write's first check and its insert, and a finished move leaves no marker and no live lease for this
 * check to see. The account row is what outlives it: the guest's row goes only when its merge or erasure ends it (`auth/hooks.ts`), as a
 * grant written under a deleted account is refused (`agent/sharing.ts`). Both reads are on the primary.
 */
export const refusesPinWrite = async (context: Pick<QueryCtx, "db">, userId: string, now: number, writerId: string | null = null): Promise<boolean> => {
    if ((await isAccountMoving(context, userId, now)) || (await isShardFenced(context, userId))) {
        return true;
    }

    if (writerId === null) {
        return false;
    }

    const account = await context.db.user.findFirst({ consistency: "primary", where: { _id: context.db.asId("user", userId) } });

    if (account === null) {
        return true;
    }

    const leases = await leasesOf(context, userId);
    // The wall clock, whatever `now` the caller started with: a write that stalled past its lease must see that lease as expired.
    const current = Date.now();

    return leases.every((lease) => lease.writerId !== writerId || lease.expiresAt <= current);
};

/**
 * The latest moment a pin write of the account may still be in flight, or null when none can be. A move waits until that moment (an
 * erasure) or re-enqueues itself for it (a guest merge).
 */
export const pinWritesInFlightUntil = async (context: Pick<QueryCtx, "db">, userId: string, now: number): Promise<number | null> => {
    const leases = await leasesOf(context, userId);
    let latest = 0;

    for (const lease of leases) {
        latest = lease.expiresAt > now && lease.expiresAt > latest ? lease.expiresAt : latest;
    }

    return latest > 0 ? latest : null;
};

/**
 * Takes the erasing marker for one admin cleanup run, naming the run (`leaseId`). Refused (`false`) while a live merge is moving the
 * account, and while any erasing marker exists, live or left by a crashed run or by the account deletion: no run takes another's over.
 * A crashed run's marker is cleared by an admin (`admin/cleanup.ts#clearCleanupMarker`), or by the sweep once its user is gone.
 */
export const beginCleanupLease = async (
    context: Pick<MutationCtx, "db">,
    userId: string,
    runId: string,
    now: number,
): Promise<{ deletionBegun: boolean; started: boolean }> => {
    const { page } = await context.db.accountMoves.findMany({ consistency: "primary", where: { userId } });

    if (page.some((row) => (row.kind === "merging" || row.kind === "importing") && isLiveMarker(row, now))) {
        return { deletionBegun: false, started: false };
    }

    const erasing = page.filter((row) => row.kind === "erasing");

    if (erasing.length > 0) {
        // A marker an earlier pass kept because it had begun to delete the guest (`keepCleanupMarker`) is taken on by this pass, in one
        // conditional write that also tells what the row says: whether deletion has begun is read from that same write, not from a read
        // before it, so a marker that changed in between cannot give a wrong answer. Of two passes only one gets it.
        const kept = erasing.find((row) => row.leaseId === RESUMABLE_RUN && typeof row.cleanupKey === "string");

        if (erasing.length === 1 && kept !== undefined) {
            const taken = await context.db.patchIf("accountMoves", kept._id, { patch: { createdAt: now, leaseId: runId }, where: { leaseId: RESUMABLE_RUN } });

            return { deletionBegun: taken.applied && typeof taken.doc?.["deletionBegunAt"] === "number", started: taken.applied };
        }

        return { deletionBegun: false, started: false };
    }

    const started = (await insertCleanupMarker(context, userId, runId, now)) && (await confirmCleanupMarker(context, userId, runId, now));

    return { deletionBegun: false, started };
};

/** The run id of a cleanup marker an earlier pass kept on purpose, for the next pass to take on. */
export const RESUMABLE_RUN = "resumable";

/**
 * Records on this run's own marker that the pass has begun to delete the guest. From then on the marker is never released, only kept
 * (`keepCleanupMarker`, and `endAccountMove`'s release of an unfinished run). `false` when the run holds no marker.
 */
export const markCleanupDeletionBegun = async (context: Pick<MutationCtx, "db">, userId: string, runId: string, now: number): Promise<boolean> => {
    const { page } = await context.db.accountMoves.findMany({ consistency: "primary", where: { userId } });
    const own = page.find((row) => row.kind === "erasing" && row.leaseId === runId);

    if (own === undefined) {
        return false;
    }

    const marked = await context.db.patchIf("accountMoves", own._id, { patch: { createdAt: now, deletionBegunAt: now }, where: { leaseId: runId } });

    return marked.applied;
};

/**
 * Keeps this run's marker when the pass ends with the guest only partly deleted: it stays an erasure (a merge stops for it, so none copies a
 * partial guest) and the next pass takes it on (`beginCleanupLease`). Only a marker that names this run is changed.
 */
export const keepCleanupMarker = async (context: Pick<MutationCtx, "db">, userId: string, runId: string, now: number): Promise<boolean> => {
    const { page } = await context.db.accountMoves.findMany({ consistency: "primary", where: { userId } });
    const own = page.find((row) => row.kind === "erasing" && row.leaseId === runId);

    if (own === undefined) {
        return false;
    }

    const kept = await context.db.patchIf("accountMoves", own._id, { patch: { createdAt: now, leaseId: RESUMABLE_RUN }, where: { leaseId: runId } });

    return kept.applied;
};

/**
 * The marker insert of {@link beginCleanupLease}, exclusive: the marker carries `cleanupKey`, the account's id, under a unique index
 * (`by_cleanup_key`), so of two cleanups that both read no marker the database refuses the second insert, and that run does not
 * proceed. Lunora runs a mutation's `.global()` statements without a transaction, so a read followed by an insert is not exclusive on its own.
 */
export const insertCleanupMarker = async (context: Pick<MutationCtx, "db">, userId: string, runId: string, now: number): Promise<boolean> => {
    try {
        await context.db.insert("accountMoves", { cleanupKey: userId, createdAt: now, kind: "erasing", leaseId: runId, userId });
    } catch (error) {
        // Only the unique index's refusal means another cleanup holds the account; a database failure is not that, and surfaces.
        if (!isUniqueViolation(error)) {
            throw error;
        }

        return false;
    }

    return true;
};

/**
 * Checked after the insert: a merge or import that marked the guest between the read and the insert, or an account deletion's marker
 * (which carries no key), makes this cleanup remove its own marker and refuse. A merge that marks the guest after this check finds the
 * erasing marker and stops, as it always has.
 */
export const confirmCleanupMarker = async (context: Pick<MutationCtx, "db">, userId: string, runId: string, now: number): Promise<boolean> => {
    const { page } = await context.db.accountMoves.findMany({ consistency: "primary", where: { userId } });
    const own = page.find((row) => row.kind === "erasing" && row.leaseId === runId);

    if (own === undefined) {
        return false;
    }

    const blocked = page.some(
        (row) => ((row.kind === "merging" || row.kind === "importing") && isLiveMarker(row, now)) || (row.kind === "erasing" && row._id !== own._id),
    );

    if (blocked) {
        await context.db.delete("accountMoves", own._id);

        return false;
    }

    // Admitted: from here the marker is an erasure, which a merge stops for instead of waiting out (`erasureStateOf`).
    // Conditional on the candidate as read: a merge that reclaimed it meanwhile leaves nothing to confirm, and a heartbeat that renewed it
    // changes its `createdAt`; either way the run does not proceed (a renewed candidate is reclaimed later like any other).
    const admitted = await context.db.patchIf("accountMoves", own._id, { patch: { admittedAt: now }, where: { admittedAt: null, createdAt: own.createdAt } });

    return admitted.applied;
};

/**
 * Refreshes the time of a cleanup run's own erasing marker, so the orphan sweep (`lib/account-moves-sweep.ts`) measures its grace from the
 * run's last sign of life, not from the run's start. `false` when the run holds no marker.
 */
export const heartbeatCleanupMarker = async (context: Pick<MutationCtx, "db">, userId: string, runId: string, now: number): Promise<boolean> => {
    const { page } = await context.db.accountMoves.findMany({ consistency: "primary", where: { userId } });
    const own = page.find((row) => row.kind === "erasing" && row.leaseId === runId);

    if (own === undefined) {
        return false;
    }

    await context.db.patch("accountMoves", own._id, { createdAt: now });

    return true;
};

/**
 * Removes the operation's marker once its move is finished. The leases go with the last marker: while another move is still running
 * its fence holds. Both name the account, so they must not outlive the moves.
 */
export const endAccountMove = async (
    context: Pick<MutationCtx, "db">,
    userId: string,
    kind: AccountMoveKind,
    ownOnly = false,
    leaseId?: string,
    finished = false,
): Promise<void> => {
    const { page: moves } = await context.db.accountMoves.findMany({ consistency: "primary", where: { userId } });
    const endsAccount = kind === "erasing" && !ownOnly;

    for (const row of moves) {
        // An erasure that finished ends the account, so every marker of it goes, a stale merge's too. A merge, or an erasure that is
        // given up on (`ownOnly`, the account stays), ends only its own. A cleanup's erasing marker is its own only while it holds the
        // lease it took: a run that lost it to a later one releases nothing.
        if (!(endsAccount || (row.kind === kind && (leaseId === undefined || row.leaseId === leaseId)))) {
            continue;
        }

        // A cleanup run's marker that says deletion has begun is released only by a run that finished the guest: for one that did not
        // (it deferred, or its reply was lost and it thinks it failed) the marker is kept for the next pass instead.
        if (!endsAccount && !finished && leaseId !== undefined && row.kind === "erasing" && typeof row.deletionBegunAt === "number") {
            await context.db.patchIf("accountMoves", row._id, { patch: { leaseId: RESUMABLE_RUN }, where: { leaseId } });

            continue;
        }

        await context.db.delete("accountMoves", row._id);
    }

    // An importing marker is the destination's: its leases are the destination's own pin writes, still in flight, so they stay. A cleanup
    // run's release (it names its run) never waited for the leases, so the ones left may be live: admissions reclaim the expired ones.
    if (kind === "importing" || leaseId !== undefined) {
        return;
    }

    if (!endsAccount && moves.some((row) => row.kind !== kind)) {
        return;
    }

    // The move waited for every live lease, so what is left is expired: a batch goes now, and admissions reclaim the rest.
    const leases = await leasesOf(context, userId);

    for (const row of leases.slice(0, LEASE_RECLAIM_BATCH)) {
        await context.db.delete("pinWriteLeases", row._id);
    }
};

/**
 * Deletes one batch of the account's lease rows and reports whether more may remain. The erasure repeats it after its marker goes, so
 * every row of the account is gone before the workflow completes (`gdpr/workflows/deletion-workflow.ts`). One page per call keeps each
 * call's writes bounded; the rows it removes are expired, since the move waited for every live lease.
 */
export const reclaimPinWriteLeases = async (context: Pick<MutationCtx, "db">, userId: string): Promise<boolean> => {
    const { isDone, page } = await context.db.pinWriteLeases.findMany({ consistency: "primary", limit: LEASE_RECLAIM_BATCH, where: { userId } });

    for (const row of page) {
        await context.db.delete("pinWriteLeases", row._id);
    }

    return !isDone;
};

/** Reclaims one batch of the account's leases, from the erasure's reclaim drain. Idempotent. */
export const reclaimPinWriteLeasesFor = internalMutation
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ hasMore: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        return { hasMore: await reclaimPinWriteLeases(ctx, args.userId) };
    });

/** Removes the operation's marker, from a workflow or a job once its pins are moved or erased. Idempotent. */
export const endAccountMoveFor = internalMutation
    .input({
        // The run finished the guest (its record is gone): its marker goes even when it says deletion has begun.
        finished: v.optional(v.boolean()),
        kind: v.union(v.literal("erasing"), v.literal("importing"), v.literal("merging")),
        // An erasure given up on releases only its own marker: the account stays, so another move's marker must too.
        ownOnly: v.optional(v.boolean()),
        // An admin cleanup run releases only the erasing marker it holds the lease of (`beginCleanupLease`).
        runId: v.optional(v.string().max(MAX_LENGTH.id)),
        userId: v.string().max(MAX_LENGTH.id),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await endAccountMove(ctx, args.userId, args.kind, args.ownOnly === true, args.runId, args.finished === true);

        // An erasure also lifts the fence on the account's own shard. The owner shards' fences are lifted by the erasure's release step
        // (`gdpr/steps.ts#releasePinFences`), once both owner sweeps have run.
        // A cleanup run's release (it names its run) never fenced the shard, and must not lift the fence of an account deletion that began.
        if (args.kind === "erasing" && args.runId === undefined) {
            await unfencePinsOnShard(ctx, args.userId);
        }

        return null;
    });

/**
 * The latest moment the account's pin writes may still be in flight (null when none can be). A move calls it after it sets its marker.
 */
export const pinWritesInFlightFor = internalMutation
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ until: v.union(v.number(), v.null()) }))
    .mutation(async ({ args, ctx }) => {
        return { until: await pinWritesInFlightUntil(ctx, args.userId, ctx.now) };
    });

/** The marker, written from a workflow or a job before the account's pins are touched. */
export const beginAccountMoveFor = internalMutation
    .input({ kind: v.union(v.literal("erasing"), v.literal("importing"), v.literal("merging")), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await beginAccountMove(ctx, args.userId, args.kind, ctx.now);

        return null;
    });

/** Whether the account still holds a marker of `kind`, live or not: a finished guest merge checks that its own are gone. */
export const hasAccountMove = async (context: Pick<QueryCtx, "db">, userId: string, kind: AccountMoveKind): Promise<boolean> => {
    const { page } = await context.db.accountMoves.findMany({ consistency: "primary", where: { userId } });

    return page.some((row) => row.kind === kind);
};

/**
 * How long a cleanup's marker may be only a candidate, and how long a merge that meets one waits before it looks again.
 */
export const CLEANUP_ADMISSION_MS = 60 * 1000;

/**
 * How recently a cleanup run must have shown a sign of life (`heartbeatCleanupMarker` renews the marker's `createdAt`) for its marker to
 * count as a live cleanup, which an admin may not clear (`admin/cleanup.ts#clearCleanupMarker`). Past this the run is taken for dead.
 */
export const CLEANUP_LIVE_MS = 5 * 60 * 1000;

/**
 * Removes the account's cleanup candidates that were never confirmed and are older than {@link CLEANUP_ADMISSION_MS}: the run died between
 * its insert and its confirmation (a run goes on only after it, so none of its work was done). Taken in a write that applies only while the
 * candidate is still unconfirmed, so a confirmation that lands meanwhile wins and the marker stays an erasure. A merge reclaims before it
 * reads the state, so a dead candidate neither holds it for ever nor stops it.
 */
export const reclaimStaleCleanupCandidates = async (context: Pick<MutationCtx, "db">, userId: string, now: number): Promise<void> => {
    const { page } = await context.db.accountMoves.findMany({ consistency: "primary", where: { userId } });

    for (const row of page) {
        const stale =
            row.kind === "erasing" &&
            typeof row.cleanupKey === "string" &&
            (row.admittedAt === undefined || row.admittedAt === null) &&
            now - row.createdAt >= CLEANUP_ADMISSION_MS;

        if (!stale) {
            continue;
        }

        const taken = await context.db.patchIf("accountMoves", row._id, {
            patch: { leaseId: "reclaimed" },
            where: { admittedAt: null, createdAt: row.createdAt },
        });

        if (taken.applied) {
            await context.db.delete("accountMoves", row._id);
        }
    }
};

/**
 * What a merge sees of the account's erasing markers: `none`; `admitting`, when every one is a cleanup's candidate, not yet confirmed (`confirmCleanupMarker`) and younger than
 * {@link CLEANUP_ADMISSION_MS}: the merge's own marker makes the cleanup take it back, so the merge should wait, not stop; or `erasing`, which has
 * priority over the merge: an account deletion's marker, or a cleanup's that was confirmed (or never was, and is old).
 */
export const erasureStateOf = async (context: Pick<QueryCtx, "db">, userId: string, now: number): Promise<"admitting" | "erasing" | "none"> => {
    const { page } = await context.db.accountMoves.findMany({ consistency: "primary", where: { userId } });
    const erasing = page.filter((row) => row.kind === "erasing");

    if (erasing.length === 0) {
        return "none";
    }

    // Only a cleanup marker that has not been confirmed, and only for a short while (a run that died between its insert and its
    // confirmation leaves one that must not hold a merge for ever): a confirmed one is an erasure.
    const admitting = erasing.every(
        (row) => typeof row.cleanupKey === "string" && (row.admittedAt === undefined || row.admittedAt === null) && now - row.createdAt < CLEANUP_ADMISSION_MS,
    );

    return admitting ? "admitting" : "erasing";
};

/** Whether an erasure of the account is active. A guest merge checks it before it moves a pin: an erasure removes those pins. */
export const isErasing = async (context: Pick<QueryCtx, "db">, userId: string): Promise<boolean> => {
    const { page } = await context.db.accountMoves.findMany({ consistency: "primary", where: { userId } });

    return page.some((row) => row.kind === "erasing");
};

/**
 * When the earliest erasing marker of the account was written, or null when none stands. Read on the primary. A later marker (a cleanup
 * run's heartbeat renews its own) only stands for a later time, so the earliest is the one a wait counts from.
 */
export const earliestErasingMark = async (context: Pick<QueryCtx, "db">, userId: string): Promise<number | null> => {
    const { page } = await context.db.accountMoves.findMany({ consistency: "primary", where: { userId } });
    const marks = page.filter((row) => row.kind === "erasing").map((row) => row.createdAt);

    return marks.length === 0 ? null : Math.min(...marks);
};

/**
 * The latest moment an erasure must wait until before it sweeps the account's pins: the pin writes in flight, and a guest merge that is
 * still moving them (the erasure has priority once it is marked; a merge that finds it stops). Null when the erasure may sweep.
 */
export const eraseWaitUntil = async (context: Pick<QueryCtx, "db">, userId: string, now: number): Promise<number | null> => {
    const leaseUntil = await pinWritesInFlightUntil(context, userId, now);
    const { page } = await context.db.accountMoves.findMany({ consistency: "primary", where: { userId } });

    if (page.some((row) => (row.kind === "merging" || row.kind === "importing") && isLiveMarker(row, now))) {
        return Math.max(leaseUntil ?? 0, now + PIN_WRITE_LEASE_MS);
    }

    return leaseUntil;
};

/** Whether an erasure of the account is active, from a guest merge. */
export const isErasingFor = internalMutation
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ erasing: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        return { erasing: await isErasing(ctx, args.userId) };
    });

/** The latest moment an erasure waits until (null when it may sweep), from the erasure workflow. */
export const eraseWaitFor = internalMutation
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ until: v.union(v.number(), v.null()) }))
    .mutation(async ({ args, ctx }) => {
        return { until: await eraseWaitUntil(ctx, args.userId, ctx.now) };
    });

/**
 * Whether this shard fences the account's pin writes. Read inside the pin write's own transaction, on the shard the write runs on, so a
 * fence set by a sweep of this shard is seen by every write that commits after it.
 */
export const isShardFenced = async (context: Pick<QueryCtx, "db">, userId: string): Promise<boolean> => {
    const rows = await context.db
        .query("shardPinFences")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        .take(1);

    return rows.length > 0;
};

/** Fences the account's pin writes on this shard. Idempotent. */
export const fencePinsOnShard = async (context: Pick<MutationCtx, "db">, userId: string, now: number): Promise<void> => {
    const rows = await context.db
        .query("shardPinFences")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        .take(1);

    if (rows.length === 0) {
        await context.db.insert("shardPinFences", { createdAt: now, userId });
    }
};

/** Lifts the account's fence on this shard. Idempotent. */
export const unfencePinsOnShard = async (context: Pick<MutationCtx, "db">, userId: string): Promise<void> => {
    const rows = await context.db
        .query("shardPinFences")
        .withIndex("by_user", (q) => q.eq("userId", userId))
        .take(100);

    for (const row of rows) {
        await context.db.delete("shardPinFences", row._id);
    }
};

/** Fences the account's pin writes on the shard the call runs on, from a sweep (`gdpr/steps.ts`) or the erasure workflow. */
export const fencePinsOnShardFor = internalMutation
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await fencePinsOnShard(ctx, args.userId, ctx.now);

        return null;
    });

/** Lifts the account's fence on the shard the call runs on, once the erasure no longer needs that shard fenced. */
export const unfencePinsOnShardFor = internalMutation
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        await unfencePinsOnShard(ctx, args.userId);

        return null;
    });
