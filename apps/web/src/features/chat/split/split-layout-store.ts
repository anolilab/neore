"use client";

import { i18n } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { currentUnlockProof, resetShardRegistry } from "@neore/client-runtime";
import { toast } from "sonner";
import { create } from "zustand";
import type { StateStorage } from "zustand/middleware";
import { createJSONStorage, persist } from "zustand/middleware";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import type { ParkedModelState } from "@/features/chat/core/stores/model-store";
import { useUIStateStore } from "@/features/layout/stores/ui-state-store";

import { onSessionSwitchClear, peekParkedModelState, saveParkedModelState } from "./composer-drafts";
import type { SplitAction, SplitLayout } from "./split-layout";
import {
    activeThreadIds,
    findTab,
    initialSplitLayout,
    MAX_PANES,
    MAX_SCROLLING_PANES,
    openThreadIds,
    parseSplitLayout,
    splitLayoutReducer,
} from "./split-layout";
import type { TabInfo } from "./tab-info";

export type TabThread = { awaitingInput?: "approval" | "question"; inputNeededUntil?: number; lockedAt?: number; status?: string; title?: string };

type SplitLayoutState = {
    /** The open chats a tab must not lose silently (an unsent draft, a reply on its way, something waiting on the person), with the title their tab shows. */
    busyThreads: Readonly<Record<string, string>>;
    /** Forgets everything tied to the signed-in account: tab titles and statuses read for its chats, and what is busy. */
    clearAccountData: () => void;
    /** Forgets the title a pane reported. */
    clearTitle: (threadId: string) => void;
    dispatch: (action: SplitAction) => void;
    /** Whether `busyThreads` has been worked out yet. Until it has, every tab counts as busy: a restored layout must not lose one. */
    isBusyKnown: boolean;
    layout: SplitLayout;
    /** Takes the eviction toasts down and makes their Reopen do nothing: they belong to the account that is going. */
    retireAccountToasts: () => void;
    /** Replaces `busyThreads`, and says whether they have been worked out. */
    setBusyThreads: (busy: Readonly<Record<string, string>>, isKnown: boolean) => void;
    /** Files what each tab shows. An equal value keeps the stored object, so what reads it does not re-render for nothing. */
    setTabInfo: (info: Readonly<Record<string, TabInfo>>) => void;
    setTabThread: (threadId: string, thread: TabThread) => void;
    setTitle: (threadId: string, title: string) => void;
    /** What each open tab shows, kept by `TabInfoSync`. Not saved. */
    tabInfo: Readonly<Record<string, TabInfo>>;
    /** What a tab shows of a chat the sidebar does not list, read once for the tab. Not saved. */
    tabThreads: Record<string, TabThread>;

    /**
     * Each pane's header title, reported by the pane once its chat has loaded and cleared when it unmounts, so a rename is read from the
     * live sources. Not saved: a reload reads them again.
     */
    titles: Record<string, string>;
};

/** Chats a full tab strip had to close while they were busy: their parked state stays until the chat is opened or forgotten. */
export const evictedBusyThreads = new Set<string>();

/**
 * Set by a view that has mounted: moves the address to a chat. The toast that offers a closed tab back uses it, as a tab pick does. It
 * outlives the view (the router it navigates with does), so Reopen lands on the chat after the person has left the split view too.
 */
export const tabRoute: { navigate?: (threadId: string) => void } = {};

/** Counts the account clears: a toast from before one must not act on the account that follows. */
const account = { epoch: 0 };

/** The eviction toasts on screen, so an account clear can take them down. */
const evictionToasts = new Set<string>();

/**
 * Whether the saved layout has been read in this page. Until it has, the store holds an empty layout, and a write would replace the
 * saved panes with it when the read fails (zustand swallows a failed read: its `onRehydrateStorage` callback is the only signal).
 */
const savedLayout = { read: false };

