import { NodeChangeset } from "@xyflow/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createJsZip, loadJsZip } from "@/lib/zip";

import type { WorkflowContent, WorkflowNode } from "../types";
import { exportWorkflowBundle, importWorkflowBundle, readWorkflowBundle } from "../utils/workflow-bundle";
import { HISTORY_DEBOUNCE_MS, startHistoryRecording, undoWorkflow, useHistoryStore, withoutHistory } from "./history-store";
import { useWorkflowStore } from "./workflow-store";

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray) => {
            return { id: strings.join("") };
        },
    };
});

const step = (id: string, extra: Record<string, unknown> = {}): WorkflowNode =>
    ({ data: { label: id }, id, position: { x: 10, y: 20 }, type: "text", ...extra }) as unknown as WorkflowNode;

const groupWithTwoMembers = (): WorkflowNode[] => [
    step("g", { height: 350, style: { height: 180, width: 760 }, type: "group", width: 500 }),
    step("a", { parentId: "g" }),
    step("b", { parentId: "g" }),
];

const store = () => useWorkflowStore.getState();

const ids = (nodes: ReadonlyArray<{ id: string }>): string[] => nodes.map((node) => node.id);

beforeEach(() => {
    store().reset();
});

describe("a group in the editor", () => {
    it("gives the members and the size of a group that is made and resized to what a save sends", () => {
        const a = store().addNode("text", { x: 0, y: 0 });
        const b = store().addNode("text", { x: 400, y: 0 });
        const group = store().groupNodes([a, b]);

        store().onNodesChange(
            new NodeChangeset([{ dimensions: { height: 350, width: 500 }, id: group, resizing: true, setAttributes: true, type: "dimensions" }]),
        );
        store().onNodesChange(new NodeChangeset([{ dimensions: { height: 350, width: 500 }, id: group, resizing: false, type: "dimensions" }]));

        const saved = store().getContent().nodes;

        expect(saved.filter((node) => node.parentId === group).map((node) => node.id)).toEqual([a, b]);
        expect(saved.find((node) => node.id === group)).toMatchObject({
            height: 350,
            style: { height: expect.any(Number), width: expect.any(Number) },
            width: 500,
        });
        expect(store().isDirty).toBe(true);
    });

    it("comes back from a load as it was saved", () => {
        store().loadContent({ edges: [], nodes: groupWithTwoMembers() });

        expect(store().getContent().nodes).toEqual(groupWithTwoMembers());
    });

    it("puts a group before its members when they arrive first", () => {
        const [group, a, b] = groupWithTwoMembers() as [WorkflowNode, WorkflowNode, WorkflowNode];

        store().loadContent({ edges: [], nodes: [a, step("x"), group, b] });

        expect(ids(store().nodes)).toEqual(["g", "a", "x", "b"]);
    });

    it.each([
        ["a parent that names no node", step("a", { parentId: "nowhere" })],
        ["a parent that is the node itself", step("a", { parentId: "a" })],
        ["a parent that is not text", step("a", { parentId: 3 })],
    ])("loads %s without the parent", (_name, member) => {
        store().loadContent({ edges: [], nodes: [member] });

        expect(store().nodes).toHaveLength(1);
        expect(store().nodes[0]).not.toHaveProperty("parentId");
    });

    it("keeps a group's size to numbers, and nothing else of its style", () => {
        store().loadContent({
            edges: [],
            nodes: [
                step("g", { style: { background: "url(https://x.example/a)", height: "100px", width: 300 }, type: "group" }),
                step("h", { style: { width: 1e12 } }),
            ],
        });

        expect(store().nodes.map((node) => node.style)).toEqual([{ width: 300 }, undefined]);
    });

    it("saves a group's size only when it is a size the server takes", () => {
        store().loadContent({ edges: [], nodes: [step("g", { type: "group" })] });
        store().updateNodeStyle("g", { height: 1e9, width: 300 });

        expect(store().getContent().nodes[0]?.style).toEqual({ width: 300 });
    });

    it("keeps the groups of a graph an undo step brings back", () => {
        const [group, a, b] = groupWithTwoMembers() as [WorkflowNode, WorkflowNode, WorkflowNode];

        store().applySnapshot({ edges: [], nodes: [a, b, group] });

        expect(ids(store().nodes)).toEqual(["g", "a", "b"]);
        expect(store().nodes[1]?.parentId).toBe("g");
    });
});

