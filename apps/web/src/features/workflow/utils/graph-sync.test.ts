/* eslint-disable unicorn/max-nested-calls -- two versions of one step are read against the stored one, and the conflicts counted in the same line */
import { describe, expect, it, vi } from "vitest";

import type { Base, SavedNode } from "./graph-sync";
import { acknowledge, baseOf, diffGraphs, firstChunk, isEmptyPatch, MAX_ITEMS, outOfGroup, reconcile } from "./graph-sync";
import { step, wire } from "./sync-test-kit";

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray) => {
            return { id: strings.join("") };
        },
    };
});

const at = (node: SavedNode, x: number, y = 0): SavedNode => {
    return { ...node, position: { x, y } };
};
const said = (node: SavedNode, label: string): SavedNode => {
    return { ...node, data: { label } };
};
const withRev = (node: SavedNode, rev: number): SavedNode => {
    return { ...node, rev };
};

const base = (nodes: SavedNode[], edges = [] as ReturnType<typeof wire>[], revision = 1): Base => baseOf({ edges, nodes }, revision);

describe("what the canvas has that the server has not", () => {
    const stored = base([withRev(step("a", "A"), 3), withRev(step("b", "B"), 0), step("c", "C")], [wire("w", "a", "b")], 4);

    it("is nothing for a graph as loaded, whatever the order of its keys", () => {
        const same = stored.nodes.map((node) => Object.fromEntries(Object.entries(node).toReversed()) as SavedNode);

        expect(isEmptyPatch(diffGraphs(stored, { edges: [{ target: "b", source: "a", id: "w", sourceHandle: null }], nodes: same }))).toBe(true);
    });

    it("puts a changed step with the rev it started from (0 for none), moves a moved one, and leaves the rest", () => {
        const patch = diffGraphs(stored, { edges: stored.edges, nodes: [said(stored.nodes[0]!, "A2"), at(stored.nodes[1]!, 9), stored.nodes[2]!] });

        expect(patch.putNodes).toEqual([expect.objectContaining({ id: "a", rev: 3 })]);
        expect(patch.moveNodes).toEqual([{ id: "b", position: { x: 9, y: 0 } }]);
        expect(patch.removeNodes).toBeUndefined();
    });

    it("sends both the put and the move for a step changed and moved in the same group, and only the put when it changes group", () => {
        const grouped = base([step("g", "G", { type: "group" }), step("a", "A", { parentId: "g", rev: 2 })]);
        const both = diffGraphs(grouped, { edges: [], nodes: [grouped.nodes[0]!, at({ ...said(grouped.nodes[1]!, "A2") }, 5)] });
        const regrouped = diffGraphs(grouped, { edges: [], nodes: [grouped.nodes[0]!, at({ ...grouped.nodes[1]!, parentId: undefined }, 5)] });

        expect(both.putNodes).toHaveLength(1);
        expect(both.moveNodes).toEqual([{ id: "a", parentId: "g", position: { x: 5, y: 0 } }]);
        expect(regrouped.putNodes).toEqual([expect.objectContaining({ id: "a", rev: 2 })]);
        expect(regrouped.moveNodes).toBeUndefined();
    });

    it("sends a new step without a rev, a removed one with its rev, and puts groups before their members", () => {
        const patch = diffGraphs(stored, {
            edges: [],
            nodes: [step("m", "M", { parentId: "g" }), step("g", "G", { type: "group" }), stored.nodes[1]!, stored.nodes[2]!],
        });

        expect(patch.putNodes?.map((node) => node.id)).toEqual(["g", "m"]);
        expect(patch.putNodes?.[0]).not.toHaveProperty("rev");
        expect(patch.removeNodes).toEqual([{ id: "a", rev: 3 }]);
        expect(patch.removeEdges).toEqual(["w"]);
    });

    it("leaves out a wire to a step that is not on the canvas: it is not drawn, and the server would drop it at every try", () => {
        const patch = diffGraphs(stored, { edges: [...stored.edges, wire("w3", "a", "gone")], nodes: stored.nodes });

        expect(patch.putEdges).toBeUndefined();
    });

    it("leaves out a step that waits for a choice, and the wires to it", () => {
        const patch = diffGraphs(
            stored,
            { edges: [wire("w2", "b", "c")], nodes: [said(stored.nodes[0]!, "A2"), stored.nodes[1]!, said(stored.nodes[2]!, "C2")] },
            new Set(["c"]),
        );

        expect(patch.putNodes?.map((node) => node.id)).toEqual(["a"]);
        expect(patch.putEdges).toBeUndefined();
    });
});