const guardedLocalStorage: StateStorage = {
    // A value that does not parse is treated as no saved layout. Otherwise it would fail every read, and the write guard would then block
    // every save for good.
    getItem: (name) => {
        const raw = localStorage.getItem(name);

        if (raw === null) {
            return null;
        }

        try {
            JSON.parse(raw);

            return raw;
        } catch {
            return null;
        }
    },
    removeItem: (name) => localStorage.removeItem(name),
    setItem: (name, value) => {
        if (savedLayout.read) {
            localStorage.setItem(name, value);
        }
    },
};

/**
 * The chats open side by side, kept in this browser. Hydration is manual (`persist.rehydrate()`, see `hydrateSplitLayout`)
 * so the server render and the first client render agree.
 */
export const useSplitLayoutStore = create<SplitLayoutState>()(
    persist(
        (set, get) => {
            // What the store holds about the signed-in account's chats must not outlive the session.
            onSessionSwitchClear((phase) => {
                // A switch that is starting may still fail, and the same account then goes on: only what must not outlive it is retired.
                if (phase === "before") {
                    get().retireAccountToasts();

                    return;
                }

                get().clearAccountData();
                // Another account's shards are not this one's: the failed lookups and the provisional resolutions go too.
                resetShardRegistry();
            });

            return {
                busyThreads: {},
                isBusyKnown: false,
                clearAccountData: () => {
                    get().retireAccountToasts();
                    set({ busyThreads: {}, isBusyKnown: false, tabInfo: {}, tabThreads: {}, titles: {} });
                },
                clearTitle: (threadId) => {
                    if (get().titles[threadId] === undefined) {
                        return;
                    }

                    const kept = Object.entries(get().titles).filter(([id]) => id !== threadId);

                    set({ titles: Object.fromEntries(kept) });
                },
                retireAccountToasts: () => {
                    account.epoch += 1;

                    for (const toastId of evictionToasts) {
                        toast.dismiss(toastId);
                    }

                    evictionToasts.clear();
                },
                dispatch: (action) => {
                    const before = get().layout;
                    const isOpening = action.type === "open" || action.type === "show";
                    let sent = action;

                    if (isOpening) {
                        sent = { ...action, isBusy: (id) => !get().isBusyKnown || get().busyThreads[id] !== undefined };
                    } else if (action.type === "openBeside") {
                        const isScrolling = useUIStateStore.getState().preferences.scrollingPanes === true;

                        sent = { maxPanes: isScrolling ? MAX_SCROLLING_PANES : MAX_PANES, ...action };
                    }

                    const next = splitLayoutReducer(before, sent);

                    if (next === before) {
                        return;
                    }

                    if (isOpening) {
                        // A tab that left to make room while busy says so: nothing else tells the person it is gone. It is marked before the
                        // layout is published, since the subscribers prune parked state as the layout changes.
                        const after = new Set(openThreadIds(next));

                        const left = openThreadIds(before).filter((open) => !after.has(open));

                        for (const id of left) {
                            const { busyThreads, isBusyKnown, titles } = get();
                            const title = isBusyKnown ? busyThreads[id] : (get().tabInfo[id]?.title ?? titles[id] ?? i18n._(msg`Chat`));

                            if (title !== undefined) {
                                evictedBusyThreads.add(id);
                                // The chat may be one the sidebar does not list (shared, or past its first page): the toast brings it back itself.
                                const { epoch } = account;
                                const toastId = `tab-evicted-${id}`;

                                evictionToasts.add(toastId);
                                toast.info(i18n._(msg`Closed the tab "${title}" to make room.`), {
                                    action: {
                                        label: i18n._(msg`Reopen`),
                                        onClick: () => {
                                            // A toast from before an account switch or sign-out must not change the next account's layout.
                                            if (epoch !== account.epoch) {
                                                return;
                                            }

                                            get().dispatch({ threadId: id, type: "show" });
                                            tabRoute.navigate?.(id);
                                        },
                                    },
                                    id: toastId,
                                });
                            }
                        }
                    }

                    set({ layout: next });
                },
                layout: initialSplitLayout(),
                setBusyThreads: (busy, isKnown) => {
                    const current = get().busyThreads;
                    const keys = Object.keys(busy);

                    if (isKnown !== get().isBusyKnown || keys.length !== Object.keys(current).length || keys.some((id) => current[id] !== busy[id])) {
                        set({ busyThreads: busy, isBusyKnown: isKnown });
                    }
                },
                setTabInfo: (info) => {
                    const current = get().tabInfo;
                    const keys = Object.keys(info);
                    const isSame =
                        keys.length === Object.keys(current).length &&
                        keys.every((id) => {
                            const before = current[id];
                            const after = info[id];

                            return (
                                before?.isListed === after?.isListed &&
                                before?.status === after?.status &&
                                before?.suffix === after?.suffix &&
                                before?.title === after?.title
                            );
                        });

                    if (!isSame) {
                        set({ tabInfo: info });
                    }
                },
                setTabThread: (threadId, thread) => {
                    const before = get().tabThreads[threadId];

                    if (
                        before?.awaitingInput === thread.awaitingInput &&
                        before?.inputNeededUntil === thread.inputNeededUntil &&
                        before?.lockedAt === thread.lockedAt &&
                        before?.status === thread.status &&
                        before?.title === thread.title
                    ) {
                        return;
                    }

                    set({ tabThreads: { ...get().tabThreads, [threadId]: thread } });
                },
                setTitle: (threadId, title) => {
                    if (get().titles[threadId] !== title) {
                        set({ titles: { ...get().titles, [threadId]: title } });
                    }
                },
                tabInfo: {},
                tabThreads: {},
                titles: {},
            };
        },
        {
            // Version 1 stored `panes` as bare thread ids; `parseSplitLayout` reads both shapes. Without `migrate` zustand drops a stored
            // state whose version differs, and every saved layout would be lost.
            merge: (persisted, current) => {
                return { ...current, layout: parseSplitLayout((persisted as { layout?: unknown } | undefined)?.layout) };
            },
            migrate: (persisted) => {
                return { layout: parseSplitLayout((persisted as { layout?: unknown } | undefined)?.layout) };
            },
            name: "chat-split-layout",
            onRehydrateStorage: () => (_state, error) => {
                savedLayout.read = error === undefined;
            },
            storage: createJSONStorage(() => guardedLocalStorage),
            partialize: (state) => {
                return { layout: state.layout };
            },
            skipHydration: true,
            version: 2,
        },
    ),
);

