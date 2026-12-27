/**
 * The card in the local window for worktrees the cleanup held back: what each row says and which buttons it offers, as plain data, so the words and
 * the choices are tested without a page. Nothing here is a path: a row names the branch and counts, which is all the core sends.
 */
import type { CleanupItem } from "../../acp/worktree-sweep";
import type { CleanupWindow } from "./api";

export type CardAction = "commit" | "keep" | "open" | "remove";

interface CardRow {
    actions: { action: CardAction; ariaLabel: string; text: string }[];
    branch: string;
    folderId: string;
    id: string;
    label: string;
}

/** What the list says when nothing is held back, so it is never an empty region. */
export const CLEANUP_EMPTY = "Nothing is being held back.";

const keptRow = (item: CleanupItem): CardRow => {
    const actions: CardRow["actions"] = [
        { action: "open", ariaLabel: `Show the worktree on ${item.branch} in the file manager`, text: "Open folder" },
        { action: "keep", ariaLabel: `Keep the worktree on ${item.branch} and never ask again`, text: "Keep" },
        {
            action: "commit",
            ariaLabel: `Commit the work in the worktree on ${item.branch} to that branch and remove it`,
            text: "Commit to the branch and remove",
        },
    ];

    return {
        actions: item.isHalfRemoved === true ? actions.slice(0, 1) : actions,
        branch: item.branch,
        folderId: item.folderId,
        id: item.id,
        label: `${item.branch}: ${item.message ?? "Kept."}`,
    };
};

const unlinkedRow = (item: CleanupItem): CardRow => {
    return {
        actions: [
            { action: "open", ariaLabel: `Show the worktree on ${item.branch} in the file manager`, text: "Open folder" },
            { action: "remove", ariaLabel: `Remove the worktree on ${item.branch}`, text: "Remove" },
            { action: "keep", ariaLabel: `Keep the worktree on ${item.branch} and never ask again`, text: "Keep" },
        ],
        branch: item.branch,
        folderId: item.folderId,
        id: item.id,
        label: `Not linked to a thread: ${item.branch}. Neore cannot tell which thread it belongs to, so it is not removed on its own.`,
    };
};

/** The rows of the card: the ones kept for unsaved work first, then the ones no thread is known for. */
export const cleanupRows = (view: Pick<CleanupWindow, "kept" | "unlinked">): CardRow[] => [
    ...view.kept.map((item) => keptRow(item)),
    ...view.unlinked.map((item) => unlinkedRow(item)),
];

/** What the card shows, as one string: equal for two reads that show the same rows with the same buttons. */
export const cleanupSignature = (rows: ReadonlyArray<CardRow>): string => JSON.stringify(rows);

/** Names one button of the card, to put the keyboard focus back on it after the rows were rebuilt. */
export const cleanupActionKey = (row: Pick<CardRow, "folderId" | "id">, action: CardAction): string => `${row.folderId}/${row.id}/${action}`;

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/u;

/**
 * The date the development build's "Run cleanup as of…" takes (`YYYY-MM-DD`, as a date input gives it) as noon UTC that day, or `undefined`
 * for anything that is not a real date: the main process checks the number again.
 */
export const parseCleanupDate = (text: string): number | undefined => {
    const found = DATE.exec(text);

    if (found === null) {
        return undefined;
    }

    const [year, month, day] = [Number(found[1]), Number(found[2]), Number(found[3])];
    const at = Date.UTC(year, month - 1, day, 12);
    const made = new Date(at);

    return made.getUTCFullYear() === year && made.getUTCMonth() === month - 1 && made.getUTCDate() === day ? at : undefined;
};