describe("the first part of a save", () => {
    it("holds at most a thousand changes of a kind, and the wires only whose steps are there", () => {
        const empty = base([step("a", "A")]);
        const nodes = Array.from({ length: MAX_ITEMS + 5 }, (_unused, index) => step(`n${String(index)}`, "N"));
        const chunk = firstChunk({ putEdges: [wire("ok", "a", "n0"), wire("late", "a", `n${String(MAX_ITEMS + 2)}`)], putNodes: nodes }, empty);

        expect(chunk.putNodes).toHaveLength(MAX_ITEMS);
        expect(chunk.putEdges?.map((edge) => edge.id)).toEqual(["ok"]);
    });
});

describe("an arrival", () => {
    const stored = base([withRev(step("a", "A"), 1), withRev(step("b", "B"), 1), withRev(step("c", "C"), 1)], [wire("w", "a", "b")], 1);
    const arrival = (nodes: SavedNode[], edges = stored.edges, revision = 2) => {
        return { edges, nodes, revision };
    };

    it("is taken over for a step not changed here, and a move made here stays", () => {
        const local = { edges: stored.edges, nodes: [at(stored.nodes[0]!, 7), stored.nodes[1]!, stored.nodes[2]!] };
        const changed = withRev(said(stored.nodes[0]!, "A2"), 2);
        const merged = reconcile(stored, local, arrival([changed, stored.nodes[1]!, stored.nodes[2]!]));

        expect(merged.changes.nodes).toEqual([expect.objectContaining({ data: { label: "A2" }, id: "a", position: { x: 7, y: 0 } })]);
        expect(merged.conflicts.size).toBe(0);
        expect(merged.base.revision).toBe(2);
    });

    it("is a conflict for a step changed in both places, and nothing for the same change made twice", () => {
        const local = { edges: stored.edges, nodes: [said(stored.nodes[0]!, "mine"), said(stored.nodes[1]!, "same"), stored.nodes[2]!] };
        const theirs = withRev(said(stored.nodes[0]!, "theirs"), 2);
        const same = withRev(said(stored.nodes[1]!, "same"), 2);
        const merged = reconcile(stored, local, arrival([theirs, same, stored.nodes[2]!]));

        expect([...merged.conflicts.keys()]).toEqual(["a"]);
        expect(merged.changes.nodes).toEqual([]);
    });

    it("drops a step removed there and not changed here, with its wires, and asks when it was changed here", () => {
        const untouched = reconcile(stored, { edges: stored.edges, nodes: stored.nodes }, arrival([stored.nodes[0]!, stored.nodes[2]!], []));
        const changed = reconcile(
            stored,
            { edges: stored.edges, nodes: [stored.nodes[0]!, said(stored.nodes[1]!, "mine"), stored.nodes[2]!] },
            arrival([stored.nodes[0]!, stored.nodes[2]!], []),
        );

        expect(untouched.changes.removeNodeIds).toEqual(["b"]);
        expect(untouched.changes.removeEdgeIds).toEqual(["w"]);
        expect(changed.conflicts.get("b")).toMatchObject({ kind: "edited", theirs: null });
    });

    it("does not take a newer signature of a link for a change, and is no arrival at all when the revision is the same", () => {
        const resigned = stored.nodes.map((node) => {
            return { ...node, data: { ...(node.data as object), imageUrl: "https://signed/2" } };
        });
        const merged = reconcile(stored, { edges: stored.edges, nodes: stored.nodes }, arrival(resigned, stored.edges, 1));

        expect(merged.changes.nodes).toEqual([]);
        expect(merged.base.nodes).toEqual(stored.nodes);
    });

    it("takes a graph read anew by its revs, not by its content: a link signed anew is no change, and a step with another rev is", () => {
        const resigned = stored.nodes.map((node) => {
            return { ...node, data: { ...(node.data as object), imageUrl: "https://signed/2" } };
        });
        const same = reconcile(stored, { edges: stored.edges, nodes: stored.nodes }, arrival(resigned, stored.edges, 0), new Map(), true);
        const local = { edges: stored.edges, nodes: stored.nodes };
        const bumped = arrival([withRev(said(stored.nodes[0]!, "A2"), 5), stored.nodes[1]!, stored.nodes[2]!], stored.edges, 0);
        const newer = reconcile(stored, local, bumped, new Map(), true);
        const lowered = arrival([withRev(said(stored.nodes[0]!, "A0"), 0), stored.nodes[1]!, stored.nodes[2]!], stored.edges, 0);
        const older = reconcile(stored, local, lowered, new Map(), true);

        expect(same.changes.nodes).toEqual([]);
        expect(newer.changes.nodes.map((node) => node.id)).toEqual(["a"]);
        expect(older.changes.nodes.map((node) => node.id)).toEqual(["a"]);
        expect(newer.base.revision).toBe(0);
    });
});