// The read in flight, shared by every caller that arrives before it settles. Cleared on settle, so a failed read can be retried.
const hydration: { pending?: Promise<void> } = {};

/**
 * Reads the saved layout once. Callers that arrive while the read is pending await the same one, so a later read cannot replace a
 * pane that an earlier caller already opened.
 */
export const hydrateSplitLayout = (): Promise<void> => {
    if (useSplitLayoutStore.persist.hasHydrated()) {
        return Promise.resolve();
    }

    const read = async (): Promise<void> => {
        await useSplitLayoutStore.persist.rehydrate();

        // zustand resolves a read that failed too: only a store that has hydrated holds the saved layout.
        if (!useSplitLayoutStore.persist.hasHydrated()) {
            throw new Error("The saved split layout could not be read.");
        }
    };

    hydration.pending ??= read().finally(() => {
        hydration.pending = undefined;
    });

    return hydration.pending;
};

/**
 * The saved layout for the split view's own start. A layout that cannot be read starts empty instead of holding the view back: the
 * route's chat still shows. The chat-opening paths use `hydrateSplitLayout` directly, so they can fall back on a failed read.
 */
export const readSavedLayoutOrEmpty = async (): Promise<void> => {
    try {
        await hydrateSplitLayout();
    } catch {
        // The saved layout stays empty; a later read may still succeed.
    }
};

