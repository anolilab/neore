"use client";

/**
 * Thread List UI Store
 *
 * Manages UI state shared between ThreadListHeader and ThreadList content.
 */

import type { Dispatch, SetStateAction } from "react";
import type { StateCreator } from "zustand";
import { create } from "zustand";
import { createJSONStorage, devtools, persist, subscribeWithSelector } from "zustand/middleware";

import { getAddProjectBridge } from "@/lib/native/bridge";

import type { RunnerFilter } from "../lib/runner-filter";
import type { SectionCounts, SectionKey } from "../lib/section-filter";
import { DEFAULT_SECTION_FILTER, EMPTY_SECTION_COUNTS, sanitizeSectionFilter } from "../lib/section-filter";

interface EditingProject {
    _id: string;
    color?: string;
    context?: string;
    defaultEnabledFeatures?: string[];
    defaultModel?: string;
    defaultReasoningEffort?: number;
    description?: string;
    icon?: string;
    organizationId?: string;
    title: string;
}

interface ThreadListUIState {
    editingProject: EditingProject | null;
    /** Enter was pressed in the search field: the focus goes to the first result once the answer to what is typed is there. */
    isEnteringResults: boolean;
    /** The results show. A search can stay in the field with its results put away, after a chat was opened from them. */
    isSearchOpen: boolean;
    // Selection mode
    isSelectionMode: boolean;
    lastSelectedIndex: number;
    /** The thread whose options menu is open: its row's button, or the context-menu key. */
    optionsMenuThreadId: string | null;
    /** The thread the rename dialog is open for, opened by F2 or the options menu. */
    renameThreadId: string | null;
    searchQuery: string;
    /** Thread counts per section, published by the list for the section bar (not saved). */
    sectionCounts: SectionCounts;
    /** The sections the list shows; saved. "active" alone is the normal list. */
    sectionFilter: ReadonlyArray<SectionKey>;
    /** The sections just picked, whose collapsed groups the list opens once it has them (not saved: a restored filter is not a pick). */
    sectionsToOpen: ReadonlyArray<SectionKey>;
    selectedCategory: string | undefined;

    /** Where the listed chats run: `cloud`, a paired computer's id, or everywhere. */
    selectedRunner: RunnerFilter | undefined;
    /** User tag filter; a thread matches when it carries any of these. */
    selectedTagIds: ReadonlyArray<string>;
    selectedThreadIds: Set<string>;
    /** What narrows the Shared list. Apart from the search, whose results lie over the chat. */
    sharedQuery: string;
    // Add project dialog (machine picker): only opened when the desktop bridge is present
    showAddProjectDialog: boolean;

    // Keyboard help
    showKeyboardHelp: boolean;

    // Tag manager dialog
    showManageTagsDialog: boolean;

    // Project form dialog
    showProjectFormDialog: boolean;
    /** The thread the "Snooze until…" dialog is open for. The list renders the dialog, so it outlives the row. */
    snoozeThreadId: string | null;
}

interface ThreadListUIActions {
    closeAddProjectDialog: () => void;
    closeProjectFormDialog: () => void;
    /** The search's results are put away; what was typed stays in the field. */
    closeResults: () => void;
    // Selection mode actions - supports both direct values and functional updates
    enterSelectionMode: () => void;
    exitSelectionMode: () => void;
    /** The header action: the machine picker with the desktop bridge, the project form without. */
    openAddProjectDialog: () => void;
    /** The "Clone or create new…" exit of the Add project dialog: closes it and opens the project form. */
    openCreateProjectDialog: () => void;

    /** The results come back, if the field still holds a search. */
    reopenResults: () => void;
    // Reset
    reset: () => void;
    setEditingProject: (project: EditingProject | null) => void;
    /** The focus is wanted in the results (`isEnteringResults`), or no longer. */
    setEnteringResults: (isEntering: boolean) => void;
    setLastSelectedIndex: Dispatch<SetStateAction<number>>;
    setOptionsMenuThreadId: (threadId: string | null) => void;
    setRenameThreadId: (threadId: string | null) => void;
    setSearchQuery: (query: string) => void;
    setSectionCounts: (counts: SectionCounts) => void;
    /** Shows the picked sections and opens those among them that were not shown (`toOpen`, when the caller knows better). */
    setSectionFilter: (filter: ReadonlyArray<SectionKey>, toOpen?: ReadonlyArray<SectionKey>) => void;
    setSelectedCategory: (category: string | undefined) => void;
    setSelectedRunner: (runner: RunnerFilter | undefined) => void;
    setSelectedTagIds: (tagIds: ReadonlyArray<string>) => void;

    setSelectedThreadIds: Dispatch<SetStateAction<Set<string>>>;
    setSharedQuery: (query: string) => void;
    // Keyboard help actions - supports both direct values and functional updates
    setShowKeyboardHelp: Dispatch<SetStateAction<boolean>>;

    setShowManageTagsDialog: (show: boolean) => void;
    // Project form dialog actions
    setShowProjectFormDialog: (show: boolean) => void;
    setSnoozeThreadId: (threadId: string | null) => void;
    toggleShowKeyboardHelp: () => void;
}

