import { create } from "zustand";
import { subscribeWithSelector } from "zustand/middleware";

import type { WorkflowContent, WorkflowEdge, WorkflowNode } from "../types";
import type { SavedEdge, SavedNode } from "../utils/graph-sync";
import { sameEdge, sameStep } from "../utils/graph-sync";
import { useWorkflowStore } from "./workflow-store";

export const MAX_HISTORY_ENTRIES = 50;

/** One step or wire the person's own edit changed: as it was before, and as it was after (`null` where it was not there). */
interface OwnChange<T> {
    after: T | null;
    before: T | null;
    id: string;
}

/** What one undo step is: only what the person's own edit changed. What arrived from elsewhere in between is never part of it. */
export interface OwnChanges {
    edges: OwnChange<WorkflowEdge>[];
    nodes: OwnChange<WorkflowNode>[];
}

/**
 * A snapshot of the workflow state at a point in time
 */
export interface HistoryEntry {
    /** What the person's edit changed to make this snapshot; none for the first one. */
    changes?: OwnChanges;
    content: WorkflowContent;
    id: string;
    isAutoSave?: boolean;
    label?: string;
    timestamp: number;
}

interface HistoryState {
    canRedo: () => boolean;

    canUndo: () => boolean;

    clearHistory: () => void;

    // Current position in history (for undo/redo)
    currentIndex: number;
    // History entries (newest first)
    entries: HistoryEntry[];
    getEntry: (id: string) => HistoryEntry | undefined;
    // Whether we're currently in a history navigation
    isNavigating: boolean;
    // Actions
    pushEntry: (content: WorkflowContent, label?: string, isAutoSave?: boolean, changes?: OwnChanges) => void;
    redo: () => HistoryEntry | null;
    restoreEntry: (id: string) => HistoryEntry | undefined;
    setNavigating: (isNavigating: boolean) => void;
    undo: () => HistoryEntry | null;
}

export const useHistoryStore = create<HistoryState>()(
    subscribeWithSelector((set, get) => {
        return {
            canRedo: () => {
                const { currentIndex } = get();

                return currentIndex > 0;
            },
            canUndo: () => {
                const { currentIndex, entries } = get();

                return currentIndex < entries.length - 1;
            },
            clearHistory: () => {
                set({
                    currentIndex: -1,
                    entries: [],
                    isNavigating: false,
                });
            },

            currentIndex: -1,

            entries: [],

            getEntry: (id) => get().entries.find((e) => e.id === id),

            isNavigating: false,

            pushEntry: (content, label, isAutoSave, changes) => {
                const { currentIndex, entries, isNavigating } = get();

                // Don't add to history while navigating (restoring)
                if (isNavigating) {
                    return;
                }

                const newEntry: HistoryEntry = {
                    changes,
                    content: structuredClone(content),
                    id: `history-${Date.now()}-${crypto.randomUUID().slice(0, 6)}`,
                    isAutoSave: isAutoSave ?? false,
                    label,
                    timestamp: Date.now(),
                };

                // If we've undone some entries, discard the redo branch (entries newer than current).
                // Entries are newest-first, so indices 0..currentIndex-1 are the redo entries to discard.
                const newEntries = currentIndex > 0 ? entries.slice(currentIndex) : [...entries];

                // Add new entry
                newEntries.unshift(newEntry);

                // Limit history size
                if (newEntries.length > MAX_HISTORY_ENTRIES) {
                    newEntries.splice(MAX_HISTORY_ENTRIES);
                }

                set({
                    currentIndex: 0,
                    entries: newEntries,
                });
            },

            redo: () => {
                const { currentIndex, entries } = get();

                if (currentIndex <= 0) {
                    return null;
                }

                const newIndex = currentIndex - 1;
                const entry = entries[newIndex];

                if (entry) {
                    set({ currentIndex: newIndex, isNavigating: true });

                    return entry;
                }

                return null;
            },

            restoreEntry: (id) => {
                const { entries } = get();
                const entryIndex = entries.findIndex((e) => e.id === id);

                if (entryIndex !== -1) {
                    set({ currentIndex: entryIndex, isNavigating: true });

                    return entries[entryIndex];
                }

                return undefined;
            },

            setNavigating: (isNavigating) => {
                set({ isNavigating });
            },

            undo: () => {
                const { currentIndex, entries } = get();

                if (currentIndex >= entries.length - 1) {
                    return null;
                }

                const newIndex = currentIndex + 1;
                const entry = entries[newIndex];

                if (entry) {
                    set({ currentIndex: newIndex, isNavigating: true });

                    return entry;
                }

                return null;
            },
        };
    }),
);