describe("an arrival that removes what this tab changed", () => {
    const grouped = base(
        [
            withRev(step("g", "G", { position: { x: 1000, y: 500 }, type: "group" }), 1),
            withRev(step("m", "M", { parentId: "g", position: { x: 20, y: 30 } }), 1),
            withRev(step("x", "X"), 1),
        ],
        [wire("w", "m", "x")],
        1,
    );

    it("keeps the wires of a step that stays on the canvas as a conflict, so 'keep mine' sends them again", () => {
        const local = { edges: grouped.edges, nodes: [grouped.nodes[0]!, said(grouped.nodes[1]!, "mine"), grouped.nodes[2]!] };
        const merged = reconcile(grouped, local, { edges: [], nodes: [grouped.nodes[0]!, grouped.nodes[2]!], revision: 2 });

        expect(merged.conflicts.get("m")).toMatchObject({ kind: "edited", theirs: null });
        expect(merged.changes.removeEdgeIds).toEqual([]);

        const later = diffGraphs(merged.base, local);

        expect(later.putEdges?.map((edge) => edge.id)).toEqual(["w"]);
    });

    it("draws a member of a group that is removed elsewhere where it is drawn, before the group leaves the canvas", () => {
        const local = { edges: [], nodes: [grouped.nodes[0]!, said(grouped.nodes[1]!, "mine"), grouped.nodes[2]!] };
        const theirs = withRev({ ...step("m", "M"), position: { x: 1020, y: 530 } }, 2);
        const merged = reconcile(grouped, local, { edges: [], nodes: [theirs, grouped.nodes[2]!], revision: 2 });

        expect(merged.conflicts.get("m")).toMatchObject({ kind: "edited" });
        expect(merged.changes.removeNodeIds).toEqual(["g"]);
        expect(merged.changes.nodes).toEqual([expect.objectContaining({ data: { label: "mine" }, id: "m", position: { x: 1020, y: 530 } })]);
        expect(merged.changes.nodes[0]).not.toHaveProperty("parentId");
    });
});

