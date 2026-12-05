/** Marks a live row's `<li>` with its chat's id, so focus can be handed to a row that is still there. */
export const SHARED_ROW_ATTRIBUTE = "data-shared-thread-id";

/** Marks the Mine / Shared switch: where focus goes when no shared row is left. */
export const SHARED_SWITCH_ATTRIBUTE = "data-shared-view-switch";

/** Marks the dock's New Thread button, which the sidebar always renders: the last place focus can go, a control that shows it has focus. */
export const NEW_THREAD_ATTRIBUTE = "data-new-thread";

const liveRowLink = (threadId: string): HTMLElement | null => {
    for (const row of document.querySelectorAll(`[${CSS.escape(SHARED_ROW_ATTRIBUTE)}]`)) {
        if (row.getAttribute(SHARED_ROW_ATTRIBUTE) === threadId) {
            return row.querySelector("a");
        }
    }

    return null;
};

/**
 * A refused row that held focus is leaving (a read dropped it, or it is a live row again): focus goes to the row itself if it lives on,
 * else to the nearest remaining shared row, else to the Mine / Shared switch, else to the dock's New Thread button. Call it from the row's layout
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
        const target =
            nearest.map((id) => liveRowLink(id)).find((link) => link !== null) ??
            document.querySelector<HTMLElement>(`[${CSS.escape(SHARED_SWITCH_ATTRIBUTE)}] [aria-pressed="true"]`) ??
            document.querySelector<HTMLElement>(`[${CSS.escape(NEW_THREAD_ATTRIBUTE)}]`);

        target?.focus();
    });
};
