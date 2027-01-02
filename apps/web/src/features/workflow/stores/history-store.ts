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

interface Point {
    x: number;
    y: number;
}

/** A step of an undo step, with where it was drawn on the canvas before and after (its group may be gone when it comes back). */
interface OwnNodeChange extends OwnChange<WorkflowNode> {
    drawnAfter?: Point;
    drawnBefore?: Point;
}

/** What one undo step is: only what the person's own edit changed. What arrived from elsewhere in between is never part of it. */
export interface OwnChanges {
    /** Wires of somebody else that went with a step this undo step took away, brought back when it puts the step back. */
    cascaded?: WorkflowEdge[];
    edges: OwnChange<WorkflowEdge>[];
    nodes: OwnNodeChange[];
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

/** Where a step is drawn: its own place plus those of the groups it is in. */
const drawnAt = (node: WorkflowNode, nodes: ReadonlyArray<WorkflowNode>): Point => {
    const byId = new Map(nodes.map((item) => [item.id, item] as const));
    const seen = new Set([node.id]);
    let { x, y } = node.position;

    for (let parent = node.parentId === undefined ? undefined : byId.get(node.parentId); parent !== undefined && !seen.has(parent.id);) {
        seen.add(parent.id);
        x += parent.position.x;
        y += parent.position.y;
        parent = parent.parentId === undefined ? undefined : byId.get(parent.parentId);
    }

    return { x, y };
};

const ownChangesBetween = (before: WorkflowContent, after: WorkflowContent): OwnChanges => {
    const nodes = changesBetween(before.nodes, after.nodes, sameNode).map((change): OwnNodeChange => {
        return {
            ...change,
            ...(change.after !== null && { drawnAfter: drawnAt(change.after, after.nodes) }),
            ...(change.before !== null && { drawnBefore: drawnAt(change.before, before.nodes) }),
        };
    });

    return { edges: changesBetween(before.edges, after.edges, sameWire), nodes };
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

/**
 * The baseline after something from elsewhere was taken in: the whole graph as it is now, unless an edit is still going on (a drag), in which case only
 * what the outside change touched is put into it, so the edit in progress is still the person's own at the next commit.
 */
const baselineAfter = (
    baseline: { content: WorkflowContent; key: string } | undefined,
    before: WorkflowContent,
    after: { content: WorkflowContent; key: string },
) => {
    if (baseline === undefined || recorder.timer === undefined) {
        return after;
    }

    const outside = ownChangesBetween(before, after.content);
    const touchedNodes = new Map(outside.nodes.map((change) => [change.id, change.after] as const));
    const touchedEdges = new Map(outside.edges.map((change) => [change.id, change.after] as const));
    const nodes = [
        ...baseline.content.nodes.flatMap((node) => (touchedNodes.has(node.id) ? [] : [node])),
        ...[...touchedNodes.values()].filter((node): node is WorkflowNode => node !== null),
    ];
    const edges = [
        ...baseline.content.edges.flatMap((edge) => (touchedEdges.has(edge.id) ? [] : [edge])),
        ...[...touchedEdges.values()].filter((edge): edge is WorkflowEdge => edge !== null),
    ];
    const content = { edges, nodes };

    return { content, key: JSON.stringify(content) };
};

/** Runs a store write that must not become an undo step: loads, remote applies, and history restores. */
export const withoutHistory = (apply: () => void): void => {
    // A local edit still inside the debounce window becomes its own step before the external write.
    flushPendingHistory();

    const before = currentGraph().content;

    recorder.isApplyingExternal = true;

    try {
        apply();
    } finally {
        recorder.isApplyingExternal = false;
        recorder.baseline = baselineAfter(recorder.baseline, before, currentGraph());
    }
};

/**
 * Puts each item of an undo step back as it was before (`undo`) or as it was after (`redo`), where the canvas still has it as the step left it.
 * An item somebody else changed since is left as it is. Says which were left. A group that somebody put a step into is not taken apart, a step
 * whose group is gone comes back where it was drawn, and the wires of somebody else that went with a step come back with it.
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
    const removeNodeIds = new Set<string>();
    const edgeUpserts: WorkflowEdge[] = [];
    const removeEdgeIds: string[] = [];
    const from = <T>(change: OwnChange<T>): T | null => (direction === "undo" ? change.after : change.before);
    const to = <T>(change: OwnChange<T>): T | null => (direction === "undo" ? change.before : change.after);
    const drawnTo = (change: OwnNodeChange): Point | undefined => (direction === "undo" ? change.drawnBefore : change.drawnAfter);
    const drawn = new Map<string, Point | undefined>();

    for (const change of changes.nodes) {
        const target = to(change);

        if (!sameNode(nodes.get(change.id) ?? null, from(change))) {
            skipped.push(change.id);
        } else if (target === null) {
            removeNodeIds.add(change.id);
        } else {
            upserts.push(target);
            drawn.set(change.id, drawnTo(change));
        }
    }

    // A group is not taken apart while a step of somebody else is in it: what would be left of the step has no group to be drawn in.
    const staying = new Set(upserts.filter((node) => node.parentId !== undefined).map((node) => `${node.id}\u{0}${node.parentId}`));

    for (const id of removeNodeIds) {
        const others = canvas.nodes.filter((node) => node.parentId === id && !removeNodeIds.has(node.id) && upserts.every((put) => put.id !== node.id));

        if (others.length > 0 && !staying.has(id)) {
            removeNodeIds.delete(id);
            skipped.push(id);
        }
    }

    // A step that comes back into a group that is not there any more is drawn where it was, not somewhere in the old group's frame.
    const present = new Set([...canvas.nodes.map((node) => node.id).filter((id) => !removeNodeIds.has(id)), ...upserts.map((node) => node.id)]);
    const placed = upserts.map((node) => {
        if (node.parentId === undefined || present.has(node.parentId)) {
            return node;
        }

        const rest = Object.fromEntries(Object.entries(node).filter(([key]) => key !== "parentId"));
        const at = drawn.get(node.id);

        return (at === undefined ? rest : { ...rest, position: at }) as unknown as WorkflowNode;
    });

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

    // Wires of somebody else that go with a step taken away are kept on the step's undo step, and come back with it.
    const own = new Set(changes.edges.map((change) => change.id));
    const lost = canvas.edges.filter((edge) => !own.has(edge.id) && (removeNodeIds.has(edge.source) || removeNodeIds.has(edge.target)));
    const returning = (changes.cascaded ?? []).filter((edge) => !edges.has(edge.id) && present.has(edge.source) && present.has(edge.target));

    if (removeNodeIds.size > 0) {
        // The undo step itself remembers them: it is the record of what the person's edit took with it.
        // eslint-disable-next-line no-param-reassign -- the undo step is the record of what the person's edit took with it
        changes.cascaded = [...(changes.cascaded ?? []).filter((edge) => lost.every((other) => other.id !== edge.id)), ...lost];
    }

    withoutHistory(() => {
        state.applyRemote({ edges: [...edgeUpserts, ...returning] as never, nodes: placed as never, removeEdgeIds, removeNodeIds: [...removeNodeIds] });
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
