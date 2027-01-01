import { describe, expect, it, vi } from "vitest";

import type { WorkflowContent, WorkflowNode } from "../agent/validators";
import { mergePatch, replaceGraph, withoutRevs } from "./graph-patch";
import { runGraphOf } from "./graph";
import { normalizeGroups } from "./group-shape";

vi.mock("./group-shape", async (importOriginal) => {
    const actual = await importOriginal<typeof import("./group-shape")>();

    return { ...actual, normalizeGroups: vi.fn(actual.normalizeGroups) };
});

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

const at = (node: WorkflowNode | undefined) => node?.position;

describe("mergePatch: where a step is", () => {
    it("keeps the place a step was moved to when another tab edits its text from the old place", () => {
        const moved = mergePatch(stored(), { moveNodes: [{ id: "a", position: { x: 5, y: 6 } }] }, 1);
        const edited = mergePatch(moved.content, { putNodes: [step("a", { data: { label: "A1" }, position: { x: 0, y: 0 }, rev: 0 })] }, 2);

        expect(edited.refused).toEqual([]);
        expect(label(edited.content.nodes[0])).toBe("A1");
        expect(at(edited.content.nodes[0])).toEqual({ x: 5, y: 6 });
    });

    it("counts a step put again, with the place it had then, as done", () => {
        const put = step("a", { data: { label: "A1" }, rev: 0 });
        const first = mergePatch(stored(), { putNodes: [put] }, 1);
        const moved = mergePatch(first.content, { moveNodes: [{ id: "a", position: { x: 5, y: 6 } }] }, 2);
        const again = mergePatch(moved.content, { putNodes: [put] }, 3);

        expect(again.refused).toEqual([]);
        expect(again.changed).toBe(false);
    });

    it("does not raise the rev of a step that is put only in another place", () => {
        const merged = mergePatch(stored(), { putNodes: [step("a", { position: { x: 9, y: 9 }, rev: 0 })] }, 1);

        expect(merged.changed).toBe(false);
        expect(at(merged.content.nodes[0])).toEqual({ x: 0, y: 0 });
    });

    it("takes the place of a step put into another group, which is relative to it", () => {
        const withGroup = { ...stored(), nodes: [step("g", { type: "group" }), ...stored().nodes] };
        const merged = mergePatch(withGroup, { putNodes: [step("a", { parentId: "g", position: { x: 7, y: 8 }, rev: 0 })] }, 1);
        const a = merged.content.nodes.find((node) => node.id === "a");

        expect([a?.parentId, at(a), a?.rev]).toEqual(["g", { x: 7, y: 8 }, 1]);
    });

    it("refuses a move made in the place of another parent, and takes one made under the parent it has", () => {
        const grouped = mergePatch(
            { ...stored(), nodes: [step("g", { type: "group" }), ...stored().nodes] },
            { putNodes: [step("a", { parentId: "g", rev: 0 })] },
            1,
        ).content;
        const stale = mergePatch(grouped, { moveNodes: [{ id: "a", position: { x: 50, y: 50 } }] }, 2);
        const right = mergePatch(grouped, { moveNodes: [{ id: "a", parentId: "g", position: { x: 50, y: 50 } }] }, 2);

        expect(stale.refused.map(({ id, reason }) => [id, reason])).toEqual([["a", "changed"]]);
        expect(at(stale.content.nodes.find((node) => node.id === "a"))).toEqual({ x: 0, y: 0 });
        expect(right.refused).toEqual([]);
        expect(at(right.content.nodes.find((node) => node.id === "a"))).toEqual({ x: 50, y: 50 });
    });

    it("keeps where members are on the canvas when their group is removed, also through a nested group", () => {
        const nodes = [
            step("outer", { position: { x: 100, y: 100 }, type: "group" }),
            step("inner", { parentId: "outer", position: { x: 10, y: 20 }, type: "group" }),
            step("m", { parentId: "inner", position: { x: 1, y: 2 } }),
            step("k", { parentId: "outer", position: { x: 5, y: 5 } }),
        ];
        const merged = mergePatch({ edges: [], nodes }, { removeNodes: [{ id: "inner" }, { id: "outer" }] }, 1);

        expect(merged.content.nodes.map((node) => [node.id, node.parentId, at(node), node.rev])).toEqual([
            ["m", undefined, { x: 111, y: 122 }, 1],
            ["k", undefined, { x: 105, y: 105 }, 1],
        ]);
    });

    it("keeps where a member another tab added is, when the group is removed in the same save", () => {
        const group = step("g", { position: { x: 100, y: 100 }, type: "group" });
        const merged = mergePatch(
            { edges: [], nodes: [group] },
            { putNodes: [step("m", { parentId: "g", position: { x: 3, y: 4 } })], removeNodes: [{ id: "g" }] },
            1,
        );

        expect(merged.content.nodes.map((node) => [node.id, node.parentId, at(node)])).toEqual([["m", undefined, { x: 103, y: 104 }]]);
    });

    it("refuses a step put into a group that is gone or is no group, and takes one listed before its new group", () => {
        const merged = mergePatch(
            stored(),
            { putNodes: [step("late", { parentId: "gone" }), step("odd", { parentId: "b" }), step("m", { parentId: "g" }), step("g", { type: "group" })] },
            1,
        );

        expect(merged.refused.map(({ id, reason }) => [id, reason])).toEqual([
            ["late", "group"],
            ["odd", "group"],
        ]);
        expect(merged.content.nodes.map((node) => [node.id, node.parentId])).toEqual([
            ["a", undefined],
            ["b", undefined],
            ["c", undefined],
            ["g", undefined],
            ["m", "g"],
        ]);
    });
});

describe("mergePatch: the graph as stored", () => {
    it("names a wire dropped because another with its id is stored, instead of collapsing it", () => {
        const twice = { ...stored(), edges: [...stored().edges, { id: "ab", source: "a", target: "c" }] };
        const merged = mergePatch(twice, {}, 1);

        expect(merged.droppedEdges).toEqual(["ab"]);
        expect(merged.content.edges.map((edge) => edge.id)).toEqual(["ab", "bc"]);
        expect(merged.changed).toBe(true);
    });

    it("stores a wire with no handle where the editor sent none", () => {
        const merged = mergePatch(stored(), { putEdges: [{ id: "ac", source: "a", sourceHandle: null, target: "c", targetHandle: null }] }, 1);

        expect(merged.content.edges.at(-1)).toEqual({ id: "ac", source: "a", target: "c" });
    });

    it("puts the groups in order once for a save, however many steps it puts", () => {
        vi.mocked(normalizeGroups).mockClear();

        const many = Array.from({ length: 300 }, (_, index) => step(`n${String(index)}`));

        mergePatch({ edges: [], nodes: many }, { putNodes: many.map((node) => step(node.id, { data: { label: "edited" }, rev: 0 })) }, 1);

        expect(normalizeGroups).toHaveBeenCalledTimes(1);
    });
});

describe("runGraphOf", () => {
    it("leaves the rev of a step out of the graph a run takes", () => {
        const { nodes } = runGraphOf({ edges: [], nodes: [step("a", { rev: 4 })] } as never);

        expect(nodes.map((node) => "rev" in node)).toEqual([false]);
    });
});