type ThreadListUIStore = ThreadListUIActions & ThreadListUIState;

const initialState: ThreadListUIState = {
    editingProject: null,
    isSelectionMode: false,
    lastSelectedIndex: -1,
    isEnteringResults: false,
    isSearchOpen: false,
    searchQuery: "",
    sharedQuery: "",
    sectionCounts: EMPTY_SECTION_COUNTS,
    sectionFilter: DEFAULT_SECTION_FILTER,
    sectionsToOpen: [],
    selectedCategory: undefined,
    selectedRunner: undefined,
    selectedTagIds: [],
    optionsMenuThreadId: null,
    renameThreadId: null,
    snoozeThreadId: null,
    selectedThreadIds: new Set(),
    showKeyboardHelp: false,
    showManageTagsDialog: false,
    showAddProjectDialog: false,
    showProjectFormDialog: false,
};

// Helper to resolve SetStateAction
const resolveSetStateAction = <T>(action: SetStateAction<T>, currentValue: T): T =>
    typeof action === "function" ? (action as (previous: T) => T)(currentValue) : action;

/** Set once the saved section choice has been read back (`onRehydrateStorage`). */
const sectionFilterHydration = { done: false };

/** The saved section filter lives in this browser; a browser that refuses storage just starts from the default each time. */
const sectionFilterStorage = {
    getItem: (name: string): string | null => {
        try {
            return localStorage.getItem(name);
        } catch {
            return null;
        }
    },
    removeItem: (name: string): void => {
        try {
            localStorage.removeItem(name);
        } catch {
            // Nothing saved, nothing to remove.
        }
    },
    setItem: (name: string, value: string): void => {
        // Every set() writes, and the list publishes its counts before the section bar has read the saved choice back: a write
        // before that would replace the saved choice with the default.
        if (!sectionFilterHydration.done) {
            return;
        }

        try {
            localStorage.setItem(name, value);
        } catch {
            // The choice holds for this visit only.
        }
    },
};

/** Split out of the `create()(devtools(persist(subscribeWithSelector(…))))` chain so no call sits four levels deep. */
const initialiseState: StateCreator<ThreadListUIStore> = (set) => {
    return {
        ...initialState,

        closeAddProjectDialog: () => set({ showAddProjectDialog: false }),
        closeProjectFormDialog: () => set({ showProjectFormDialog: false }),
        // Selection mode actions
        enterSelectionMode: () =>
            set({
                isSelectionMode: true,
                lastSelectedIndex: -1,
                selectedThreadIds: new Set(),
            }),
        exitSelectionMode: () =>
            set({
                isSelectionMode: false,
                lastSelectedIndex: -1,
                selectedThreadIds: new Set(),
            }),
        openAddProjectDialog: () =>
            set(getAddProjectBridge() === undefined ? { editingProject: null, showProjectFormDialog: true } : { showAddProjectDialog: true }),
        openCreateProjectDialog: () =>
            set({
                editingProject: null,
                showAddProjectDialog: false,
                showProjectFormDialog: true,
            }),
        // Reset
        // Back to the defaults, the section choice and its counts included.
        reset: () => set({ ...initialState, sectionCounts: EMPTY_SECTION_COUNTS, sectionFilter: DEFAULT_SECTION_FILTER }),
        setOptionsMenuThreadId: (threadId) => set({ optionsMenuThreadId: threadId }),
        setRenameThreadId: (threadId) => set({ renameThreadId: threadId }),
        setSnoozeThreadId: (threadId) => set({ snoozeThreadId: threadId }),

        setEditingProject: (project) => set({ editingProject: project }),
        setLastSelectedIndex: ((action: SetStateAction<number>) =>
            set((state) => {
                return {
                    lastSelectedIndex: resolveSetStateAction(action, state.lastSelectedIndex),
                };
            })) as Dispatch<SetStateAction<number>>,
        // Text opens the results, and an empty field closes them.
        setSearchQuery: (query) => set({ isEnteringResults: false, isSearchOpen: query.trim() !== "", searchQuery: query }),
        closeResults: () => set({ isEnteringResults: false, isSearchOpen: false }),
        setEnteringResults: (isEntering) => set({ isEnteringResults: isEntering }),
        reopenResults: () =>
            set((state) => {
                return { isSearchOpen: state.searchQuery.trim() !== "" };
            }),
        setSharedQuery: (query) => set({ sharedQuery: query }),
        setSectionCounts: (counts) => set({ sectionCounts: counts }),
        // A selection made in one section would otherwise stay selected, unseen, in the next one, and bulk delete acts on all of it.
        // The shift-click anchor indexes the previous section's rows, so it goes with the selection.
        // The same sections again (a click on the one already shown) change nothing, so the selection stays.
        setSectionFilter: (filter, toOpen) =>
            set((state) => {
                const next = sanitizeSectionFilter(filter);

                const sectionsToOpen = toOpen ?? next.filter((key) => !state.sectionFilter.includes(key));

                if (next.length === state.sectionFilter.length && next.every((key) => state.sectionFilter.includes(key))) {
                    return { sectionsToOpen };
                }

                return { lastSelectedIndex: -1, sectionFilter: next, sectionsToOpen, selectedThreadIds: new Set() };
            }),

        setSelectedCategory: (category) => set({ selectedCategory: category }),
        setSelectedRunner: (runner) => set({ selectedRunner: runner }),
        setSelectedTagIds: (tagIds) => set({ selectedTagIds: tagIds }),
        setSelectedThreadIds: ((action: SetStateAction<Set<string>>) =>
            set((state) => {
                return {
                    selectedThreadIds: resolveSetStateAction(action, state.selectedThreadIds),
                };
            })) as Dispatch<SetStateAction<Set<string>>>,

        // Keyboard help actions
        setShowKeyboardHelp: ((action: SetStateAction<boolean>) =>
            set((state) => {
                return {
                    showKeyboardHelp: resolveSetStateAction(action, state.showKeyboardHelp),
                };
            })) as Dispatch<SetStateAction<boolean>>,
        setShowManageTagsDialog: (show) => set({ showManageTagsDialog: show }),
        // Project form dialog actions
        setShowProjectFormDialog: (show) => set({ showProjectFormDialog: show }),
        toggleShowKeyboardHelp: () =>
            set((state) => {
                return { showKeyboardHelp: !state.showKeyboardHelp };
            }),
    };
};

