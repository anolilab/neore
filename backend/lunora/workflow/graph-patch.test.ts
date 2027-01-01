import { describe, expect, it } from "vitest";

import type { WorkflowContent, WorkflowNode } from "../agent/validators";
import { mergePatch, replaceGraph, withoutRevs } from "./graph-patch";

const step = (id: string, extra: Partial<WorkflowNode> = {}): WorkflowNode => {
    return { data: { label: id }, id, position: { x: 0, y: 0 }, type: "text", ...extra };
};

const stored = (): WorkflowContent => {
    return {
        edges: [
            { id: "ab", source: "a", target: "b" },
            { id: "bc", source: "b", target: "c" },
        ],
        nodes: [step("a"), step("b"), step("c")],
    };
};

const label = (node: WorkflowNode | undefined) => (node?.data as { label?: string } | undefined)?.label;

describe("mergePatch", () => {
    it("takes two saves from one base that change different steps", () => {
        const first = mergePatch(stored(), { putNodes: [step("a", { data: { label: "A1" }, rev: 0 })] }, 1);
        const second = mergePatch(first.content, { putNodes: [step("b", { data: { label: "B1" }, rev: 0 })] }, 2);

        expect(second.refused).toEqual([]);
        expect(second.content.nodes.map((node) => [node.id, label(node), node.rev])).toEqual([
            ["a", "A1", 1],
            ["b", "B1", 2],
            ["c", "c", undefined],
        ]);
    });

    it("refuses a step changed since the save began and keeps the rest of the save", () => {
        const first = mergePatch(stored(), { putNodes: [step("a", { data: { label: "A1" }, rev: 0 })] }, 1);
        const second = mergePatch(first.content, { putNodes: [step("a", { data: { label: "A2" }, rev: 0 }), step("c", { data: { label: "C2" }, rev: 0 })] }, 2);

        expect(second.refused).toEqual([{ current: first.content.nodes[0], id: "a", reason: "changed" }]);
        expect(second.content.nodes.map((node) => label(node))).toEqual(["A1", "b", "C2"]);
    });

    it("counts a step put again just as it is as done, so a save sent twice changes nothing", () => {
        const patch = { putNodes: [step("a", { data: { label: "A1" }, rev: 0 })], removeNodes: [{ id: "c", rev: 0 }] };
        const once = mergePatch(stored(), patch, 1);
        const twice = mergePatch(once.content, patch, 2);

        expect(twice.refused).toEqual([]);
        expect(twice.changed).toBe(false);
        expect(twice.content).toEqual(once.content);
    });

    it("adds a step with no rev, and refuses a change to one that is gone", () => {
        const merged = mergePatch(stored(), { putNodes: [step("d"), step("gone", { rev: 0 })] }, 1);

        expect(merged.content.nodes.map((node) => [node.id, node.rev])).toEqual([
            ["a", undefined],
            ["b", undefined],
            ["c", undefined],
            ["d", 1],
        ]);
        expect(merged.refused).toEqual([{ current: null, id: "gone", reason: "removed" }]);
    });

    it("removes a step with the wires that joined it, and does not remove one changed meanwhile", () => {
        const changed = mergePatch(stored(), { putNodes: [step("b", { data: { label: "B1" }, rev: 0 })] }, 1);
        const merged = mergePatch(changed.content, { removeNodes: [{ id: "b", rev: 0 }, { id: "c", rev: 0 }, { id: "nothing" }] }, 2);

        expect(merged.refused).toEqual([{ current: changed.content.nodes[1], id: "b", reason: "changed" }]);
        expect(merged.content.nodes.map((node) => node.id)).toEqual(["a", "b"]);
        expect(merged.content.edges.map((edge) => edge.id)).toEqual(["ab"]);
        expect(merged.droppedEdges).toEqual(["bc"]);
    });

    it("moves a step by last write and does not make it look changed", () => {
        const moved = mergePatch(
            stored(),
            {
                moveNodes: [
                    { id: "a", position: { x: 5, y: 6 } },
                    { id: "nothing", position: { x: 1, y: 1 } },
                ],
            },
            1,
        );
        const edited = mergePatch(moved.content, { putNodes: [step("a", { data: { label: "A1" }, position: { x: 5, y: 6 }, rev: 0 })] }, 2);

        expect(moved.content.nodes[0]).toMatchObject({ id: "a", position: { x: 5, y: 6 } });
        expect(moved.content.nodes[0]!.rev).toBeUndefined();
        expect(edited.refused).toEqual([]);
    });

    it("drops a wire to a step that is gone, and puts a group before its members", () => {
        const merged = mergePatch(
            stored(),
            {
                putEdges: [{ id: "ax", source: "a", target: "x" }],
                putNodes: [step("m", { parentId: "g" }), step("g", { type: "group" })],
            },
            1,
        );

        expect(merged.droppedEdges).toEqual(["ax"]);
        expect(merged.content.nodes.map((node) => node.id)).toEqual(["a", "b", "c", "g", "m"]);
    });

    it("does not call a save that only repeats the stored graph a change", () => {
        expect(mergePatch(stored(), { putEdges: [{ id: "ab", source: "a", target: "b" }], removeEdges: ["unknown"] }, 1).changed).toBe(false);
    });
});

describe("replaceGraph", () => {
    it("gives a step its new rev only when its content changed", () => {
        const before = mergePatch(stored(), { putNodes: [step("a", { data: { label: "A1" }, rev: 0 })] }, 1).content;
        const incoming = {
            ...before,
            nodes: [step("a", { data: { label: "A1" }, position: { x: 9, y: 9 } }), step("b", { data: { label: "B1" } }), step("c", { rev: 77 })],
        };
        const replaced = replaceGraph(before, incoming, 2);

        expect(replaced.changed).toBe(true);
        expect(replaced.content.nodes.map((node) => [node.id, node.rev])).toEqual([
            ["a", 1],
            ["b", 2],
            ["c", undefined],
        ]);
    });

    it("keeps the revision when only the view moved", () => {
        const replaced = replaceGraph({ ...stored(), viewport: { x: 0, y: 0, zoom: 1 } }, { ...stored(), viewport: { x: 5, y: 5, zoom: 1 } }, 1);

        expect(replaced.changed).toBe(false);
        expect(replaced.viewportChanged).toBe(true);
    });
});

describe("withoutRevs", () => {
    it("leaves the steps as they are, with no rev", () => {
        expect(withoutRevs({ nodes: [step("a", { rev: 3 })] }).nodes).toEqual([step("a")]);
    });
});
