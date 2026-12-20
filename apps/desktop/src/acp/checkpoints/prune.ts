/* eslint-disable no-await-in-loop -- each ref goes and each gc runs in turn: the size check after one decides whether the next is needed */
import { rm } from "node:fs/promises";

import type { RunGit } from "./git";
import { orUndefined } from "./quiet";
import type { Journal } from "./restore";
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

export interface Pruned {
    checkpoints: number;
    journals: number;
    /** The records that stay, oldest first. */
    kept: CheckpointRecord[];
}

const COLLECT = ["gc", "--prune=now", "--quiet"];

/** Removes the journals of finished restores older than the age limit, with the refs that kept their pre-restore trees. */
const dropOldJournals = async (store: CheckpointStore, plain: RunGit, now: number): Promise<number> => {
    let removed = 0;

    const ids = await store.journals();

    for (const id of ids) {
        const journal = await store.readJournal<Journal>(id);

        if (journal !== undefined && journal.state !== "applying" && now - journal.startedAt > KEEP_MS) {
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
 */
export const pruneStore = async (store: CheckpointStore, plain: RunGit, records: ReadonlyArray<CheckpointRecord>, now: number): Promise<Pruned> => {
    const ordered = records.toSorted((left, right) => left.capturedAt - right.capturedAt);
    const dropped = ordered.filter((record, at) => now - record.capturedAt > KEEP_MS || ordered.length - at > KEEP_CHECKPOINTS);
    const removedJournals = await dropOldJournals(store, plain, now);

    for (const record of dropped) {
        await unpinRecord(plain, record.id);
    }

    let kept = ordered.filter((record) => !dropped.includes(record));

    if (dropped.length > 0 || removedJournals > 0) {
        await orUndefined(async () => await plain(COLLECT));
    }

    // Over the size: the oldest go, one at a time, until it fits.
    while (kept.length > 1 && ((await orUndefined(async () => await storeBytes(plain))) ?? 0) > KEEP_BYTES) {
        const [oldest, ...rest] = kept;

        if (oldest === undefined) {
            break;
        }

        dropped.push(oldest);
        await unpinRecord(plain, oldest.id);
        kept = rest;
        await orUndefined(async () => await plain(COLLECT));
    }

    return { checkpoints: dropped.length, journals: removedJournals, kept };
};
