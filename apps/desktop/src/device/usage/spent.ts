/** What the core's reader says of a process (`device-core/src/usage.rs`), and the processor time a session used between two readings. */

/** A process by its pid and its start, which together name it for good: a pid is used again. */
export interface ProcessIdentity {
    pid: number;
    /** Only to be compared, and given back to the reader. */
    started: number;
}

/** The figures are missing where the system does not tell them: the process ended just now, or runs as another user. */
export interface ProcessUsage extends ProcessIdentity {
    /** Seconds of processor time it has used itself. It only grows, so a share needs two readings. */
    cpu?: number;
    /** Bytes since its start, where it was asked for and the system tells. */
    diskRead?: number;
    diskWritten?: number;
    /** Its process group; 0 on Windows, which has none. */
    group: number;
    /** It has ended, and its parent has not asked how yet: what it used is still to be counted, and nothing of it runs. */
    hasEnded: boolean;
    memoryKb?: number;
    /** The name of its program: no path and no argument. */
    name: string;
    ppid: number;
    /** The seconds of the children it has waited for, theirs included. Windows keeps no such count. */
    reaped?: number;
    /** There is one of it per person, whoever started it first (`gpg-agent`, `ssh`): nobody's leftover. */
    servesEveryone: boolean;
    /** The root of the Linux scope it runs in. That row has the figures of the whole scope, so this one is not added to it. */
    within?: number;
}

export const identity = ({ pid, started }: ProcessIdentity): string => `${String(pid)}:${String(started)}`;

/** Half a clock tick, so that adding up seconds does not read as a loss. */
const NO_LESS_THAN = -0.005;
/** Room above every core busy all along, for a clock read a moment off the table. */
const ROUNDING_MARGIN = 1.1;

export interface Spent {
    /** False when it may have been more or less: see {@link spentSince}. */
    isCertain: boolean;
    seconds: number;
}

/** Whoever waited for an ended child now holds its whole life, the part before the last reading included: how much that is, by who holds it. */
const carriedBy = (gone: ProcessUsage[], table: ReadonlyMap<string, ProcessUsage>, living: ReadonlySet<string>): ReadonlyMap<string, number> => {
    const byPid = new Map<number, ProcessUsage>();

    for (const row of table.values()) {
        byPid.set(row.pid, row);
    }

    const carried = new Map<string, number>();

    for (const ended of gone) {
        let parent = byPid.get(ended.ppid);

        // Bounded: a table read while pids are reused could loop.
        for (let steps = 0; parent !== undefined && !living.has(identity(parent)) && steps < table.size; steps += 1) {
            parent = byPid.get(parent.ppid);
        }

        if (parent !== undefined) {
            carried.set(identity(parent), (carried.get(identity(parent)) ?? 0) + (ended.cpu ?? 0) + (ended.reaped ?? 0));
        }
    }

    return carried;
};

/**
 * The processor seconds a session used since the last reading, judged process by process: one that ended takes its
 * history with it, so a sum of the session's totals would fall. The answer is not certain when a process holds less of
 * its ended children than was deducted from it (the child was waited for by somebody else, an orphan), an unknown part of
 * what it holds was used before (a child ended whose figures the system did not tell, or its own were not told last time), or it is more than `most`, the
 * seconds the computer had to give (a child read before its parent took it over is counted in both). A process without
 * figures counts as nothing.
 */
export const spentSince = (
    rows: ProcessUsage[],
    before: ProcessUsage[],
    table: ReadonlyMap<string, ProcessUsage>,
    living: ReadonlySet<string>,
    most: number,
): Spent => {
    const gone = before.filter((row) => !living.has(identity(row)));
    const carried = carriedBy(gone, table, living);
    let isCertain = gone.every((row) => row.cpu !== undefined);
    let seconds = 0;

    for (const row of rows) {
        // A process that was not there counts from its start.
        const earlier = table.get(identity(row));

        // One that was there without figures did an unknown part of them before.
        if (earlier !== undefined && earlier.cpu === undefined && row.cpu !== undefined) {
            isCertain = false;
            continue;
        }

        const own = (row.cpu ?? 0) - (earlier?.cpu ?? 0);
        // Where no process holds what its children used, nothing was deducted either.
        const reaped = row.reaped === undefined ? 0 : row.reaped - (earlier?.reaped ?? 0) - (carried.get(identity(row)) ?? 0);

        if (reaped < NO_LESS_THAN) {
            isCertain = false;
        }

        seconds += Math.max(0, own) + Math.max(0, reaped);
    }

    const bound = most * ROUNDING_MARGIN;

    // Together more than there was: a child that ended between its own row and its parent's is in both.
    return { isCertain: isCertain && seconds <= bound, seconds: Math.min(seconds, bound) };
};