describe("a step this tab sent that comes back newly signed", () => {
    const signed = (label: string, signature: string): SavedNode =>
        step("a", label, { data: { imageUrl: `https://files.example/storage/k?exp=1900000001&method=GET&bucket=b&sig=${signature}`, label } });

    it("is not a conflict with oneself: the same step differing only in the signature of its links is the same step", () => {
        const stored = base([withRev(signed("A", "1"), 1)], [], 1);
        const mine = signed("A2", "1");
        const echoed = withRev(signed("A2", "2"), 2);
        const merged = reconcile(stored, { edges: [], nodes: [mine] }, { edges: [], nodes: [echoed], revision: 2 });

        expect(merged.conflicts.size).toBe(0);
    });

    it("is a conflict when two different texts start with the same address: only the signature of a stored file's link is left out", () => {
        const text = (content: string): SavedNode => step("a", "A", { data: { content, label: "A" } });
        const stored = base([withRev(text("https://example.com/page?topic=one"), 1)], [], 1);
        const merged = reconcile(
            stored,
            { edges: [], nodes: [text("https://example.com/page?topic=mine")] },
            { edges: [], nodes: [withRev(text("https://example.com/page?topic=theirs"), 2)], revision: 2 },
        );

        expect(merged.conflicts.get("a")?.kind).toBe("edited");
    });

    it("keeps the other parameters of a stored file's link, and reads a link in a field that holds one as a link only", () => {
        const file = (url: string): SavedNode => step("a", "A", { data: { imageUrl: url, label: "A" } });
        const signature = "exp=1900000001&method=GET&bucket=b&sig=";
        const stored = base([withRev(file(`https://files.example/k?page=1&${signature}1`), 1)], [], 1);

        expect(
            reconcile(
                stored,
                { edges: [], nodes: [file(`https://files.example/k?page=2&${signature}1`)] },
                { edges: [], nodes: [withRev(file(`https://files.example/k?page=3&${signature}2`), 2)], revision: 2 },
            ).conflicts.size,
        ).toBe(1);
        expect(
            reconcile(
                stored,
                { edges: [], nodes: [file(`https://files.example/k?page=2&${signature}1`)] },
                { edges: [], nodes: [withRev(file(`https://files.example/k?page=2&${signature}2`), 2)], revision: 2 },
            ).conflicts.size,
        ).toBe(0);
    });

    it("is still a conflict when the step differs in more than a signature", () => {
        const stored = base([withRev(signed("A", "1"), 1)], [], 1);
        const merged = reconcile(stored, { edges: [], nodes: [signed("A2", "1")] }, { edges: [], nodes: [withRev(signed("A3", "2"), 2)], revision: 2 });

        expect(merged.conflicts.size).toBe(1);
    });
});