/**
 * Removes deleted chats from every pane's tabs, shown or hidden: a hidden tab is never mounted, so no pane would notice its chat is
 * gone. Waits for the saved layout first. An unreadable layout is left alone (nothing is saved until it has been read).
 */
export const forgetDeletedChats = async (deletedIds: Iterable<string>): Promise<void> => {
    const deleted = new Set(deletedIds);

    try {
        await hydrateSplitLayout();
    } catch {
        return;
    }

    useSplitLayoutStore.getState().dispatch({ isValid: (id) => !deleted.has(id), type: "prune" });
};

/** Whether the chat reads: a missing chat answers null or fails, and either way it is not a survivor. */
const readable = async (fetchThread: (threadId: string) => Promise<unknown>, threadId: string): Promise<boolean> => {
    try {
        return (await fetchThread(threadId)) != null;
    } catch {
        return false;
    }
};

/**
 * The chat the route moves to when the routed chat is deleted along with `deletedIds`: the first open pane whose chat still reads, so
 * the other panes stay. A chat that `fetchThread` cannot read (deleted elsewhere) is passed over. Undefined when the preference is off
 * or no pane survives; the caller then goes to `/chat`. Waits for the saved layout first, so a delete before it loads still finds it.
 */
export const survivingPaneAfterDelete = async (
    deletedIds: Iterable<string>,
    fetchThread: (threadId: string) => Promise<unknown>,
): Promise<string | undefined> => {
    if (useUIStateStore.getState().preferences.splitViewEnabled !== true) {
        return undefined;
    }

    try {
        await hydrateSplitLayout();
    } catch {
        // An unreadable layout has no pane to move to: the caller goes to the chat list instead.
        return undefined;
    }

    const deleted = new Set(deletedIds);
    const { layout } = useSplitLayoutStore.getState();
    // The shown chats come first, then the tabs behind them: a survivor in a pane is the nearer fallback.
    const candidates = [...new Set([...activeThreadIds(layout), ...openThreadIds(layout)])].filter((id) => !deleted.has(id));
    // Read in parallel: the first candidate, in pane order, that reads wins.
    const reads = await Promise.all(candidates.map((id) => readable(fetchThread, id)));

    return candidates[reads.indexOf(true)];
};

/** Whether the address names one of these chats: a delete that has moved the route on must not move it again. */
export const routeIsOn = (threadIds: ReadonlyArray<string>): boolean => globalThis.location.pathname.split("/").some((part) => threadIds.includes(part));

/**
 * What opening a chat did: `"focused"` when a pane already showed it (or, with every pane taken, a hidden tab was brought into view),
 * `"opened"` when it got a new pane, `"full"` when every pane is taken and it was not open, `"superseded"` when a later click overtook it.
 */
export type PaneOpenResult = "focused" | "full" | "opened" | "superseded";

/** Dispatches one open action once the saved layout is in. */
const openPane = async (threadId: string, type: "open" | "openBeside", after: string | undefined, isCurrent: () => boolean): Promise<PaneOpenResult> => {
    await hydrateSplitLayout();

    // A click a later one has overtaken changes nothing: the later click's pane is the one wanted.
    if (!isCurrent()) {
        return "superseded";
    }

    const { dispatch, layout: before } = useSplitLayoutStore.getState();
    const wasShown = activeThreadIds(before).includes(threadId);
    const wasHidden = !wasShown && findTab(before, threadId) !== undefined;

    dispatch(type === "open" ? { threadId, type } : { after, threadId, type });

    if (wasShown) {
        return "focused";
    }

    const { layout } = useSplitLayoutStore.getState();

    if (!activeThreadIds(layout).includes(threadId)) {
        return "full";
    }

    // A hidden tab brought into view in its own pane (no room for a new one) added no pane: that is "focused", not "opened".
    return wasHidden && layout.panes.length === before.panes.length ? "focused" : "opened";
};

