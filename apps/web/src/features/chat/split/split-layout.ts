/**
 * Pure layout model of the split view: up to three panes side by side, exactly one of them focused. A pane holds tabs (chats) and
 * shows its active one; the other tabs are not mounted.
 */

export const MAX_PANES = 3;
/** Open tabs per pane. A pane at the cap drops its oldest inactive tab to make room. */
export const MAX_TABS = 12;
/** The narrowest a pane gets; the group scrolls sideways instead of squeezing a chat below it. */
export const MIN_PANE_PX = 360;

export type SplitPane = {
    /** Index into `tabs` of the chat the pane shows. */
    active: number;
    /** Thread ids in the order they were opened, oldest first. A chat is a tab in at most one pane. */
    tabs: string[];
};

export type SplitLayout = {
    /** Index into `panes` of the pane that owns the live composer. */
    focus: number;
    /** Panes, left to right. */
    panes: SplitPane[];
    /** Width of each pane in percent, by the thread id of the pane's active tab. Absent until the first resize. */
    sizes: Record<string, number>;
};

export type SplitAction =
    | { threadId: string; type: "open" }
    | { after?: string; threadId: string; type: "openBeside" }
    | { threadId: string; type: "show" }
    | { index: number; type: "focus" }
    | { index: number; type: "close" }
    | { pane: number; tab: number; type: "activateTab" }
    | { pane: number; tab: number; type: "closeTab" }
    | { sizes: Record<string, number>; type: "resize" }
    | { isValid: (threadId: string) => boolean; type: "prune" };

const THREAD_ID = /^[\w-]{1,128}$/;

const isPaneId = (value: unknown): value is string => typeof value === "string" && THREAD_ID.test(value);

export const initialSplitLayout = (): SplitLayout => {
    return { focus: 0, panes: [], sizes: {} };
};

/** The chat a pane shows. */
export const activeThreadIdOf = (pane: SplitPane): string => pane.tabs[pane.active] as string;

/** The chat of each pane, left to right: the chats that are mounted. */
export const activeThreadIds = (layout: SplitLayout): string[] => layout.panes.map((pane) => activeThreadIdOf(pane));

/** The chat the focused pane shows. */
export const focusedThreadIdOf = (layout: SplitLayout): string | undefined => {
    const pane = layout.panes[layout.focus];

    return pane === undefined ? undefined : activeThreadIdOf(pane);
};

/** Every open chat, active or not. */
export const openThreadIds = (layout: SplitLayout): string[] => layout.panes.flatMap((pane) => pane.tabs);

/** Where the chat is open, or undefined. */
export const findTab = (layout: SplitLayout, threadId: string): { pane: number; tab: number } | undefined => {
    for (const [pane, { tabs }] of layout.panes.entries()) {
        const tab = tabs.indexOf(threadId);

        if (tab !== -1) {
            return { pane, tab };
        }
    }

    return undefined;
};

const hasPane = (layout: SplitLayout, index: number): boolean => Number.isSafeInteger(index) && index >= 0 && index < layout.panes.length;

const withoutSize = (sizes: Record<string, number>, threadId: string): Record<string, number> =>
    Object.fromEntries(Object.entries(sizes).filter(([id]) => id !== threadId));

/** A pane's width follows its active tab: when the active chat changes, the width moves to the new id. */
const moveSize = (sizes: Record<string, number>, from: string, to: string): Record<string, number> => {
    const size = sizes[from];

    if (from === to || size === undefined) {
        return sizes;
    }

    return { ...withoutSize(sizes, from), [to]: size };
};

const replacePane = (layout: SplitLayout, index: number, pane: SplitPane): SplitPane[] => layout.panes.map((current, i) => (i === index ? pane : current));

/**
 * The widths once `threadId` joins: the open panes keep their proportions and give up room for it. Without a saved width for every
 * open pane there is nothing to keep, so none is set and the panes share the space equally.
 */