export const HISTORY_DEBOUNCE_MS = 500;

const recorder: {
    baseline?: { content: WorkflowContent; key: string };
    isApplyingExternal: boolean;
    timer?: ReturnType<typeof setTimeout>;
} = { isApplyingExternal: false };

const currentGraph = (): { content: WorkflowContent; key: string } => {
    const { edges, nodes } = useWorkflowStore.getState().getContent();
    const content = { edges, nodes };

    return { content, key: JSON.stringify(content) };
};

const cancelPendingCommit = (): void => {
    clearTimeout(recorder.timer);
    recorder.timer = undefined;
};

const sameNode = (a: WorkflowNode | null, b: WorkflowNode | null): boolean => {
    if (a === b) {
        return true;
    }

    return (
        a !== null &&
        b !== null &&
        sameStep(a as unknown as SavedNode, b as unknown as SavedNode) &&
        a.position.x === b.position.x &&
        a.position.y === b.position.y
    );
};

const sameWire = (a: WorkflowEdge | null, b: WorkflowEdge | null): boolean =>
    a === b || (a !== null && b !== null && sameEdge(a as unknown as SavedEdge, b as unknown as SavedEdge));

/** What differs between two graphs, each item with its two versions. The baseline is reset whenever something from elsewhere is taken in, so the difference is the person's own. */
const changesBetween = <T extends { id: string }>(before: T[], after: T[], same: (a: T | null, b: T | null) => boolean): OwnChange<T>[] => {
    const was = new Map(before.map((item) => [item.id, item] as const));
    const now = new Map(after.map((item) => [item.id, item] as const));
    const changed: OwnChange<T>[] = [];

    for (const item of after) {
        const earlier = was.get(item.id) ?? null;

        if (!same(earlier, item)) {
            changed.push({ after: item, before: earlier, id: item.id });
        }
    }

    for (const item of before) {
        if (!now.has(item.id)) {
            changed.push({ after: null, before: item, id: item.id });
        }
    }

    return changed;
};

const ownChangesBetween = (before: WorkflowContent, after: WorkflowContent): OwnChanges => {
    return { edges: changesBetween(before.edges, after.edges, sameWire), nodes: changesBetween(before.nodes, after.nodes, sameNode) };
};

const commit = (): void => {
    recorder.timer = undefined;

    if (useWorkflowStore.getState().nodes.some((node) => node.dragging)) {
        recorder.timer = setTimeout(commit, HISTORY_DEBOUNCE_MS);

        return;
    }

    const next = currentGraph();

    if (next.key === recorder.baseline?.key) {
        return;
    }

    const { entries, pushEntry } = useHistoryStore.getState();

    if (entries.length === 0 && recorder.baseline) {
        pushEntry(recorder.baseline.content);
    }

    pushEntry(next.content, undefined, false, ownChangesBetween(recorder.baseline?.content ?? next.content, next.content));
    recorder.baseline = next;
};

/** Commits a pending edit now, so the next write starts its own undo step. */
export const flushPendingHistory = (): void => {
    if (recorder.timer === undefined) {
        return;
    }

    cancelPendingCommit();
    commit();
};

/** Runs a store write that must not become an undo step: loads, remote applies, and history restores. */
export const withoutHistory = (apply: () => void): void => {
    // A local edit still inside the debounce window becomes its own step before the external write.
    flushPendingHistory();
    recorder.isApplyingExternal = true;

    try {
        apply();
    } finally {
        recorder.isApplyingExternal = false;
        recorder.baseline = currentGraph();
    }
};

/**
 * Puts each item of an undo step back as it was before (`undo`) or as it was after (`redo`), where the canvas still has it as the step left it.
 * An item somebody else changed since is left as it is. Says which were left.
 */