/**
 * Opens a chat as a new pane beside the focused one. `"focused"` when a pane already shows it. A chat that is only a
 * background tab moves into a new pane (`"opened"`), or, with every pane taken, is brought into view in its own pane (`"focused"`).
 * `"full"` when every pane is taken and the chat is not open (nothing changes). A plain navigation (`show`) adds the chat as a tab of the focused pane.
 * Loads the saved layout first, so a click before the split view has mounted does not lose the panes saved earlier.
 */
export const openThreadInSplitView = (threadId: string): Promise<PaneOpenResult> => openPane(threadId, "openBeside", undefined, () => true);

/**
 * Opens a chat as a pane right after `afterThreadId`'s pane, or after the focused one when that chat has no pane: the side panel a
 * sub-agent link opens. Same results as `openThreadInSplitView`.
 */
export const openThreadBesideFocusedPane = (threadId: string, afterThreadId?: string, isCurrent: () => boolean = () => true): Promise<PaneOpenResult> =>
    openPane(threadId, "openBeside", afterThreadId, isCurrent);

/** What `showThreadInSplitView` changed: the layout before and after, and the open chats it closed to make room. */
export interface ShownThread {
    after: SplitLayout;
    before: SplitLayout;
    /** The open document and PDF preview as they were before the show: the pane switch can close or reassign them. */
    canvas: CanvasSnapshot;
    /** The chat the switch handed the open document to (set while the layout was published), when it did. */
    canvasHandedTo: string | undefined;
    /** The canvas as the switch left it, right after the layout was published: a document opened since differs from it. */
    canvasLeft: CanvasSnapshot;
    evicted: ReadonlyArray<string>;
    /** The chat whose panel holds the open document or PDF, when its panel was on screen before the show and the switch took it off screen. */
    hiddenCanvasOwner: string | undefined;
    /** Whether that chat was unlocked before the show: a lock that came back meanwhile closed its panel, not the switch. */
    ownerWasUnlocked: boolean;
    /** The parked model choices of the chats that were open before the show, since the layout change prunes those of a chat that left. */
    parkedModels: ReadonlyMap<string, ParkedModelState>;
}

const canvasSnapshot = () => {
    const { activeDocumentId, canvasDirty, canvasEditMode, canvasHistoryVersions, canvasThreadId, canvasViewMode, isCanvasOpen, previewFile } =
        useChatUIStore.getState();

    return { activeDocumentId, canvasDirty, canvasEditMode, canvasHistoryVersions, canvasThreadId, canvasViewMode, isCanvasOpen, previewFile };
};

type CanvasSnapshot = ReturnType<typeof canvasSnapshot>;

/**
 * Shows a chat in the main view while the split view is on: focuses its tab, or adds it as a tab of the focused pane, as a route change does.
 * A route that already names the chat does not change, so the main view needs this to move focus to it. Returns what it changed (undefined
 * when nothing did), for a caller whose navigation does not commit to undo with `undoShowThreadInSplitView`.
 */