const sizesWithRoom = (layout: SplitLayout, threadId: string): Record<string, number> => {
    const ids = activeThreadIds(layout);
    const count = ids.length;

    if (count === 0 || ids.some((id) => layout.sizes[id] === undefined)) {
        return {};
    }

    const total = ids.reduce((sum, id) => sum + (layout.sizes[id] ?? 0), 0);
    const share = (100 * count) / (count + 1);
    const sizes: Record<string, number> = { [threadId]: 100 / (count + 1) };

    for (const id of ids) {
        sizes[id] = ((layout.sizes[id] ?? 0) / total) * share;
    }

    return sizes;
};

/** Makes the tab the pane's active one and focuses the pane. */
const activateTab = (layout: SplitLayout, paneIndex: number, tabIndex: number): SplitLayout => {
    const pane = layout.panes[paneIndex];

    if (pane === undefined || !Number.isSafeInteger(tabIndex) || tabIndex < 0 || tabIndex >= pane.tabs.length) {
        return layout;
    }

    if (pane.active === tabIndex) {
        return layout.focus === paneIndex ? layout : { ...layout, focus: paneIndex };
    }

    return {
        focus: paneIndex,
        panes: replacePane(layout, paneIndex, { ...pane, active: tabIndex }),
        sizes: moveSize(layout.sizes, activeThreadIdOf(pane), pane.tabs[tabIndex] as string),
    };
};

/**
 * Adds the chat as a new tab of the focused pane and shows it; a chat open in any pane is focused there instead (its tab becomes the
 * pane's active one). A pane at `MAX_TABS` drops its oldest inactive tab first, so this never refuses.
 */
const openTab = (layout: SplitLayout, threadId: string): SplitLayout => {
    const existing = findTab(layout, threadId);

    if (existing !== undefined) {
        return activateTab(layout, existing.pane, existing.tab);
    }

    const pane = layout.panes[layout.focus];

    if (pane === undefined) {
        return { focus: 0, panes: [{ active: 0, tabs: [threadId] }], sizes: {} };
    }

    let { tabs } = pane;

    if (tabs.length >= MAX_TABS) {
        const evicted = tabs.findIndex((_, i) => i !== pane.active);

        tabs = tabs.filter((_, i) => i !== evicted);
    }

    const kept = activeThreadIdOf(pane);

    tabs = [...tabs, threadId];

    return {
        ...layout,
        panes: replacePane(layout, layout.focus, { active: tabs.length - 1, tabs }),
        sizes: moveSize(layout.sizes, kept, threadId),
    };
};

/**
 * Plain navigation to a chat. A chat open in any pane is focused there; otherwise it takes the place of the focused pane's active tab
 * (the pane keeps one chat), or starts the layout.
 *
 * B2 (the visible tab strip) flips this to `openTab`, so navigation adds a tab. Until the strip shows and closes tabs, adding them here
 * would leave hidden ones behind.
 */
const showChat = (layout: SplitLayout, threadId: string): SplitLayout => {
    const existing = findTab(layout, threadId);

    if (existing !== undefined) {
        return activateTab(layout, existing.pane, existing.tab);
    }

    const pane = layout.panes[layout.focus];

    if (pane === undefined) {
        return openTab(layout, threadId);
    }

    const tabs = pane.tabs.map((id, i) => (i === pane.active ? threadId : id));

    return { ...layout, panes: replacePane(layout, layout.focus, { ...pane, tabs }), sizes: moveSize(layout.sizes, activeThreadIdOf(pane), threadId) };
};

/**
 * Adds the chat as a new pane (one tab) right after `after`'s pane (or the focused one, when `after` is not open) and focuses it. A chat
 * that is a pane's active tab is only focused; one that is a background tab moves out of its pane into the new one. Past
 * `MAX_PANES` a new chat is refused, and a background tab is shown in its own pane instead.
 */
