/**
 * The rows of several computers added up. Pure.
 *
 * Two computers can hold the same logs (a new one set up from the old one, a synced folder). Rows of one day, agent and model with the same check code are the
 * same answers and count once, whatever their origin: a computer that only got the logs does not know which sessions Neore started. All others add up for each
 * origin: rows that share only a part of their answers have different codes, so that one day can be too high.
 */
import type { UsageRow } from "./validators";

export interface ComputerRow extends UsageRow {
    date: string;
}

/** The sum over the computers. `costMicrodollars` holds the known costs; with `costMissing` it is a floor. */
interface MergedRow extends Omit<UsageRow, "checkCode" | "costMicrodollars"> {
    costMicrodollars: number;
    costMissing: boolean;
    date: string;
}

const COUNTS = ["answers", "cacheRead", "cacheWrite1h", "cacheWrite5m", "input", "output", "reasoning"] as const;

const tokensOf = (row: ComputerRow): number => row.input + row.cacheRead + row.cacheWrite5m + row.cacheWrite1h + row.output;

const sameCounts = (a: ComputerRow, b: ComputerRow): boolean => COUNTS.every((count) => a[count] === b[count]);

/** Whether `a` is the higher of two rows for the same answers: by tokens, then by each count, then by a cost over none. Any order of the computers gives one winner. */
const isHigher = (a: ComputerRow, b: ComputerRow): boolean => {
    const ranked = (row: ComputerRow): number[] => [tokensOf(row), ...COUNTS.map((count) => row[count]), row.costMicrodollars ?? -1];
    const other = ranked(b);
    const difference = ranked(a)
        .map((value, index) => value - (other[index] ?? 0))
        .find((value) => value !== 0);

    return difference !== undefined && difference > 0;
};

/** Rows with one check code across the computers: the higher one, as Neore's when any of the computers knows its sessions as Neore's. */
const sameAnswers = (kept: ComputerRow, row: ComputerRow): ComputerRow => {
    return { ...(isHigher(row, kept) ? row : kept), origin: kept.origin === "neore" ? kept.origin : row.origin };
};

/**
 * One row for each day, agent, model and origin, newest day first. `conflicts` counts the rows whose code was equal to another computer's and whose counts were
 * not: the higher one is kept. A cost alone may differ, as two computers can have had different price lists.
 */
export const mergeComputers = (rows: ReadonlyArray<ComputerRow>): { conflicts: number; rows: MergedRow[] } => {
    const distinct = new Map<string, ComputerRow>();
    let conflicts = 0;

    for (const row of rows) {
        const key = [row.date, row.agent, row.model, row.checkCode].join(" ");
        const kept = distinct.get(key);

        if (kept !== undefined && !sameCounts(kept, row)) {
            conflicts += 1;
        }

        distinct.set(key, kept === undefined ? row : sameAnswers(kept, row));
    }

    const sums = new Map<string, MergedRow>();

    for (const row of distinct.values()) {
        const { agent, costMicrodollars, date, model, origin } = row;
        const key = [date, agent, model, origin].join(" ");
        // Field by field: a stored row has ids that are no part of the answer.
        const sum = sums.get(key) ?? {
            agent,
            answers: 0,
            cacheRead: 0,
            cacheWrite1h: 0,
            cacheWrite5m: 0,
            costMicrodollars: 0,
            costMissing: false,
            date,
            input: 0,
            model,
            origin,
            output: 0,
            reasoning: 0,
        };

        sums.set(key, sum);

        for (const count of COUNTS) {
            sum[count] += row[count];
        }

        sum.costMicrodollars += costMicrodollars ?? 0;
        sum.costMissing ||= costMicrodollars === undefined;
    }

    const nameOf = (row: MergedRow): string => [row.agent, row.model, row.origin].join(" ");

    return { conflicts, rows: [...sums.values()].toSorted((a, b) => b.date.localeCompare(a.date) || nameOf(a).localeCompare(nameOf(b))) };
};
