/* eslint-disable no-await-in-loop -- each ref goes and each gc runs in turn: the size check after one decides whether the next is needed */
import { rm } from "node:fs/promises";

import type { RunGit } from "./git";
import { orUndefined } from "./quiet";
import type { CheckpointStore } from "./store";
import { unpin } from "./store";
import type { CheckpointRecord } from "./types";

/** What a root keeps. Provisional numbers, kept here so one place changes them: the newest 100 checkpoints, at most 30 days, at most 2 GiB. */
export const KEEP_CHECKPOINTS = 100;
export const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
export const KEEP_BYTES = 2 * 1024 * 1024 * 1024;

const KIB = 1024;

/** The disk the store's objects use, from git's own count. */
export const storeBytes = async (plain: RunGit): Promise<number> => {
    const out = await plain(["count-objects", "-v"]);
    const text = out.toString("utf8");
    let kib = 0;

    for (const line of text.split("\n")) {
        const [name, value] = line.split(": ", 2);

        if (["size", "size-garbage", "size-pack"].includes(name ?? "")) {
            kib += Number(value) || 0;
        }
    }

    return kib * KIB;
};

export interface PruneLimits {
    bytes: number;
    checkpoints: number;
    ms: number;
}

const LIMITS: PruneLimits = { bytes: KEEP_BYTES, checkpoints: KEEP_CHECKPOINTS, ms: KEEP_MS };

export interface Pruned {
    checkpoints: number;
    journals: number;
    /** The records that stay, oldest first. */
    kept: CheckpointRecord[];
    /** What stays is still over the size limit, and nothing older is left to drop. */
    overBudget: boolean;
}

const COLLECT = ["gc", "--prune=now", "--quiet"];

/** What unfinished restores and undos hold on to: the checkpoints they restore to, and the restores whose safety copy an undo still reads. */
const heldBy = async (store: CheckpointStore): Promise<{ checkpoints: Set<string>; restores: Set<string> }> => {
    const held = { checkpoints: new Set<string>(), restores: new Set<string>() };
    const ids = await store.journals();

    for (const id of ids) {
        const journal = await store.readJournal(id);

        if (journal?.state === "applying") {
            held.checkpoints.add(journal.checkpointId);

            if (journal.undoOf !== undefined) {
                held.restores.add(journal.undoOf);
            }
        }
    }

    return held;
};

/** Removes the journals of finished restores older than the age limit, with the refs that kept their pre-restore trees. One an undo still reads stays. */
const dropOldJournals = async (store: CheckpointStore, plain: RunGit, now: number, limits: PruneLimits, held: ReadonlySet<string>): Promise<number> => {
    let removed = 0;
    const ids = await store.journals();

    for (const id of ids) {
        const journal = await store.readJournal(id);

        if (journal !== undefined && journal.state !== "applying" && !held.has(id) && now - journal.startedAt > limits.ms) {
            await rm(store.journalPath(id), { force: true });
            await unpin(plain, `pre-${id}`);
            removed += 1;
        }
    }

    return removed;
};

const unpinRecord = async (plain: RunGit, id: string): Promise<void> => {
    await unpin(plain, `${id}-before`);
    await unpin(plain, `${id}-after`);
};

/**
 * Drops the oldest checkpoints beyond the limits, oldest first, and the refs that kept their trees alive; then `gc` lets the objects go.
 * A checkpoint is dropped for age, for count, or while the store is over its size. Journals older than the age limit (and finished) go with them.
 * A checkpoint an unfinished restore restores to, and the safety copy of a restore an unfinished undo reads, are kept whatever their age.
 * A ref that cannot be removed throws, and nothing is dropped from the index: the next prune tries again.
 */
export const pruneStore = async (store: CheckpointStore, plain: RunGit, records: ReadonlyArray<CheckpointRecord>, now: number, limits: PruneLimits = LIMITS): Promise<Pruned> => {
    const ordered = records.toSorted((left, right) => left.capturedAt - right.capturedAt);
    const held = await heldBy(store);
    const dropped = ordered.filter((record, at) => !held.checkpoints.has(record.id) && (now - record.capturedAt > limits.ms || ordered.length - at > limits.checkpoints));
    const removedJournals = await dropOldJournals(store, plain, now, limits, held.restores);

    for (const record of dropped) {
        await unpinRecord(plain, record.id);
    }

    let kept = ordered.filter((record) => !dropped.includes(record));

    if (dropped.length > 0 || removedJournals > 0) {
        await orUndefined(async () => await plain(COLLECT));
    }

    // Over the size: the oldest go, one at a time, until it fits.
    for (;;) {
        const over = ((await orUndefined(async () => await storeBytes(plain))) ?? 0) > limits.bytes;
        const [oldest, ...rest] = kept.filter((record) => !held.checkpoints.has(record.id));

        if (!over) {
            return { checkpoints: dropped.length, journals: removedJournals, kept, overBudget: false };
        }

        // One left that may not go: what is kept is over its limit, and that is said rather than taken for done.
        if (oldest === undefined || rest.length === 0) {
            return { checkpoints: dropped.length, journals: removedJournals, kept, overBudget: true };
        }

        dropped.push(oldest);
        await unpinRecord(plain, oldest.id);
        kept = kept.filter((record) => record !== oldest);
        await orUndefined(async () => await plain(COLLECT));
    }
};
