import { NodeChangeset } from "@xyflow/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { WorkflowContent, WorkflowNode } from "../types";
import {
    flushPendingHistory,
    HISTORY_DEBOUNCE_MS,
    MAX_HISTORY_ENTRIES,
    redoWorkflow,
    restoreWorkflowEntry,
    startHistoryRecording,
    undoWorkflow,
    useHistoryStore,
    withoutHistory,
} from "./history-store";
import { useWorkflowStore } from "./workflow-store";

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray) => {
            return { id: strings.join("") };
        },
    };
});

const node = (id: string, x = 0, data: Record<string, unknown> = {}): WorkflowNode =>
    ({ data: { label: id, ...data }, id, position: { x, y: 0 }, type: "text" }) as unknown as WorkflowNode;

const content = (...nodes: WorkflowNode[]): WorkflowContent => {
    return { edges: [], nodes };
};

const moveNode = (x: number): void => {
    useWorkflowStore.getState().onNodesChange(new NodeChangeset([{ dragging: true, id: "a", position: { x, y: 0 }, type: "position" }]));
};

const positionOf = (id: string): number | undefined => useWorkflowStore.getState().nodes.find((n) => n.id === id)?.position.x;

const recording: { stop: () => void } = { stop: () => {} };

beforeEach(() => {
    vi.useFakeTimers();
    useWorkflowStore.getState().reset();
    useHistoryStore.getState().clearHistory();
    recording.stop = startHistoryRecording();
    useWorkflowStore.getState().setProjectId("p1");
    withoutHistory(() => useWorkflowStore.getState().loadContent(content(node("a"))));
});

afterEach(() => {
    recording.stop();
    vi.useRealTimers();
});

