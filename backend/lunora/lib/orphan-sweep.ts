/**
 * What every orphan sweep shares (`docs/agents/orphan-sweeps.md`): a row is an orphan only when its parent is absent from the primary, it is
 * more than a day old, and the parent is read again right before anything is deleted; a parent that could not be read is never absent.
 * A sweep counts first and deletes only while its switch is on, and its counts name the table, the rows examined and orphans found, the
 * ages of the oldest and newest orphan, and how many rows were skipped for a read that failed: never an id or any content.
 */
import { v } from "lunorash/server";

/** A row younger than this is never touched, whatever its parent looks like: it can be written moments before its parent is visible. */
export const ORPHAN_MIN_AGE_MS = 24 * 3_600_000;

/**
 * An orphan this young was made by code that runs now, so a fix does not work (or the sweep's idea of a parent is wrong): the count is
 * logged as a warning.
 */
export const ORPHAN_TRICKLE_MS = 7 * 24 * 3_600_000;

/** What a pass found in one table; `oldest` and `newest` are the creation times of the oldest and the newest orphan. */
export interface OrphanCounts {
    examined: number;
    newest?: number;
    oldest?: number;
    orphans: number;
    skipped: number;
}

export const vOrphanCounts = v.object({
    examined: v.number(),
    newest: v.optional(v.number()),
    oldest: v.optional(v.number()),
    orphans: v.number(),
    skipped: v.number(),
});

export const emptyCounts = (): OrphanCounts => {
    return { examined: 0, orphans: 0, skipped: 0 };
};

/** Whether a row created at `createdAt` may be taken for an orphan at all. */
export const oldEnough = (createdAt: number, now: number): boolean => now - createdAt >= ORPHAN_MIN_AGE_MS;

/** `counts` with one orphan created at `createdAt` added. */
export const withOrphan = (counts: OrphanCounts, createdAt: number): OrphanCounts => {
    return {
        ...counts,
        newest: counts.newest === undefined ? createdAt : Math.max(counts.newest, createdAt),
        oldest: counts.oldest === undefined ? createdAt : Math.min(counts.oldest, createdAt),
        orphans: counts.orphans + 1,
    };
};

/** `counts` of two pages of one table, added. */
export const addCounts = (first: OrphanCounts, second: OrphanCounts): OrphanCounts => {
    const newest = [first.newest, second.newest].filter((time) => time !== undefined);
    const oldest = [first.oldest, second.oldest].filter((time) => time !== undefined);

    return {
        examined: first.examined + second.examined,
        ...(newest.length > 0 && { newest: Math.max(...newest) }),
        ...(oldest.length > 0 && { oldest: Math.min(...oldest) }),
        orphans: first.orphans + second.orphans,
        skipped: first.skipped + second.skipped,
    };
};

interface Log {
    info: (message: string, data: Record<string, unknown>) => void;
    warn: (message: string, data: Record<string, unknown>) => void;
}

/** The counts of a finished pass over `table`, as the one line the owner reads; a warning when the newest orphan is a recent one. */
export const logCounts = (log: Log, table: string, counts: OrphanCounts, now: number): void => {
    const data = {
        examined: counts.examined,
        newestOrphanAgeMs: counts.newest === undefined ? null : now - counts.newest,
        oldestOrphanAgeMs: counts.oldest === undefined ? null : now - counts.oldest,
        orphans: counts.orphans,
        skipped: counts.skipped,
        table,
    };

    if (counts.newest !== undefined && now - counts.newest < ORPHAN_TRICKLE_MS) {
        log.warn(
            "An orphan sweep found an orphan younger than a week: the code that should have deleted it with its parent does not, or the sweep's idea of a parent is wrong",
            data,
        );
    } else {
        log.info("An orphan sweep counted a table", data);
    }
};

/**
 * The ids of `ids` that `findPresent` does not find, or `undefined` when it threw: a parent that could not be read is never an absent one,
 * so the caller keeps every row of the page and says so in `skipped`.
 */
export const absentFrom = async (
    ids: ReadonlyArray<string>,
    findPresent: (ids: ReadonlyArray<string>) => Promise<ReadonlySet<string>>,
    onError: (error: unknown) => void,
): Promise<ReadonlySet<string> | undefined> => {
    if (ids.length === 0) {
        return new Set();
    }

    try {
        const present = await findPresent(ids);

        return new Set(ids.filter((id) => !present.has(id)));
    } catch (error) {
        onError(error);

        return undefined;
    }
};

export type ParentState = "absent" | "present" | "unreadable";

/**
 * Asks about one parent again, right before a delete: absent, present, or unreadable. An unreadable answer is neither of the others: the
 * caller keeps the row and counts it as skipped, so a pass that could not look never reads as a pass that found nothing.
 */
export const parentState = async (
    id: string,
    findPresent: (ids: ReadonlyArray<string>) => Promise<ReadonlySet<string>>,
    onError: (error: unknown) => void,
): Promise<ParentState> => {
    const absent = await absentFrom([id], findPresent, onError);

    if (absent === undefined) {
        return "unreadable";
    }

    return absent.has(id) ? "absent" : "present";
};