export const showThreadInSplitView = async (threadId: string, isCurrent: () => boolean = () => true): Promise<ShownThread | undefined> => {
    await hydrateSplitLayout();

    if (!isCurrent()) {
        return undefined;
    }

    const { layout: before } = useSplitLayoutStore.getState();
    const canvas = canvasSnapshot();
    const parkedModels = new Map<string, ParkedModelState>();

    for (const id of openThreadIds(before)) {
        const parked = peekParkedModelState(id);

        if (parked !== undefined) {
            parkedModels.set(id, parked);
        }
    }

    try {
        useSplitLayoutStore.getState().dispatch({ threadId, type: "show" });
    } catch (error) {
        // The layout is published before it is saved: a save that fails (a full storage quota) still left the selection in place, and the
        // caller needs the record of it. A failure before the layout changed is the caller's to handle.
        if (useSplitLayoutStore.getState().layout === before) {
            throw error;
        }
    }

    const handedTo = useChatUIStore.getState().canvasThreadId === canvas.canvasThreadId ? undefined : (useChatUIStore.getState().canvasThreadId ?? undefined);

    const { layout: after } = useSplitLayoutStore.getState();

    if (after === before) {
        return undefined;
    }

    const stillOpen = new Set(openThreadIds(after));

    // The chat that owns the open panel. When the switch takes it off screen its panel unmounts, and that is what closes the preview; the person
    // cannot dismiss a panel that is not on screen, so a close with the chat hidden is the switch's. A chat that stays on screen closes its
    // panel only when the person (or a lock) does.
    const owner = canvas.previewFile?.threadId ?? canvas.canvasThreadId ?? undefined;
    const hiddenCanvasOwner = owner !== undefined && activeThreadIds(before).includes(owner) && !activeThreadIds(after).includes(owner) ? owner : undefined;

    return {
        after,
        before,
        canvas,
        canvasHandedTo: handedTo,
        canvasLeft: canvasSnapshot(),
        evicted: openThreadIds(before).filter((id) => !stillOpen.has(id)),
        hiddenCanvasOwner,
        ownerWasUnlocked: owner !== undefined && currentUnlockProof(owner) !== undefined,
        parkedModels,
    };
};

/**
 * Puts the panes back after a `showThreadInSplitView` whose navigation did not commit. Only while the layout is still the one that call left:
 * a tab the person selected, closed or resized since is theirs, and stays. The closed-to-make-room notices go too, so a tab that is open again
 * is not offered back and not marked as evicted. Returns whether it undid anything.
 */
export const undoShowThreadInSplitView = (shown: ShownThread): boolean => {
    if (useSplitLayoutStore.getState().layout !== shown.after) {
        return false;
    }

    // The open document is judged before the layout is restored: a document the person opened since is theirs, and is left where it is.
    const canvasNow = canvasSnapshot();
    const handoverIsStill =
        shown.canvasHandedTo !== undefined &&
        canvasNow.canvasThreadId === shown.canvasHandedTo &&
        canvasNow.activeDocumentId === shown.canvasLeft.activeDocumentId &&
        canvasNow.isCanvasOpen === shown.canvasLeft.isCanvasOpen &&
        canvasNow.previewFile === shown.canvasLeft.previewFile;

    try {
        useSplitLayoutStore.setState({ layout: shown.before });
    } catch {
        // Saving the restored layout failed (a full storage quota): it is restored in memory all the same, and the notices go below.
    }

    if (useSplitLayoutStore.getState().layout !== shown.before) {
        return false;
    }

    // The pane switch closes the sending chat's PDF preview (its panel unmounts) or hands its document to the focused pane. Put either back,
    // but only while the canvas is still as the switch left it: a panel the person closed later, or a document opened since, is theirs.
    const now = canvasSnapshot();
    const { hiddenCanvasOwner } = shown;
    const relocked = shown.ownerWasUnlocked && hiddenCanvasOwner !== undefined && currentUnlockProof(hiddenCanvasOwner) === undefined;
    const closedBySwitch = hiddenCanvasOwner !== undefined && !relocked && shown.canvas.isCanvasOpen && !now.isCanvasOpen && now.previewFile === null;

    if (closedBySwitch) {
        useChatUIStore.setState(shown.canvas);
    } else if (handoverIsStill) {
        useChatUIStore.setState({ canvasThreadId: shown.canvas.canvasThreadId });
    }

    // The layout change pruned the model choices of a chat that left; a chat that is back has them again.
    for (const id of shown.evicted) {
        const parked = shown.parkedModels.get(id);

        if (parked !== undefined && peekParkedModelState(id) === undefined) {
            saveParkedModelState(id, parked);
        }
    }

    for (const id of shown.evicted) {
        const toastId = `tab-evicted-${id}`;

        evictedBusyThreads.delete(id);
        evictionToasts.delete(toastId);
        toast.dismiss(toastId);
    }

    return true;
};