describe("the answer to a save", () => {
    const stored = base([withRev(step("a", "A"), 1), withRev(step("b", "B"), 1)], [wire("w", "a", "b")], 1);

    it("puts what the server took into the base at the revision it answered with", () => {
        const sent = { putNodes: [{ ...said(stored.nodes[0]!, "A2"), rev: 1 }] };
        const acked = acknowledge(
            stored,
            sent,
            { droppedEdges: [], keptEdges: [], refused: [], revision: 2, status: "merged" },
            { edges: stored.edges, nodes: [said(stored.nodes[0]!, "A2"), stored.nodes[1]!] },
        );

        expect(acked.base.nodes[0]).toMatchObject({ data: { label: "A2" }, rev: 2 });
        expect(acked.base.revision).toBe(2);
        expect(acked.conflicts.size).toBe(0);
    });

    it("turns a refusal into a conflict with the step as it stands, and takes a refused move over without a question", () => {
        const theirs = withRev(said(stored.nodes[0]!, "theirs"), 2);
        const regrouped = withRev(step("b", "B", { parentId: "g" }), 2);
        const sent = { moveNodes: [{ id: "b", position: { x: 4, y: 4 } }], putNodes: [{ ...said(stored.nodes[0]!, "mine"), rev: 1 }] };
        const acked = acknowledge(
            stored,
            sent,
            {
                droppedEdges: [],
                keptEdges: [],
                refused: [
                    { current: theirs, id: "a", reason: "changed" },
                    { current: regrouped, id: "b", reason: "changed" },
                ],
                revision: 2,
                status: "merged",
            },
            { edges: stored.edges, nodes: [said(stored.nodes[0]!, "mine"), at(stored.nodes[1]!, 4, 4)] },
        );

        expect([...acked.conflicts.keys()]).toEqual(["a"]);
        expect(acked.changes.nodes.map((node) => node.id)).toEqual(["b"]);
    });

    it("shows a step again that this tab removed when the server kept it, with the wires it kept", () => {
        const theirs = withRev(said(stored.nodes[1]!, "theirs"), 2);
        const acked = acknowledge(
            stored,
            { removeEdges: ["w"], removeNodes: [{ id: "b", rev: 1 }] },
            { droppedEdges: [], keptEdges: ["w"], refused: [{ current: theirs, id: "b", reason: "changed" }], revision: 2, status: "merged" },
            { edges: [], nodes: [stored.nodes[0]!] },
        );

        expect(acked.conflicts.get("b")).toMatchObject({ kind: "removed" });
        expect(acked.changes.nodes.map((node) => node.id)).toEqual(["b"]);
        expect(acked.changes.edges.map((edge) => edge.id)).toEqual(["w"]);
    });

    it("makes a step put into a group that is gone a conflict of its own", () => {
        const acked = acknowledge(
            stored,
            { putNodes: [{ ...step("a", "A", { parentId: "gone" }), rev: 1 }] },
            { droppedEdges: [], keptEdges: [], refused: [{ current: stored.nodes[0]!, id: "a", reason: "group" }], revision: 1, status: "merged" },
            { edges: stored.edges, nodes: [step("a", "A", { parentId: "gone" }), stored.nodes[1]!] },
        );

        expect(acked.conflicts.get("a")).toMatchObject({ kind: "group" });
    });

    it("does not put again a wire the server dropped until something arrives, and then does when both its steps are there", () => {
        const sent = { putEdges: [wire("w2", "a", "c")] };
        const canvas = { edges: [...stored.edges, wire("w2", "a", "c")], nodes: [...stored.nodes, withRev(step("c", "C"), 2)] };
        const acked = acknowledge(stored, sent, { droppedEdges: ["w2"], keptEdges: [], refused: [], revision: 1, status: "merged" }, canvas);

        // The server does not have it, so the base does not either; but it is not sent again at once.
        expect(acked.base.edges.map((edge) => edge.id)).not.toContain("w2");
        expect(diffGraphs(acked.base, canvas).putEdges).toBeUndefined();

        // What arrives next has the step back: the wire is missing there, and goes again.
        const arrived = reconcile(acked.base, canvas, { edges: stored.edges, nodes: [...stored.nodes, withRev(step("c", "C"), 2)], revision: 2 });

        expect(diffGraphs(arrived.base, canvas).putEdges?.map((edge) => edge.id)).toEqual(["w2"]);
    });

    it("does not stamp the new revision on a member of a group the save removed: the server drew it out of the group with the text the other tab gave it", () => {
        const group = step("g", "Group", { position: { x: 100, y: 50 }, type: "group" });
        const member = step("m", "stale", { parentId: "g", position: { x: 10, y: 5 } });
        const known = base([withRev(group, 1), withRev(member, 1)], [], 1);
        const canvas = { edges: [], nodes: [step("m", "stale", { position: { x: 110, y: 55 } })] };
        const acked = acknowledge(
            known,
            { removeNodes: [{ id: "g", rev: 1 }] },
            { droppedEdges: [], keptEdges: [], refused: [], revision: 3, status: "merged" },
            canvas,
        );

        // The member stays as this tab knew it: what the server now has of it arrives, is newer, and is merged or asked about like any other.
        expect(acked.base.nodes.find((node) => node.id === "m")).toMatchObject({ data: { label: "stale" }, rev: 1 });

        const arrived = reconcile(acked.base, canvas, {
            edges: [],
            nodes: [withRev(step("m", "edited elsewhere", { position: { x: 110, y: 55 } }), 3)],
            revision: 3,
        });

        expect(arrived.conflicts.get("m")?.kind).toBe("edited");
    });

    it("can draw a step out of a group where it is drawn", () => {
        const group = step("g", "G", { position: { x: 100, y: 50 }, type: "group" });
        const member = step("m", "M", { parentId: "g", position: { x: 10, y: 5 } });

        expect(outOfGroup(member, [group, member])).toEqual(step("m", "M", { position: { x: 110, y: 55 } }));
    });
});