describe("workflow history recording", () => {
    it("records a canvas replaced by a template, a generated workflow or an import as one step that undo takes back", () => {
        useWorkflowStore.getState().importContent(content(node("t1"), node("t2")));
        vi.advanceTimersByTime(HISTORY_DEBOUNCE_MS);

        expect(useWorkflowStore.getState().nodes.map((n) => n.id)).toEqual(["t1", "t2"]);

        undoWorkflow();

        expect(useWorkflowStore.getState().nodes.map((n) => n.id)).toEqual(["a"]);
    });

    it("records a drag burst as one step that undo reverts", () => {
        for (let x = 1; x <= 20; x += 1) {
            moveNode(x * 10);
            vi.advanceTimersByTime(50);
        }

        useWorkflowStore.getState().onNodesChange(new NodeChangeset([{ dragging: false, id: "a", type: "position" }]));
        vi.advanceTimersByTime(HISTORY_DEBOUNCE_MS);

        expect(useHistoryStore.getState().entries).toHaveLength(2);

        undoWorkflow();

        expect(positionOf("a")).toBe(0);
        expect(useHistoryStore.getState().canUndo()).toBe(false);
    });

    it("does not split a drag held still past the quiet period", () => {
        moveNode(10);
        vi.advanceTimersByTime(HISTORY_DEBOUNCE_MS * 3);
        moveNode(40);
        useWorkflowStore.getState().onNodesChange(new NodeChangeset([{ dragging: false, id: "a", type: "position" }]));
        vi.advanceTimersByTime(HISTORY_DEBOUNCE_MS);

        expect(useHistoryStore.getState().entries).toHaveLength(2);
    });

    it("ignores select-only changes", () => {
        useWorkflowStore.getState().onNodesChange(new NodeChangeset([{ id: "a", selected: true, type: "select" }]));
        vi.advanceTimersByTime(HISTORY_DEBOUNCE_MS);

        expect(useHistoryStore.getState().entries).toHaveLength(0);
    });

    it("records no step for a guarded remote apply, but does for the same write unguarded", () => {
        withoutHistory(() => useWorkflowStore.getState().loadContent(content(node("a"), node("b"))));
        vi.advanceTimersByTime(HISTORY_DEBOUNCE_MS);

        expect(useHistoryStore.getState().entries).toHaveLength(0);

        useWorkflowStore.getState().loadContent(content(node("a"), node("b"), node("c")));
        vi.advanceTimersByTime(HISTORY_DEBOUNCE_MS);

        expect(useHistoryStore.getState().entries).toHaveLength(2);
    });

    it("keeps resolved image URLs out of history", () => {
        withoutHistory(() => useWorkflowStore.getState().loadContent(content(node("a", 0, { imageFileId: "f1", imageUrl: "https://signed.example/x" }))));
        useWorkflowStore.getState().updateNode("a", { label: "renamed" });
        vi.advanceTimersByTime(HISTORY_DEBOUNCE_MS);

        expect(JSON.stringify(useHistoryStore.getState().entries)).not.toContain("signed.example");
    });

    it("round-trips undo and redo, marks the restore dirty and records nothing for it", () => {
        useWorkflowStore.getState().updateNode("a", { label: "one" });
        vi.advanceTimersByTime(HISTORY_DEBOUNCE_MS);
        useWorkflowStore.getState().setDirty(false);

        undoWorkflow();
        vi.advanceTimersByTime(HISTORY_DEBOUNCE_MS);

        expect(useWorkflowStore.getState().nodes[0]?.data.label).toBe("a");
        expect(useWorkflowStore.getState().isDirty).toBe(true);
        expect(useHistoryStore.getState().isNavigating).toBe(false);
        expect(useHistoryStore.getState().entries).toHaveLength(2);

        redoWorkflow();

        expect(useWorkflowStore.getState().nodes[0]?.data.label).toBe("one");
        expect(useHistoryStore.getState().isNavigating).toBe(false);
    });

    it("records no step for a pan and leaves the viewport alone on undo", () => {
        useWorkflowStore.getState().setViewport({ x: 120, y: -40, zoom: 1.5 });
        vi.advanceTimersByTime(HISTORY_DEBOUNCE_MS);

        expect(useHistoryStore.getState().entries).toHaveLength(0);

        useWorkflowStore.getState().updateNode("a", { label: "one" });
        vi.advanceTimersByTime(HISTORY_DEBOUNCE_MS);
        useWorkflowStore.getState().setViewport({ x: 300, y: 80, zoom: 0.5 });
        undoWorkflow();

        expect(useWorkflowStore.getState().nodes[0]?.data.label).toBe("a");
        expect(useWorkflowStore.getState().viewport).toStrictEqual({ x: 300, y: 80, zoom: 0.5 });
    });

    it("commits a pending edit before undoing it", () => {
        useWorkflowStore.getState().updateNode("a", { label: "typed" });
        undoWorkflow();

        expect(useWorkflowStore.getState().nodes[0]?.data.label).toBe("a");
    });

    it("caps history at the maximum depth", () => {
        for (let x = 1; x <= MAX_HISTORY_ENTRIES + 10; x += 1) {
            useWorkflowStore.getState().updateNode("a", { label: `v${x}` });
            vi.advanceTimersByTime(HISTORY_DEBOUNCE_MS);
        }

        expect(useHistoryStore.getState().entries).toHaveLength(MAX_HISTORY_ENTRIES);
    });

    it("resets history when the workflow changes", () => {
        useWorkflowStore.getState().updateNode("a", { label: "one" });
        vi.advanceTimersByTime(HISTORY_DEBOUNCE_MS);
        useWorkflowStore.getState().setProjectId("p2");

        expect(useHistoryStore.getState().entries).toHaveLength(0);
    });

    it("starts from a clean history when recording restarts", () => {
        useWorkflowStore.getState().updateNode("a", { label: "one" });
        vi.advanceTimersByTime(HISTORY_DEBOUNCE_MS);
        recording.stop();
        recording.stop = startHistoryRecording();

        expect(useHistoryStore.getState().entries).toHaveLength(0);
    });
});