const applyOwnChanges = (changes: OwnChanges | undefined, direction: "redo" | "undo"): string[] => {
    if (changes === undefined) {
        return [];
    }

    const state = useWorkflowStore.getState();
    const canvas = state.getContent();
    const nodes = new Map(canvas.nodes.map((node) => [node.id, node] as const));
    const edges = new Map(canvas.edges.map((edge) => [edge.id, edge] as const));
    const skipped: string[] = [];
    const upserts: WorkflowNode[] = [];
    const removeNodeIds: string[] = [];
    const edgeUpserts: WorkflowEdge[] = [];
    const removeEdgeIds: string[] = [];
    const from = <T>(change: OwnChange<T>): T | null => (direction === "undo" ? change.after : change.before);
    const to = <T>(change: OwnChange<T>): T | null => (direction === "undo" ? change.before : change.after);

    for (const change of changes.nodes) {
        const target = to(change);

        if (!sameNode(nodes.get(change.id) ?? null, from(change))) {
            skipped.push(change.id);
        } else if (target === null) {
            removeNodeIds.push(change.id);
        } else {
            upserts.push(target);
        }
    }

    for (const change of changes.edges) {
        const target = to(change);

        if (!sameWire(edges.get(change.id) ?? null, from(change))) {
            skipped.push(change.id);
        } else if (target === null) {
            removeEdgeIds.push(change.id);
        } else {
            edgeUpserts.push(target);
        }
    }

    withoutHistory(() => {
        state.applyRemote({ edges: edgeUpserts as never, nodes: upserts as never, removeEdgeIds, removeNodeIds });
        state.setDirty(true);
    });

    return skipped;
};

/** What an undo, a redo or a jump in the list did: the steps and wires it left as they are, because somebody else changed them since. */
export interface NavigationOutcome {
    skipped: string[];
}

const navigate = (move: () => string[]): NavigationOutcome => {
    try {
        return { skipped: move() };
    } finally {
        useHistoryStore.getState().setNavigating(false);
    }
};

export const undoWorkflow = (): NavigationOutcome => {
    flushPendingHistory();

    const { currentIndex, entries } = useHistoryStore.getState();

    return navigate(() => (useHistoryStore.getState().undo() ? applyOwnChanges(entries[currentIndex]?.changes, "undo") : []));
};

export const redoWorkflow = (): NavigationOutcome => {
    flushPendingHistory();

    return navigate(() => {
        const entry = useHistoryStore.getState().redo();

        return entry ? applyOwnChanges(entry.changes, "redo") : [];
    });
};

export const restoreWorkflowEntry = (id: string): NavigationOutcome => {
    flushPendingHistory();

    const { currentIndex, entries } = useHistoryStore.getState();
    const target = entries.findIndex((entry) => entry.id === id);

    return navigate(() => {
        if (target === -1 || useHistoryStore.getState().restoreEntry(id) === undefined) {
            return [];
        }

        const skipped: string[] = [];

        // Each step between here and there is taken back (or done again) as it would have been by itself.
        for (let index = currentIndex; index < target; index += 1) {
            skipped.push(...applyOwnChanges(entries[index]?.changes, "undo"));
        }

        for (let index = currentIndex - 1; index >= target; index -= 1) {
            skipped.push(...applyOwnChanges(entries[index]?.changes, "redo"));
        }

        return skipped;
    });
};

/** Records local graph edits as undo steps until the returned function is called. */
export const startHistoryRecording = (): (() => void) => {
    const resetHistory = (): void => {
        cancelPendingCommit();
        useHistoryStore.getState().clearHistory();
        recorder.baseline = currentGraph();
    };

    resetHistory();

    const stopGraph = useWorkflowStore.subscribe(
        (state) => [state.nodes, state.edges] as const,
        () => {
            if (recorder.isApplyingExternal) {
                return;
            }

            clearTimeout(recorder.timer);
            recorder.timer = setTimeout(commit, HISTORY_DEBOUNCE_MS);
        },
        { equalityFn: (a, b) => a[0] === b[0] && a[1] === b[1] },
    );
    const stopProject = useWorkflowStore.subscribe((state) => state.projectId, resetHistory);

    return () => {
        stopGraph();
        stopProject();
        cancelPendingCommit();
    };
};

// Selector hooks
export const useHistoryEntries = () => useHistoryStore((state) => state.entries);
export const useCanUndo = () => useHistoryStore((state) => state.canUndo());
export const useCanRedo = () => useHistoryStore((state) => state.canRedo());