const openBeside = (layout: SplitLayout, threadId: string, after?: string): SplitLayout => {
    const existing = findTab(layout, threadId);

    if (existing !== undefined && layout.panes[existing.pane]?.active === existing.tab) {
        return activateTab(layout, existing.pane, existing.tab);
    }

    if (layout.panes.length >= MAX_PANES) {
        // No room for another pane: a background tab is at least brought into view in its own pane.
        return existing === undefined ? layout : activateTab(layout, existing.pane, existing.tab);
    }

    let base = layout;

    if (existing !== undefined) {
        const holder = layout.panes[existing.pane] as SplitPane;

        // The holder keeps its active chat (a background tab is never its active one), so no pane disappears and indices hold.
        base = {
            ...layout,
            panes: replacePane(layout, existing.pane, {
                active: existing.tab < holder.active ? holder.active - 1 : holder.active,
                tabs: holder.tabs.filter((_, i) => i !== existing.tab),
            }),
        };
    }

    const origin = after === undefined ? -1 : (findTab(layout, after)?.pane ?? -1);
    let at = base.panes.length === 0 ? 0 : base.focus + 1;

    if (origin !== -1) {
        at = origin + 1;
    }

    return {
        focus: at,
        panes: [...base.panes.slice(0, at), { active: 0, tabs: [threadId] }, ...base.panes.slice(at)],
        sizes: sizesWithRoom(base, threadId),
    };
};

/** Closes the pane with all its tabs, never a chat. The last pane stays: a split view without a chat has nothing to show. */
const close = (layout: SplitLayout, index: number): SplitLayout => {
    if (!hasPane(layout, index) || layout.panes.length <= 1) {
        return layout;
    }

    const closed = activeThreadIdOf(layout.panes[index] as SplitPane);
    const panes = layout.panes.filter((_, i) => i !== index);
    let { focus } = layout;

    if (index < layout.focus) {
        focus -= 1;
    } else if (index === layout.focus) {
        focus = Math.min(index, panes.length - 1);
    }

    return { focus, panes, sizes: withoutSize(layout.sizes, closed) };
};

/** Closes a tab, never the chat. Closing a pane's last tab closes the pane (the last pane stays). */
const closeTab = (layout: SplitLayout, paneIndex: number, tabIndex: number): SplitLayout => {
    const pane = layout.panes[paneIndex];

    if (pane === undefined || !Number.isSafeInteger(tabIndex) || tabIndex < 0 || tabIndex >= pane.tabs.length) {
        return layout;
    }

    if (pane.tabs.length === 1) {
        return close(layout, paneIndex);
    }

    const tabs = pane.tabs.filter((_, i) => i !== tabIndex);
    let { active } = pane;

    if (tabIndex < active) {
        active -= 1;
    } else if (tabIndex === active) {
        active = Math.min(tabIndex, tabs.length - 1);
    }

    return {
        ...layout,
        panes: replacePane(layout, paneIndex, { active, tabs }),
        sizes: tabIndex === pane.active ? moveSize(layout.sizes, activeThreadIdOf(pane), tabs[active] as string) : layout.sizes,
    };
};

const resize = (layout: SplitLayout, sizes: Record<string, number>): SplitLayout => {
    const next: Record<string, number> = {};

    for (const id of activeThreadIds(layout)) {
        const size = sizes[id];

        if (typeof size === "number" && Number.isFinite(size) && size > 0) {
            next[id] = Math.min(100, size);
        }
    }

    const unchanged = Object.keys(next).length === Object.keys(layout.sizes).length && Object.entries(next).every(([id, size]) => layout.sizes[id] === size);

    return unchanged ? layout : { ...layout, sizes: next };
};

/** Drops the tabs that are not valid (deleted chats), and with them panes left with none. Focus stays on the same pane when it survives. */
const prune = (layout: SplitLayout, isValid: (threadId: string) => boolean): SplitLayout => {
    const kept: { from: number; oldActive: string; pane: SplitPane }[] = [];
    let changed = false;

    for (const [from, pane] of layout.panes.entries()) {
        const oldActive = activeThreadIdOf(pane);
        const tabs = pane.tabs.filter((id) => isValid(id));

        if (tabs.length !== pane.tabs.length) {
            changed = true;
        }

        if (tabs.length > 0) {
            const at = tabs.indexOf(oldActive);

            kept.push({ from, oldActive, pane: { active: at === -1 ? Math.min(pane.active, tabs.length - 1) : at, tabs } });
        }
    }

    if (!changed) {
        return layout;
    }

    const sizes: Record<string, number> = {};

    for (const { oldActive, pane } of kept) {
        const size = layout.sizes[oldActive];

        if (size !== undefined) {
            sizes[activeThreadIdOf(pane)] = size;
        }
    }

    const focused = kept.findIndex(({ from }) => from === layout.focus);

    return { focus: focused === -1 ? 0 : focused, panes: kept.map(({ pane }) => pane), sizes };
};