describe("undo of a graph with a group", () => {
    const recording: { stop: () => void } = { stop: () => {} };

    beforeEach(() => {
        vi.useFakeTimers();
        useHistoryStore.getState().clearHistory();
        recording.stop = startHistoryRecording();
    });

    afterEach(() => {
        recording.stop();
        vi.useRealTimers();
    });

    it("brings back the group with its members and its size", () => {
        withoutHistory(() => store().loadContent({ edges: [], nodes: groupWithTwoMembers() }));
        store().addNode("text", { x: 5, y: 5 });
        vi.advanceTimersByTime(HISTORY_DEBOUNCE_MS);
        undoWorkflow();

        expect(store().nodes.find((node) => node.id === "a")?.parentId).toBe("g");
        expect(store().nodes.find((node) => node.id === "g")?.style).toEqual({ height: 180, width: 760 });
    });
});

describe("a copy of a step in a group", () => {
    it("stays in its group when it is pasted on its own", () => {
        store().loadContent({ edges: [], nodes: groupWithTwoMembers() });
        store().selectNode("a");
        store().copySelectedNodes();
        store().pasteNodes();

        const pasted = store().nodes.at(-1);

        expect(pasted?.id).not.toBe("a");
        expect(pasted?.parentId).toBe("g");
    });

    it("stays in its group when it is duplicated", () => {
        store().loadContent({ edges: [], nodes: groupWithTwoMembers() });
        store().duplicateNode("a");

        const duplicate = store().nodes.at(-1);

        expect(duplicate?.id).not.toBe("a");
        expect(duplicate?.parentId).toBe("g");
    });

    it("leaves the group when the group is gone", () => {
        store().loadContent({ edges: [], nodes: groupWithTwoMembers() });
        store().selectNode("a");
        store().copySelectedNodes();
        store().deleteNode("g");
        store().pasteNodes();

        expect(store().nodes).toHaveLength(1);
        expect(store().nodes[0]).not.toHaveProperty("parentId");
    });

    it("follows its group's new id when both are pasted", () => {
        const [group, a, b] = groupWithTwoMembers() as [WorkflowNode, WorkflowNode, WorkflowNode];

        useWorkflowStore.setState({ copiedEdges: [], copiedNodes: [group, a, b] });
        store().pasteNodes();

        const [newGroup, ...members] = store().nodes;

        expect(newGroup?.id).not.toBe("g");
        expect(newGroup?.type).toBe("group");
        expect(members.map((member) => member.parentId)).toEqual([newGroup?.id, newGroup?.id]);
    });
});

describe("a group through export and import", () => {
    const fetchBytes = async () => {
        return { bytes: new Uint8Array(), contentType: "image/png" };
    };
    const sign = async () => null;
    const storeFile = async (file: File) => {
        return { fileId: file.name, url: `https://storage.test/${file.name}` };
    };
    const OPTIONS = { loadZip: loadJsZip };

    const roundTrip = async (content: WorkflowContent) => {
        const exported = await exportWorkflowBundle(content, { createZip: createJsZip, fetchBytes, signUrl: sign });
        const bundle = await readWorkflowBundle(new File([await exported.blob.arrayBuffer()], "w.zip"), OPTIONS);

        const imported = await importWorkflowBundle(bundle, storeFile);

        return imported.content;
    };

    it("keeps the members and the size of the group", async () => {
        const imported = await roundTrip({ edges: [], nodes: groupWithTwoMembers() });

        store().importContent(imported);

        expect(store().getContent().nodes).toEqual(groupWithTwoMembers());
    });

    it("cleans a group's fields when a file brings a hostile value", async () => {
        const nodes = [step("g", { style: { height: "1px", width: 5 }, type: "group" }), step("a", { parentId: "g".repeat(500) })];
        const file = new File([JSON.stringify({ edges: [], nodes })], "w.json");
        const bundle = await readWorkflowBundle(file, OPTIONS);
        const { content: imported } = await importWorkflowBundle(bundle, storeFile);

        store().importContent(imported);

        expect(store().nodes.map((node) => node.style)).toEqual([{ width: 5 }, undefined]);
        expect(store().nodes[1]).not.toHaveProperty("parentId");
    });
});