describe("flushPendingHistory", () => {
    it("turns an edit still inside the debounce window into its own step", () => {
        const edge = { id: "e1", source: "a", target: "a" };

        useWorkflowStore.getState().setEdges([edge]);
        flushPendingHistory();
        useWorkflowStore.getState().setEdges([]);
        vi.advanceTimersByTime(HISTORY_DEBOUNCE_MS);

        expect(useHistoryStore.getState().entries).toHaveLength(3);

        undoWorkflow();

        expect(useWorkflowStore.getState().edges).toEqual([edge]);
    });
});

describe("undo and redo when somebody else changed the workflow meanwhile", () => {
    const labelOf = (id: string): unknown => useWorkflowStore.getState().nodes.find((n) => n.id === id)?.data.label;

    /** What another tab's save does to this canvas: taken in without an undo step. */
    const arrives = (changes: { nodes?: WorkflowNode[]; removeNodeIds?: string[] }): void => {
        withoutHistory(() => {
            useWorkflowStore
                .getState()
                .applyRemote({ edges: [], nodes: (changes.nodes ?? []) as never, removeEdgeIds: [], removeNodeIds: changes.removeNodeIds ?? [] });
        });
    };

    beforeEach(() => {
        withoutHistory(() => useWorkflowStore.getState().loadContent(content(node("a"), node("c"))));
        useHistoryStore.getState().clearHistory();
    });

    it("takes back only the person's own step and leaves what arrived, a changed step and a new one", () => {
        useWorkflowStore.getState().updateNode("a", { label: "mine" });
        vi.advanceTimersByTime(HISTORY_DEBOUNCE_MS);
        arrives({ nodes: [node("c", 0, { label: "their c" }), node("x", 5, { label: "their new step" })] });

        const result = undoWorkflow();

        expect(labelOf("a")).toBe("a");
        expect(labelOf("c")).toBe("their c");
        expect(labelOf("x")).toBe("their new step");
        expect(result.skipped).toEqual([]);
    });

    it("leaves a step alone that somebody changed since, says which, and still moves on in the history", () => {
        useWorkflowStore.getState().updateNode("a", { label: "mine" });
        useWorkflowStore.getState().updateNode("c", { label: "mine too" });
        vi.advanceTimersByTime(HISTORY_DEBOUNCE_MS);
        arrives({ nodes: [node("a", 0, { label: "their a" })] });

        const result = undoWorkflow();

        expect(labelOf("a")).toBe("their a");
        expect(labelOf("c")).toBe("c");
        expect(result.skipped).toEqual(["a"]);
        expect(useHistoryStore.getState().canUndo()).toBe(false);
    });

    it("redoes only the person's own step too, and leaves a step that was changed in between", () => {
        useWorkflowStore.getState().updateNode("a", { label: "mine" });
        vi.advanceTimersByTime(HISTORY_DEBOUNCE_MS);
        undoWorkflow();
        arrives({ nodes: [node("c", 0, { label: "their c" })] });

        expect(redoWorkflow().skipped).toEqual([]);
        expect(labelOf("a")).toBe("mine");
        expect(labelOf("c")).toBe("their c");

        undoWorkflow();
        arrives({ nodes: [node("a", 0, { label: "their a" })] });

        expect(redoWorkflow().skipped).toEqual(["a"]);
        expect(labelOf("a")).toBe("their a");
    });

    it("brings back a step the person removed with its wires, and does not bring back one somebody else removed", () => {
        useWorkflowStore.getState().setEdges([{ id: "w", source: "a", target: "c" }]);
        vi.advanceTimersByTime(HISTORY_DEBOUNCE_MS);
        useWorkflowStore.getState().deleteNode("a");
        vi.advanceTimersByTime(HISTORY_DEBOUNCE_MS);
        arrives({ removeNodeIds: ["c"] });

        undoWorkflow();

        expect(useWorkflowStore.getState().nodes.map((n) => n.id)).toEqual(["a"]);
        expect(useWorkflowStore.getState().edges).toEqual([]);
    });

    it("does not take apart a group the other tab put a step into, when the person undoes their own grouping", () => {
        const groupId = useWorkflowStore.getState().groupNodes(["a", "c"]);

        vi.advanceTimersByTime(HISTORY_DEBOUNCE_MS);
        arrives({ nodes: [{ ...node("x", 5), parentId: groupId } as WorkflowNode] });

        const result = undoWorkflow();
        const { nodes } = useWorkflowStore.getState();

        expect(nodes.find((n) => n.id === groupId)).toBeDefined();
        expect(nodes.find((n) => n.id === "x")?.parentId).toBe(groupId);
        expect(result.skipped).toContain(groupId);
    });

    it("puts a step back where it was drawn when its group is gone, instead of somewhere in the group's old frame", () => {
        const groupId = useWorkflowStore.getState().groupNodes(["a", "c"]);

        vi.advanceTimersByTime(HISTORY_DEBOUNCE_MS);

        const drawn = useWorkflowStore.getState().nodes.find((n) => n.id === "c");
        const group = useWorkflowStore.getState().nodes.find((n) => n.id === groupId);

        useWorkflowStore.getState().deleteNode("c");
        vi.advanceTimersByTime(HISTORY_DEBOUNCE_MS);
        arrives({ removeNodeIds: [groupId] });
        undoWorkflow();

        const back = useWorkflowStore.getState().nodes.find((n) => n.id === "c");

        expect(back?.parentId).toBeUndefined();
        expect(back?.position).toEqual({ x: (drawn?.position.x ?? 0) + (group?.position.x ?? 0), y: (drawn?.position.y ?? 0) + (group?.position.y ?? 0) });
    });

    it("brings back, on redo, the wire somebody else made to a step the person's undo took away", () => {
        useWorkflowStore.getState().addNode("text", { x: 50, y: 50 }, { label: "mine" });
        vi.advanceTimersByTime(HISTORY_DEBOUNCE_MS);

        const mine = useWorkflowStore.getState().nodes.find((n) => n.data.label === "mine")?.id ?? "";

        withoutHistory(() => {
            useWorkflowStore
                .getState()
                .applyRemote({ edges: [{ id: "theirs", source: "a", target: mine }] as never, nodes: [], removeEdgeIds: [], removeNodeIds: [] });
        });
        undoWorkflow();

        expect(useWorkflowStore.getState().nodes.map((n) => n.id)).not.toContain(mine);

        redoWorkflow();

        expect(useWorkflowStore.getState().nodes.map((n) => n.id)).toContain(mine);
        expect(useWorkflowStore.getState().edges.map((edge) => edge.id)).toEqual(["theirs"]);
    });

    it("does not lose a drag that is still going on when something arrives: the drag is still one step, and undo takes it back", () => {
        moveNode(50);
        vi.advanceTimersByTime(HISTORY_DEBOUNCE_MS);
        arrives({ nodes: [node("c", 0, { label: "their c" })] });
        useWorkflowStore.getState().onNodesChange(new NodeChangeset([{ dragging: false, id: "a", position: { x: 50, y: 0 }, type: "position" }]));
        vi.advanceTimersByTime(HISTORY_DEBOUNCE_MS);

        expect(positionOf("a")).toBe(50);

        undoWorkflow();

        expect(positionOf("a")).toBe(0);
        expect(labelOf("c")).toBe("their c");
    });

    it("goes several steps at once from the list, each as its own step would", () => {
        useWorkflowStore.getState().updateNode("a", { label: "one" });
        vi.advanceTimersByTime(HISTORY_DEBOUNCE_MS);
        useWorkflowStore.getState().updateNode("a", { label: "two" });
        vi.advanceTimersByTime(HISTORY_DEBOUNCE_MS);
        arrives({ nodes: [node("c", 0, { label: "their c" })] });

        const oldest = useHistoryStore.getState().entries.at(-1);

        restoreWorkflowEntry(oldest?.id ?? "");

        expect(labelOf("a")).toBe("a");
        expect(labelOf("c")).toBe("their c");
    });
});
