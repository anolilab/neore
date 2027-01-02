import { describe, expect, it, vi } from "vitest";

import type { WorkflowContent, WorkflowNode, WorkflowPatch } from "../agent/validators";
import { mergePatch, replaceGraph, withoutRev, withoutRevs } from "./graph-patch";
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

describe("mergePatch: the view", () => {
    it("takes the view a save names, without counting it as a change of the graph", () => {
        const viewport = { x: 5, y: 6, zoom: 2 };
        const merged = mergePatch({ ...stored(), viewport: { x: 0, y: 0, zoom: 1 } }, { viewport }, 1);

        expect(merged.content.viewport).toEqual(viewport);
        expect(merged.changed).toBe(false);
        expect(merged.viewportChanged).toBe(true);
    });

    it("keeps the stored view when a save names none, or the same one", () => {
        const viewport = { x: 0, y: 0, zoom: 1 };
        const none = mergePatch({ ...stored(), viewport }, { putNodes: [step("a", { data: { label: "A2" }, rev: 0 })] }, 1);
        const same = mergePatch({ ...stored(), viewport }, { viewport: { ...viewport } }, 1);

        expect(none.content.viewport).toEqual(viewport);
        expect(none.viewportChanged).toBe(false);
        expect(same.viewportChanged).toBe(false);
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

describe("mergePatch: a save that is refused in part", () => {
    const group = (id: string, extra: Partial<WorkflowNode> = {}) => step(id, { type: "group", ...extra });
    const idsOf = (content: WorkflowContent) => content.nodes.map((node) => node.id);

    it("does not put a step into a group whose own put was refused", () => {
        // Another tab removed group `g`; this save, from before, renames it and puts `m` into it.
        const merged = mergePatch(stored(), { putNodes: [group("g", { rev: 0 }), step("m", { parentId: "g", position: { x: 50, y: 60 } })] }, 1);

        expect(merged.refused.map(({ id, reason }) => [id, reason])).toEqual([
            ["g", "removed"],
            ["m", "group"],
        ]);
        expect(idsOf(merged.content)).toEqual(["a", "b", "c"]);
    });

    it("settles a group before the steps put into it, also when groups are in groups", () => {
        const merged = mergePatch(
            stored(),
            {
                putNodes: [
                    step("m", { parentId: "inner" }),
                    group("inner", { parentId: "outer" }),
                    group("outer", { rev: 0 }),
                    step("k", { parentId: "free" }),
                    group("free"),
                ],
            },
            1,
        );

        expect(merged.refused.map(({ id, reason }) => [id, reason])).toEqual([
            ["outer", "removed"],
            ["inner", "group"],
            ["m", "group"],
        ]);
        expect(merged.content.nodes.filter((node) => node.parentId !== undefined).map((node) => [node.id, node.parentId])).toEqual([["k", "free"]]);
    });

    it("keeps the wires of a step whose removal was refused, and says so", () => {
        const edited = mergePatch(stored(), { putNodes: [step("b", { data: { label: "B1" }, rev: 0 })] }, 1).content;
        const merged = mergePatch(edited, { removeEdges: ["ab", "bc"], removeNodes: [{ id: "b", rev: 0 }] }, 2);

        expect(merged.refused.map(({ id, reason }) => [id, reason])).toEqual([["b", "changed"]]);
        expect(merged.content.edges.map((edge) => edge.id)).toEqual(["ab", "bc"]);
        expect(merged.keptEdges).toEqual(["ab", "bc"]);
        expect(merged.droppedEdges).toEqual([]);
    });

    it("still removes a wire that touches no step whose removal was refused", () => {
        const merged = mergePatch(stored(), { removeEdges: ["ab"] }, 1);

        expect(merged.content.edges.map((edge) => edge.id)).toEqual(["bc"]);
        expect(merged.keptEdges).toEqual([]);
    });

    it("refuses a group put into a group that is in it, so two saves cannot close a loop", () => {
        const base = { edges: [], nodes: [group("g1"), group("g2")] };
        const first = mergePatch(base, { putNodes: [group("g1", { parentId: "g2", rev: 0 })] }, 1);
        const second = mergePatch(first.content, { putNodes: [group("g2", { parentId: "g1", rev: 0 }), group("g3", { parentId: "g3" })] }, 2);

        expect(first.refused).toEqual([]);
        expect(second.refused.map(({ id, reason }) => [id, reason])).toEqual([
            ["g2", "group"],
            ["g3", "group"],
        ]);
        expect(second.content.nodes.map((node) => [node.id, node.parentId])).toEqual([
            ["g2", undefined],
            ["g1", "g2"],
        ]);
    });

    it("names a wire put twice in one save, and keeps the first", () => {
        const merged = mergePatch(
            stored(),
            {
                putEdges: [
                    { id: "ac", source: "a", target: "c" },
                    { id: "ac", source: "c", target: "a" },
                ],
            },
            1,
        );

        expect(merged.content.edges.filter((edge) => edge.id === "ac")).toEqual([{ id: "ac", source: "a", target: "c" }]);
        expect(merged.droppedEdges).toEqual(["ac"]);
    });
});

describe("mergePatch: answering with the saved graph", () => {
    const group = (id: string, extra: Partial<WorkflowNode> = {}) => step(id, { type: "group", ...extra });

    it("answers a refused step as it is in the graph that is saved, not as it was in the middle of the merge", () => {
        const base = { edges: [], nodes: [group("g", { position: { x: 100, y: 100 } }), step("b", { parentId: "g", position: { x: 1, y: 2 }, rev: 1 })] };
        const merged = mergePatch(base, { putNodes: [step("b", { data: { label: "B1" }, parentId: "g", rev: 0 })], removeNodes: [{ id: "g" }] }, 2);
        const saved = merged.content.nodes.find((node) => node.id === "b");

        expect(merged.refused.map(({ id, reason }) => [id, reason])).toEqual([["b", "changed"]]);
        expect(merged.refused[0]?.current).toEqual(saved);
        expect([saved?.parentId, at(saved), saved?.rev]).toEqual([undefined, { x: 101, y: 102 }, 2]);
    });

    it("puts a step into a group that is still there when the put of the group itself was refused", () => {
        const base = { edges: [], nodes: [group("g", { rev: 2 })] };
        const merged = mergePatch(
            base,
            { putNodes: [group("g", { data: { label: "renamed" }, rev: 0 }), step("m", { parentId: "g", position: { x: 50, y: 60 } })] },
            3,
        );
        const m = merged.content.nodes.find((node) => node.id === "m");

        expect(merged.refused.map(({ id, reason }) => [id, reason])).toEqual([["g", "changed"]]);
        expect([m?.parentId, at(m)]).toEqual(["g", { x: 50, y: 60 }]);
    });

    it("leaves members where they are drawn when a group is put as another kind of step", () => {
        const base = { edges: [], nodes: [group("g", { position: { x: 100, y: 100 } }), step("m", { parentId: "g", position: { x: 1, y: 2 }, rev: 1 })] };
        const merged = mergePatch(base, { putNodes: [step("g", { position: { x: 100, y: 100 }, rev: 0 })] }, 2);
        const m = merged.content.nodes.find((node) => node.id === "m");

        expect(merged.refused).toEqual([]);
        expect([m?.parentId, at(m), m?.rev]).toEqual([undefined, { x: 101, y: 102 }, 2]);
    });

    it("does the same for the members an older tab did not change when its graph has the group as another kind of step", () => {
        const base = { edges: [], nodes: [group("g", { position: { x: 100, y: 100 } }), step("m", { parentId: "g", position: { x: 1, y: 2 }, rev: 1 })] };
        const incoming = { edges: [], nodes: [step("g", { position: { x: 100, y: 100 } }), step("m", { parentId: "g", position: { x: 1, y: 2 } })] };
        const replaced = replaceGraph(base, incoming, 2);
        const m = replaced.content.nodes.find((node) => node.id === "m");

        expect([m?.parentId, at(m), m?.rev]).toEqual([undefined, { x: 101, y: 102 }, 2]);
    });

    it("names only the wires that are in the graph as kept, and none of them as dropped too", () => {
        const base = {
            edges: [
                { id: "ab", source: "a", target: "b" },
                { id: "bc", source: "b", target: "c" },
            ],
            nodes: [step("a"), step("b", { rev: 1 }), step("c")],
        };
        const merged = mergePatch(base, { removeEdges: ["ab", "bc"], removeNodes: [{ id: "a" }, { id: "b", rev: 0 }] }, 2);

        expect(merged.refused.map(({ id }) => id)).toEqual(["b"]);
        expect(merged.droppedEdges).toEqual(["ab"]);
        expect(merged.keptEdges).toEqual(["bc"]);
        expect(merged.content.edges.map((edge) => edge.id)).toEqual(["bc"]);
    });

    it("does not name a wire as kept when another with its id is named as dropped", () => {
        const twice = {
            edges: [
                { id: "ab", source: "a", target: "b" },
                { id: "ab", source: "a", target: "c" },
            ],
            nodes: [step("a"), step("b", { rev: 1 }), step("c")],
        };
        const merged = mergePatch(twice, { removeEdges: ["ab"], removeNodes: [{ id: "b", rev: 0 }] }, 2);

        expect(merged.droppedEdges).toEqual(["ab"]);
        expect(merged.keptEdges).toEqual([]);
    });
});

/** A small seeded generator, so a failure names a seed that runs again the same. */
const seeded = (seed: number) => {
    let state = seed;

    return () => {
        state = Math.trunc(state + 0x6d_2b_79_f5);

        let t = Math.imul(state ^ (state >>> 15), 1 | state);

        t ^= t + Math.imul(t ^ (t >>> 7), 61 | t);

        return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
    };
};

/** Where a step is on the canvas, not relative to its group. */
const absoluteOf = (id: string, nodes: ReadonlyMap<string, WorkflowNode>): string => {
    const node = nodes.get(id);
    const seen = new Set([id]);
    let { x, y } = node?.position ?? { x: 0, y: 0 };

    for (let parent = node?.parentId; parent !== undefined && !seen.has(parent); parent = nodes.get(parent)?.parentId) {
        const group = nodes.get(parent);

        if (group === undefined) {
            break;
        }

        seen.add(parent);
        x += group.position.x;
        y += group.position.y;
    }

    return `${String(x)},${String(y)}`;
};
const placeOf = (node: WorkflowNode | undefined) => JSON.stringify(node?.position);
const contentOf = (node: WorkflowNode | undefined) => JSON.stringify(node && withoutRev({ ...node, position: undefined }));

/** One save from a tab that sees the graph as it was some revisions ago: a few changes to what it sees. */
const patchFrom = (view: WorkflowContent, random: () => number, counter: { value: number }): WorkflowPatch => {
    const pick = <T>(items: T[]): T | undefined => items[Math.floor(random() * items.length)];
    const groups = view.nodes.filter((node) => node.type === "group");
    const patch: Required<Omit<WorkflowPatch, "viewport">> = { moveNodes: [], putEdges: [], putNodes: [], removeEdges: [], removeNodes: [] };
    const changes = 1 + Math.floor(random() * 4);

    for (let change = 0; change < changes; change += 1) {
        const held = pick(view.nodes);
        const kind = random();

        counter.value += 1;

        if (held === undefined) {
            continue;
        }

        const n = counter.value;

        if (kind < 0.05) {
            patch.putNodes.push({ ...held, rev: held.rev ?? 0, type: held.type === "group" ? "text" : "group" });
        } else if (kind < 0.3) {
            patch.putNodes.push({ ...held, data: { label: `edit ${String(n)}` }, rev: held.rev ?? 0 });
        } else if (kind < 0.45) {
            patch.putNodes.push({ ...held, parentId: pick(groups)?.id, position: { x: n, y: n }, rev: held.rev ?? 0 });
        } else if (kind < 0.6) {
            patch.putNodes.push(
                step(`x${String(n)}`, {
                    parentId: random() < 0.5 ? pick(groups)?.id : undefined,
                    position: { x: n, y: 1 },
                    type: random() < 0.2 ? "group" : "text",
                }),
            );
        } else if (kind < 0.75) {
            patch.moveNodes.push({ id: held.id, parentId: held.parentId, position: { x: n, y: n } });
        } else if (kind < 0.85) {
            patch.removeNodes.push({ id: held.id, rev: held.rev ?? 0 });
        } else if (kind < 0.95) {
            patch.putEdges.push({ id: `w${String(n)}`, source: held.id, target: pick(view.nodes)?.id ?? held.id });
        } else {
            patch.removeEdges.push(pick(view.edges)?.id ?? "none");
        }
    }

    return patch;
};

/** What a merge of `patch` into `graph` owes, whatever was refused: a graph that is still one, and only what the save names changed. */
const failuresOf = (graph: WorkflowContent, patch: Required<WorkflowPatch>, merged: ReturnType<typeof mergePatch>): string[] => {
    const failures: string[] = [];
    const refusedIds = new Set(merged.refused.map((refusal) => refusal.id));
    const before = new Map(graph.nodes.map((node) => [node.id, node] as const));
    const after = new Map(merged.content.nodes.map((node) => [node.id, node] as const));
    const names = (changes: { id: string }[]) => changes.map((change) => change.id);
    const named = new Set([...names(patch.putNodes), ...names(patch.moveNodes), ...names(patch.removeNodes)]);
    const removedNow = new Set(names(patch.removeNodes).filter((id) => !refusedIds.has(id) && !names(patch.putNodes).includes(id)));
    const once = (id: string, list: { id: string }[]) => names(list).filter((other) => other === id).length === 1;
    const fail = (message: string): void => {
        failures.push(message);
    };

    if (after.size !== merged.content.nodes.length) {
        fail("two steps share an id");
    }

    merged.content.nodes.forEach((node, index) => {
        const parent = node.parentId === undefined ? undefined : merged.content.nodes.findIndex((candidate) => candidate.id === node.parentId);

        if (parent !== undefined && !(parent >= 0 && parent < index && merged.content.nodes[parent]?.type === "group")) {
            fail(`parent of ${node.id}`);
        }
    });

    if (merged.content.edges.some((edge) => !after.has(edge.source) || !after.has(edge.target))) {
        fail("a wire joins a step that is gone");
    }

    const nameAbove = (id: string): boolean => {
        const seen = new Set<string>();

        for (let above = before.get(id)?.parentId; above !== undefined && !seen.has(above); above = before.get(above)?.parentId) {
            if (named.has(above)) {
                return true;
            }

            seen.add(above);
        }

        return false;
    };

    // A step the save does not name, under no group it names, is as it was and where it was drawn, whatever became of its group.
    for (const [id, node] of before) {
        if (named.has(id) || nameAbove(id)) {
            continue;
        }

        const kept = after.get(id);

        if (
            kept === undefined ||
            contentOf({ ...kept, parentId: undefined }) !== contentOf({ ...node, parentId: undefined }) ||
            absoluteOf(id, after) !== absoluteOf(id, before)
        ) {
            fail(`${id} was not named and changed`);
        }
    }

    for (const refusal of merged.refused) {
        if (refusal.current !== null && JSON.stringify(refusal.current) !== JSON.stringify(after.get(refusal.id))) {
            fail(`${refusal.id} is answered as it was in the middle of the merge`);
        }
    }

    for (const id of merged.keptEdges) {
        if (merged.content.edges.every((edge) => edge.id !== id) || merged.droppedEdges.includes(id)) {
            fail(`wire ${id} is named as kept and is not, or is named as dropped too`);
        }
    }

    for (const put of patch.putNodes) {
        const settled = !refusedIds.has(put.id) && once(put.id, patch.putNodes) && !removedNow.has(put.id);
        const parentKept = put.parentId === undefined || (!removedNow.has(put.parentId) && after.get(put.parentId)?.type === "group");

        if (settled && parentKept && !names(patch.moveNodes).includes(put.id) && contentOf(after.get(put.id)) !== contentOf(withoutRev(put))) {
            fail(`put ${put.id} is not stored as sent`);
        }
    }

    for (const move of patch.moveNodes) {
        const alone = once(move.id, patch.moveNodes) && !names(patch.putNodes).includes(move.id) && !removedNow.has(move.id);

        if (
            alone &&
            !refusedIds.has(move.id) &&
            before.has(move.id) &&
            (move.parentId === undefined || after.get(move.parentId)?.type === "group") &&
            placeOf(after.get(move.id)) !== JSON.stringify(move.position)
        ) {
            fail(`move ${move.id} is not stored as sent`);
        }
    }

    for (const { id } of patch.removeNodes) {
        if (!refusedIds.has(id) && !names(patch.putNodes).includes(id) && after.has(id)) {
            fail(`${id} was removed and is still there`);
        }
    }

    for (const edge of patch.putEdges) {
        if (merged.content.edges.every((candidate) => candidate.id !== edge.id) && !merged.droppedEdges.includes(edge.id)) {
            fail(`wire ${edge.id} is neither stored nor named as dropped`);
        }
    }

    for (const id of patch.removeEdges) {
        if (merged.content.edges.some((edge) => edge.id === id) && !merged.keptEdges.includes(id)) {
            fail(`wire ${id} was removed and is still there without being named`);
        }
    }

    return failures;
};

describe("mergePatch: saves from tabs that are some revisions behind", () => {
    it("keeps what it did not touch where it was, and stores what it reports taken as sent, over many seeded sequences", () => {
        const found: string[] = [];

        for (let seed = 1; seed <= 300; seed += 1) {
            const random = seeded(seed);
            const counter = { value: 0 };
            let graph: WorkflowContent = {
                edges: [{ id: "w0", source: "n0", target: "n1" }],
                nodes: [step("g0", { type: "group" }), step("n0"), step("n1", { parentId: "g0" }), step("n2"), step("g1", { type: "group" })],
            };
            const history = [graph];

            for (let revision = 1; revision <= 25; revision += 1) {
                const view = history[Math.max(0, history.length - 1 - Math.floor(random() * 4))] as WorkflowContent;
                const patch = patchFrom(view, random, counter) as Required<WorkflowPatch>;
                const merged = mergePatch(graph, patch, revision);

                found.push(...failuresOf(graph, patch, merged).map((failure) => `seed ${String(seed)}, save ${String(revision)}: ${failure}`));
                graph = merged.content;
                history.push(graph);
            }
        }

        expect(found.slice(0, 5)).toEqual([]);
    });
});
