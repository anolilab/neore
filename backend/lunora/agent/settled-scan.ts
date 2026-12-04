import { groupPathRows } from "./branch-tree";
import { isTool } from "./shared";
import type { Message } from "./validators";

/** The rows the scan for a path's last settled message reads at a time, newest first. */
export const SETTLED_SCAN_PAGE = 200;

/** The most pages one scan reads (5000 rows): its total work is bounded, not only each page. */
export const SETTLED_SCAN_MAX_PAGES = 25;

/**
 * What the scan keeps of one row of the path: no body, only the fields it decides on, so a page of rows near the 2 MB maximum
 * crosses a query boundary as a few bytes each. `calls` and `results` are the tool-call ids of a row that succeeded.
 */
export type SettledRow = {
    _id: string;
    calls: string[];
    isTool: boolean;
    order: number;
    results: string[];
    role?: string;
    status?: string;
    tool: boolean;
};

/** What the scan carries from one page to the next. */
export type SettledScan = {
    /** Tool calls a settled result answers: a result is stored after its call, so by the time a call is read its result was. */
    answered: Set<string>;
    /** The oldest displayed message of the last page, which may continue on the next one (newest row first). */
    held: SettledRow[];
    settledId: string | null;
};

export const newSettledScan = (): SettledScan => {
    return { answered: new Set(), held: [], settledId: null };
};

type Part = { toolCallId?: string; type?: string };

/** A row of the path as the scan reads it, or `undefined` for a row with no message body (not a reply, read by nothing below). */
export const settledRowOf = (row: { _id: string; message?: unknown; order: number; status?: string; tool?: boolean }): SettledRow | undefined => {
    if (row.message === undefined) {
        return undefined;
    }

    const message = row.message as Message;
    const { content } = message as { content?: unknown };
    // Only a row that succeeded has parts the scan reads. A row with no message body has no tool parts: it reads as empty.
    const parts = row.status === "success" && Array.isArray(content) ? (content as Part[]) : [];
    const idsOf = (type: string): string[] => parts.filter((part) => part.type === type).map((part) => part.toolCallId ?? "");

    return {
        _id: row._id,
        calls: idsOf("tool-call"),
        isTool: isTool(message),
        order: row.order,
        results: idsOf("tool-result"),
        role: (message as { role?: string }).role,
        status: row.status,
        tool: row.tool === true,
    };
};

/**
 * Takes the next page of the path (older rows than every earlier page, newest first) into the scan: `more` says the path goes on past it.
 * A call is answered by a settled result anywhere on the path, so the whole path is read, and a message holding a call that never
 * reached a result cuts the fork below it.
 */
export const scanSettledPage = (scan: SettledScan, rows: ReadonlyArray<SettledRow>, more: boolean): void => {
    const chunk = [...scan.held, ...rows].toReversed();
    const groups = groupPathRows(chunk);

    scan.held = more ? (groups.shift()?.toReversed() ?? []) : [];

    for (const group of groups.toReversed()) {
        const succeeded = group.filter((entry) => entry.status === "success");

        for (const entry of succeeded) {
            for (const id of entry.results) {
                scan.answered.add(id);
            }
        }

        // A message holding a call that never reached a settled result (an interrupted run): a fork ends before it, whatever
        // finished message follows, so what was found newer than it is dropped and the scan goes on below it.
        if (succeeded.some((entry) => entry.calls.some((id) => !scan.answered.has(id)))) {
            scan.settledId = null;
            continue;
        }

        const last = group.at(-1);

        if (scan.settledId === null && last !== undefined && last.status === "success" && !last.tool && !last.isTool) {
            scan.settledId = last._id;
        }
    }
};
