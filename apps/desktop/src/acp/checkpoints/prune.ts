/* eslint-disable no-await-in-loop -- journals and refs are few, and a failure at one must stop before the next */
import { rm } from "node:fs/promises";

import type { RunGit } from "./git";
import { orUndefined } from "./quiet";
import type { CheckpointStore, StoreIndex } from "./store";
import { pinned, unpin } from "./store";
import type { CheckpointRecord } from "./types";

/** What a root keeps. Provisional numbers, kept here so one place changes them: the newest 100 checkpoints, at most 30 days, at most 2 GiB. */
export const KEEP_CHECKPOINTS = 100;
export const KEEP_MS = 30 * 24 * 60 * 60 * 1000;
export const KEEP_BYTES = 2 * 1024 * 1024 * 1024;

const KIB = 1024;

/**
 * The disk the store's objects use, from git's own count. `size-garbage` is left out: `gc --prune=now` does not remove it, so a repack could never
 * bring a store under its size while it counted, and `fitting` measures objects alone.
 */
export const storeBytes = async (plain: RunGit): Promise<number> => {
    const out = await plain(["count-objects", "-v"]);
    const text = out.toString("utf8");
    let kib = 0;

    for (const line of text.split("\n")) {
        const [name, value] = line.split(": ", 2);

        if (["size", "size-pack"].includes(name ?? "")) {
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

export const LIMITS: PruneLimits = { bytes: KEEP_BYTES, checkpoints: KEEP_CHECKPOINTS, ms: KEEP_MS };

export interface Trimmed {
    /** Something the store kept alive was let go: a repack has something to free. */
    freed: boolean;
    /** The records that stay, oldest first. */
    kept: CheckpointRecord[];
}

/** What unfinished restores and undos hold on to: the checkpoints they restore to, and the restores whose safety copy an undo still reads. */
const heldBy = async (store: CheckpointStore, journals: ReadonlyArray<string>): Promise<{ checkpoints: Set<string>; restores: Set<string>; unreadable: boolean }> => {
    const held = { checkpoints: new Set<string>(), restores: new Set<string>(), unreadable: false };

    for (const id of journals) {
        const journal = await store.readJournalOrUnreadable(id);

        if (journal === "unreadable") {
            // It may be an unfinished restore, and what it restores to is not known: nothing is let go while it cannot be read.
            held.unreadable = true;
        } else if (journal?.state === "applying") {
            held.checkpoints.add(journal.checkpointId);

            if (journal.undoOf !== undefined) {
                held.restores.add(journal.undoOf);
            }
        }
    }

    return held;
};

/** Removes the journals of finished restores older than the age limit. One an undo still reads stays. Returns those that are left. */
const dropOldJournals = async (store: CheckpointStore, journals: ReadonlyArray<string>, now: number, limits: PruneLimits, held: ReadonlySet<string>): Promise<string[]> => {
    const left: string[] = [];

    for (const id of journals) {
        const journal = await store.readJournalOrUnreadable(id);

        if (journal !== undefined && journal !== "unreadable" && journal.state !== "applying" && !held.has(id) && now - journal.startedAt > limits.ms) {
            await rm(store.journalPath(id), { force: true });
        } else {
            left.push(id);
        }
    }

    return left;
};

/**
 * Drops the checkpoints beyond the age and the count, oldest first, with the refs that kept their trees alive, and the finished journals beyond the
 * age. A checkpoint an unfinished restore restores to, and the safety copy of a restore an unfinished undo reads, are kept whatever their age. So
 * goes any other ref that neither a record nor a journal names, which a stop in the middle of a capture or a restore leaves; but what a damaged index
 * left without a record may still be wanted back by hand, and stays for as long as a checkpoint is kept. Frees no disk space yet.
 * A ref that cannot be removed throws, and the caller then drops nothing from the index: the next time tries again.
 */
export const trim = async (store: CheckpointStore, plain: RunGit, index: Pick<StoreIndex, "checkpoints" | "orphans">, now: number, limits: PruneLimits = LIMITS): Promise<Trimmed> => {
    const ordered = index.checkpoints.toSorted((left, right) => left.capturedAt - right.capturedAt);
    const journals = await store.journalsStrictly();
    const held = await heldBy(store, journals);
    const kept = ordered.filter((record, at) => held.unreadable || held.checkpoints.has(record.id) || (now - record.capturedAt <= limits.ms && ordered.length - at <= limits.checkpoints));
    const left = await dropOldJournals(store, journals, now, limits, held.restores);
    const orphans = index.orphans !== undefined && now - index.orphans.since <= limits.ms ? index.orphans.names : [];
    // `new-` keeps the bytes a block undo writes, which no recorded state holds, for as long as its journal.
    const named = new Set([...kept.flatMap(({ id }) => [`${id}-before`, `${id}-after`]), ...left.flatMap((id) => [`pre-${id}`, `new-${id}`]), ...orphans]);
    const all = await pinned(plain);
    const loose = all.filter((name) => !named.has(name));

    for (const name of loose) {
        await unpin(plain, name);
    }

    return { freed: loose.length > 0, kept };
};

/** The disk the objects of these trees take, by git's own count; `undefined` when git cannot say (one before 2.31). */
const diskUsage = async (plain: RunGit, trees: ReadonlyArray<string>): Promise<number | undefined> => {
    const said = await orUndefined(async () => await plain(["rev-list", "--objects", "--disk-usage", "--stdin"], { input: `${trees.join("\n")}\n` }));
    const bytes = Number(said?.toString("utf8").trim() || NaN);

    return Number.isFinite(bytes) ? bytes : undefined;
};

const treesOf = (records: ReadonlyArray<CheckpointRecord>): string[] =>
    records.flatMap(({ after, before }) => [before, after].flatMap((state) => (state?.status === "recorded" ? [state.tree] : [])));

/**
 * What stays of a store that is over its size: as many of the newest checkpoints as fit, worked out before any goes, and at least one fewer than there
 * were. The newest one stays whatever its size, and what an unfinished restore holds. `undefined` when nothing may go.
 */
export const fitting = async (store: CheckpointStore, plain: RunGit, records: ReadonlyArray<CheckpointRecord>, bytes: number = LIMITS.bytes): Promise<CheckpointRecord[] | undefined> => {
    const ordered = records.toSorted((left, right) => left.capturedAt - right.capturedAt);
    const journals = await store.journalsStrictly();
    const held = await heldBy(store, journals);
    const free = ordered.filter((record) => !held.checkpoints.has(record.id));

    if (held.unreadable || free.length <= 1) {
        return undefined;
    }

    const safety = await Promise.all(journals.map(async (id) => await store.readJournalOrUnreadable(id)));
    const copies = safety.flatMap((journal) => (journal === undefined || journal === "unreadable" ? [] : [journal.preRestore]));
    const without = (count: number): CheckpointRecord[] => {
        const gone = new Set(free.slice(0, count));

        return ordered.filter((record) => !gone.has(record));
    };
    // The fewest that must go: fewer kept is never more on the disk, so the range halves.
    let least = 1;
    let most = free.length - 1;

    while (least < most) {
        const middle = Math.floor((least + most) / 2);
        const used = await diskUsage(plain, [...treesOf(without(middle)), ...copies]);

        // Without a count one goes at a time, and the size after it decides.
        if (used === undefined) {
            break;
        }

        if (used > bytes) {
            least = middle + 1;
        } else {
            most = middle;
        }
    }

    return without(least);
};
