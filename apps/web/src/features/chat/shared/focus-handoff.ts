/** Marks a live row's `<li>` with its chat's id, so focus can be handed to a row that is still there. */
export const SHARED_ROW_ATTRIBUTE = "data-shared-thread-id";

/** Marks the section bar, which holds the Shared section: where focus goes when no shared row is left. */
export const SECTION_BAR_ATTRIBUTE = "data-section-bar";

/** Marks every New Thread button (the dock's, the rail's, a phone sheet's): the last place focus can go, a control that shows it has focus. */
export const NEW_THREAD_ATTRIBUTE = "data-new-thread";

/** Marks a refused row's `<li>`: it takes focus itself, where a live row's link does. */
export const SHARED_GONE_ATTRIBUTE = "data-shared-gone";

const rowTarget = (threadId: string, includeGone: boolean): HTMLElement | null => {
    for (const row of document.querySelectorAll<HTMLElement>(`[${CSS.escape(SHARED_ROW_ATTRIBUTE)}]`)) {
        if (row.getAttribute(SHARED_ROW_ATTRIBUTE) === threadId) {
            return row.querySelector("a") ?? (includeGone && row.hasAttribute(SHARED_GONE_ATTRIBUTE) ? row : null);
        }
    }

    return null;
};

/**
 * A shared row that held focus is leaving (a read dropped it, or it is a live row again): focus goes to the row itself if it lives on,
 * else to the nearest remaining shared row, else to the section bar's chosen section, else to the dock's New Thread button. Call it from the row's layout
 * cleanup, while the row is still in the page, so its neighbours can be read; the move itself waits for the commit to finish.
 */
export const handOffFocus = (row: HTMLElement, threadId: string): void => {
    if (!row.contains(document.activeElement)) {
        return;
    }

    const siblings = [...(row.parentElement?.children ?? [])];
    const at = siblings.indexOf(row);
    const nearest: string[] = [threadId];

    for (let distance = 1; distance < siblings.length; distance += 1) {
        for (const index of [at + distance, at - distance]) {
            const id = siblings[index]?.getAttribute(SHARED_ROW_ATTRIBUTE);

            if (id) {
                nearest.push(id);
            }
        }
    }

    queueMicrotask(() => {
        // Focus that went somewhere on its own meanwhile (the refused row took it itself) is left where it is.
        if (document.activeElement !== null && document.activeElement !== document.body) {
            return;
        }

        const target =
            nearest.map((id, index) => rowTarget(id, index === 0)).find((link) => link !== null) ??
            document.querySelector<HTMLElement>(`[${CSS.escape(SECTION_BAR_ATTRIBUTE)}] [aria-pressed="true"]`) ??
            document.querySelector<HTMLElement>(`[${CSS.escape(NEW_THREAD_ATTRIBUTE)}]`);

        target?.focus();
    });
};
