import type { RefObject } from "react";
import { useEffect } from "react";

const EDITABLE = 'input, textarea, select, [contenteditable="true"], [role="listbox"], [role="dialog"], [role="menu"]';

export const issueRows = (root: HTMLElement | null): HTMLElement[] => [...(root?.querySelectorAll<HTMLElement>("[data-issue-number]") ?? [])];

/** The row `step` away from the focused one (or from the open issue's), held at both ends. */
const rowAt = (rows: ReadonlyArray<HTMLElement>, step: number): HTMLElement | undefined => {
    const focused = rows.indexOf(document.activeElement as HTMLElement);
    const from = focused === -1 ? rows.findIndex((row) => row.hasAttribute("aria-current")) : focused;

    // From nowhere, either direction starts at the first row.
    return from === -1 ? rows[0] : rows[Math.min(Math.max(from + step, 0), rows.length - 1)];
};

/**
 * The page's keys, live only while focus is inside it: a letter pressed anywhere else, or typed in a field, is left alone.
 * `j` and `k` (and the arrows, in the list) move, Enter opens the row as the link it is, `/` goes to the search box and
 * Escape leaves the open issue.
 */
export const useIssueKeys = (rootRef: RefObject<HTMLElement | null>, onEscape: (() => void) | undefined): void => {
    useEffect(() => {
        const root = rootRef.current;

        const onKeyDown = (event: KeyboardEvent): void => {
            const target = event.target as HTMLElement;

            if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || target.closest(EDITABLE) !== null) {
                return;
            }

            const rows = issueRows(root);
            const inList = target.closest("[data-issue-list]") !== null;
            const moves: Record<string, HTMLElement | undefined> = {
                j: rowAt(rows, 1),
                k: rowAt(rows, -1),
                ...(inList && { ArrowDown: rowAt(rows, 1), ArrowUp: rowAt(rows, -1), End: rows.at(-1), Home: rows[0] }),
            };
            const next = moves[event.key];

            if (next !== undefined) {
                event.preventDefault();

                // Already on the last row and still moving on: that asks for the next page.
                if (next === document.activeElement && (event.key === "j" || event.key === "ArrowDown")) {
                    root?.querySelector<HTMLElement>("[data-issue-more]")?.click();
                }

                next.focus();
            } else if (event.key === "/") {
                event.preventDefault();
                root?.querySelector<HTMLElement>("[data-issue-search]")?.focus();
            } else if (event.key === "Escape" && onEscape !== undefined) {
                event.preventDefault();
                onEscape();
            }
        };

        root?.addEventListener("keydown", onKeyDown);

        return () => root?.removeEventListener("keydown", onKeyDown);
    }, [onEscape, rootRef]);
};
