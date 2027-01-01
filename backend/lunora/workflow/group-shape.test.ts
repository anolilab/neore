import { describe, expect, it } from "vitest";

import { cleanGroupFields, MAX_NODE_SIDE, MAX_PARENT_ID_LENGTH, normalizeGroups, withoutGroupFields } from "./group-shape";

const node = (id: string, type = "text", parentId?: unknown) => {
    return { id, type, ...(parentId !== undefined && { parentId }) };
};

describe("normalizeGroups", () => {
    it("puts every group before its members and keeps the rest in order", () => {
        const ordered = normalizeGroups([node("a", "text", "g"), node("x"), node("g", "group"), node("b", "text", "g"), node("y")]);

        expect(ordered.map((n) => n.id)).toEqual(["g", "a", "x", "b", "y"]);
    });

    it("puts a group inside a group after its parent", () => {
        const ordered = normalizeGroups([node("inner", "group", "outer"), node("a", "text", "inner"), node("outer", "group")]);

        expect(ordered.map((n) => n.id)).toEqual(["outer", "inner", "a"]);
        expect(ordered.map((n) => n.parentId)).toEqual([undefined, "outer", "inner"]);
    });

    it.each([
        ["names no node", node("a", "text", "nowhere")],
        ["is the node itself", node("a", "text", "a")],
        ["is a step that is no group", node("a", "text", "b")],
        ["is not text", node("a", "text", 7)],
    ])("drops a parent that %s", (_name, member) => {
        const ordered = normalizeGroups([member, node("b")]);

        expect(ordered.map((n) => n.id)).toEqual(["a", "b"]);
        expect(ordered[0]).not.toHaveProperty("parentId");
    });

    it("breaks a loop of parents once, and ends", () => {
        const ordered = normalizeGroups([node("g1", "group", "g2"), node("g2", "group", "g3"), node("g3", "group", "g1"), node("a", "text", "g1")]);

        expect(ordered).toHaveLength(4);
        expect(ordered.filter((n) => n.type === "group" && n.parentId !== undefined)).toHaveLength(2);
        expect(ordered.find((n) => n.id === "a")?.parentId).toBe("g1");

        const seen = new Set<string>();

        for (const n of ordered) {
            expect(n.parentId === undefined || seen.has(String(n.parentId))).toBe(true);
            seen.add(n.id);
        }
    });

    it("leaves nodes with the same id alone", () => {
        expect(normalizeGroups([node("a"), node("a")])).toHaveLength(2);
    });
});

describe("cleanGroupFields", () => {
    it("keeps a parent, a size and a style's width and height", () => {
        const kept = { height: 350, id: "g", parentId: "p", style: { height: 180, width: 760 }, width: 500 };

        expect(cleanGroupFields(kept)).toEqual(kept);
    });

    it("keeps only a style's width and height", () => {
        expect(cleanGroupFields({ id: "g", style: { background: "url(https://x.example/a)", width: 10 } })).toEqual({ id: "g", style: { width: 10 } });
    });

    it.each([
        ["a parent that is not text", { parentId: 7 }],
        ["a parent that is too long", { parentId: "p".repeat(MAX_PARENT_ID_LENGTH + 1) }],
        ["a width that is text", { width: "100px" }],
        ["a height that is not finite", { height: NaN }],
        ["a width past the limit", { width: MAX_NODE_SIDE + 1 }],
        ["a size that is negative", { height: -1 }],
        ["a style that is text", { style: "width: 10px" }],
        ["a style with no size", { style: { width: "10px" } }],
    ])("drops %s", (_name, fields) => {
        expect(cleanGroupFields({ id: "g", ...fields })).toEqual({ id: "g" });
    });
});

describe("withoutGroupFields", () => {
    it("leaves a step with what it runs on", () => {
        expect(withoutGroupFields({ data: { label: "a" }, height: 1, id: "a", parentId: "g", style: { width: 2 }, width: 3 })).toEqual({
            data: { label: "a" },
            id: "a",
        });
    });
});