const persistedState = persist(subscribeWithSelector(initialiseState), {
    // The saved choice seeds the store once per page load. The bar rehydrates on every mount, and after the first time the
    // choice in memory is the newer one (storage may be blocked, or refuse the write), so it stays. Nothing saved keeps it too.
    merge: (persisted, current) => {
        const saved = (persisted as { sectionFilter?: unknown } | undefined)?.sectionFilter;

        if (sectionFilterHydration.done || saved === undefined) {
            return current;
        }

        return { ...current, sectionFilter: sanitizeSectionFilter(saved) };
    },
    name: "thread-list-sections",
    onRehydrateStorage: () => () => {
        sectionFilterHydration.done = true;
    },
    partialize: (state) => {
        return { sectionFilter: state.sectionFilter };
    },
    skipHydration: true,
    storage: createJSONStorage(() => sectionFilterStorage),
    version: 1,
});

/**
 * Hydration is manual (`persist.rehydrate()`, called by the section bar once mounted), so the server render and the first client
 * render agree on which sections are pressed.
 */
export const useThreadListUIStore = create<ThreadListUIStore>()(
    devtools(persistedState, { enabled: process.env.NODE_ENV === "development", name: "thread-list-ui-store" }),
);

// Stable selector functions - define outside components for stable references
export const selectSectionFilter = (state: ThreadListUIStore) => state.sectionFilter;
export const selectSectionCounts = (state: ThreadListUIStore) => state.sectionCounts;
export const selectSelectedCategory = (state: ThreadListUIStore) => state.selectedCategory;
export const selectSelectedTagIds = (state: ThreadListUIStore) => state.selectedTagIds;
export const selectShowManageTagsDialog = (state: ThreadListUIStore) => state.showManageTagsDialog;
export const selectIsSelectionMode = (state: ThreadListUIStore) => state.isSelectionMode;
export const selectSelectedThreadIds = (state: ThreadListUIStore) => state.selectedThreadIds;
export const selectLastSelectedIndex = (state: ThreadListUIStore) => state.lastSelectedIndex;
export const selectShowKeyboardHelp = (state: ThreadListUIStore) => state.showKeyboardHelp;
export const selectShowProjectFormDialog = (state: ThreadListUIStore) => state.showProjectFormDialog;
export const selectEditingProject = (state: ThreadListUIStore) => state.editingProject;

// Action selectors
export const selectSetSelectedCategory = (state: ThreadListUIStore) => state.setSelectedCategory;
export const selectSetSelectedTagIds = (state: ThreadListUIStore) => state.setSelectedTagIds;
export const selectSetShowManageTagsDialog = (state: ThreadListUIStore) => state.setShowManageTagsDialog;
export const selectEnterSelectionMode = (state: ThreadListUIStore) => state.enterSelectionMode;
export const selectExitSelectionMode = (state: ThreadListUIStore) => state.exitSelectionMode;
export const selectSetSelectedThreadIds = (state: ThreadListUIStore) => state.setSelectedThreadIds;
export const selectSetLastSelectedIndex = (state: ThreadListUIStore) => state.setLastSelectedIndex;
export const selectSetShowKeyboardHelp = (state: ThreadListUIStore) => state.setShowKeyboardHelp;
export const selectToggleShowKeyboardHelp = (state: ThreadListUIStore) => state.toggleShowKeyboardHelp;
export const selectShowAddProjectDialog = (state: ThreadListUIStore) => state.showAddProjectDialog;
export const selectOpenAddProjectDialog = (state: ThreadListUIStore) => state.openAddProjectDialog;
export const selectCloseAddProjectDialog = (state: ThreadListUIStore) => state.closeAddProjectDialog;
export const selectOpenCreateProjectDialog = (state: ThreadListUIStore) => state.openCreateProjectDialog;
export const selectCloseProjectFormDialog = (state: ThreadListUIStore) => state.closeProjectFormDialog;