export const splitLayoutReducer = (layout: SplitLayout, action: SplitAction): SplitLayout => {
    switch (action.type) {
        case "activateTab": {
            return activateTab(layout, action.pane, action.tab);
        }
        case "close": {
            return close(layout, action.index);
        }
        case "closeTab": {
            return closeTab(layout, action.pane, action.tab);
        }
        case "focus": {
            return hasPane(layout, action.index) && layout.focus !== action.index ? { ...layout, focus: action.index } : layout;
        }
        case "open": {
            return openTab(layout, action.threadId);
        }
        case "openBeside": {
            return openBeside(layout, action.threadId, action.after);
        }
        case "prune": {
            return prune(layout, action.isValid);
        }
        case "resize": {
            return resize(layout, action.sizes);
        }
        case "show": {
            return showChat(layout, action.threadId);
        }
        default: {
            return layout;
        }
    }
};

/**
 * One stored pane. The old shape was a bare thread id (one chat per pane); the current one is `{ tabs, active }`. Ids already taken by
 * an earlier pane or tab are dropped, tabs are capped at `MAX_TABS`, and an active tab that is lost falls back to the first.
 */
const parsePane = (value: unknown, seen: Set<string>): SplitPane | undefined => {
    const raw = typeof value === "object" && value !== null ? (value as { active?: unknown; tabs?: unknown }) : undefined;
    let stored: unknown[] = [];

    if (isPaneId(value)) {
        stored = [value];
    } else if (Array.isArray(raw?.tabs)) {
        stored = raw.tabs;
    }

    const activeId = typeof raw?.active === "number" && Number.isSafeInteger(raw.active) ? stored[raw.active] : undefined;
    const tabs: string[] = [];

    for (const id of stored) {
        if (tabs.length >= MAX_TABS) {
            break;
        }

        if (isPaneId(id) && !seen.has(id)) {
            seen.add(id);
            tabs.push(id);
        }
    }

    if (tabs.length === 0) {
        return undefined;
    }

    return { active: Math.max(0, tabs.indexOf(activeId as string)), tabs };
};

/** Validates a stored layout, migrating the old one-chat-per-pane shape; anything malformed falls back to the empty layout. Never throws. */
export const parseSplitLayout = (value: unknown): SplitLayout => {
    if (typeof value !== "object" || value === null) {
        return initialSplitLayout();
    }

    const raw = value as { focus?: unknown; panes?: unknown; sizes?: unknown };

    if (!Array.isArray(raw.panes)) {
        return initialSplitLayout();
    }

    const seen = new Set<string>();
    const panes: SplitPane[] = [];
    let focus = 0;

    for (const [index, stored] of raw.panes.entries()) {
        if (panes.length >= MAX_PANES) {
            break;
        }

        const pane = parsePane(stored, seen);

        if (pane !== undefined) {
            panes.push(pane);

            if (index === raw.focus) {
                focus = panes.length - 1;
            }
        }
    }

    if (panes.length === 0) {
        return initialSplitLayout();
    }

    const sizes: Record<string, number> = {};

    if (typeof raw.sizes === "object" && raw.sizes !== null) {
        for (const pane of panes) {
            const id = activeThreadIdOf(pane);
            const size = (raw.sizes as Record<string, unknown>)[id];

            if (typeof size === "number" && Number.isFinite(size) && size > 0 && size <= 100) {
                sizes[id] = size;
            }
        }
    }

    return { focus, panes, sizes };
};
