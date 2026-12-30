/**
 * The rows of several computers added up. Pure.
 *
 * Two computers can hold the same logs (a new one set up from the old one, a synced folder). Rows of one day, agent, model and origin with the same check code
 * are the same answers and count once. All others add up: rows that share only a part of their answers have different codes, so that one day can be too high.
 */
import type { UsageRow } from "./validators";

export interface ComputerRow extends UsageRow {
    date: string;
}

/** The sum over the computers. `costMicrodollars` holds the known costs; with `costMissing` it is a floor. */
export interface MergedRow extends Omit<UsageRow, "checkCode" | "costMicrodollars"> {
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

/**
 * One row for each day, agent, model and origin, newest day first. `conflicts` counts the rows whose code was equal to another computer's and whose counts were
 * not: the higher one is kept. A cost alone may differ, as two computers can have had different price lists.
 */
export const mergeComputers = (rows: ReadonlyArray<ComputerRow>): { conflicts: number; rows: MergedRow[] } => {
    const groups = new Map<string, Map<string, ComputerRow>>();
    let conflicts = 0;

    for (const row of rows) {
        const key = [row.date, row.agent, row.model, row.origin].join(" ");
        const group = groups.get(key) ?? new Map<string, ComputerRow>();
        const kept = group.get(row.checkCode);

        groups.set(key, group);

        if (kept !== undefined && !sameCounts(kept, row)) {
            conflicts += 1;
        }

        if (kept === undefined || isHigher(row, kept)) {
            group.set(row.checkCode, row);
        }
    }

    const merged = [...groups.values()].map((group) => {
        const [first, ...others] = [...group.values()] as [ComputerRow, ...ComputerRow[]];
        const { agent, date, model, origin } = first;
        const sum: MergedRow = {
            agent,
            answers: first.answers,
            cacheRead: first.cacheRead,
            cacheWrite1h: first.cacheWrite1h,
            cacheWrite5m: first.cacheWrite5m,
            costMicrodollars: first.costMicrodollars ?? 0,
            costMissing: first.costMicrodollars === undefined,
            date,
            input: first.input,
            model,
            origin,
            output: first.output,
            reasoning: first.reasoning,
        };

        for (const row of others) {
            for (const count of COUNTS) {
                sum[count] += row[count];
            }

            sum.costMicrodollars += row.costMicrodollars ?? 0;
            sum.costMissing ||= row.costMicrodollars === undefined;
        }

        return sum;
    });

    const nameOf = (row: MergedRow): string => [row.agent, row.model, row.origin].join(" ");

    return { conflicts, rows: merged.toSorted((a, b) => b.date.localeCompare(a.date) || nameOf(a).localeCompare(nameOf(b))) };
};
