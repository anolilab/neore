import { describe, expect, it, vi } from "vitest";

import type { PageAccess } from "./covers";
import { findCovers } from "./covers";

interface Node {
    [key: string]: unknown;
    backendNodeId: number;
}

const input = (backendNodeId: number, attributes: string[] = []): Node => {
    return { attributes, backendNodeId, localName: "input" };
};
const holding = (backendNodeId: number, ...children: Node[]): Node => {
    return { backendNodeId, children, localName: "div" };
};
/** Where each node is drawn: ten dots down for each number, unless the test says otherwise. */
const placeOf = (node: number) => {
    return { height: 5, width: 50, x: 0, y: node * 10 };
};

const access = (documents: Record<string, Node>, over: { document?: object; places?: (node: number) => unknown; quad?: number[] } = {}): PageAccess => {
    return {
        onEach: async (_place, script, nodes) =>
            await nodes.map((node) => {
                    if (script.includes("designMode")) {
                        return { height: 100, isEditable: false, width: 200, ...over.document };
                    }

                    return script.includes("paddingLeft") ? { x: 300, y: 400 } : (over.places?.(node) ?? [placeOf(node)]);
                }),
        processes: new Set(Object.keys(documents).filter((process) => process !== "")),
        rootOf: async (process) => await (process ?? "main"),
        send: async (method, _parameters, process) => {
            await Promise.resolve();

            switch (method) {
                case "DOM.getBoxModel": {
                    return { model: { content: over.quad ?? [300, 400, 500, 400, 500, 500, 300, 500] } };
                }
                case "DOM.getDocument": {
                    return { root: documents[process ?? ""] };
                }
                default: {
                    return { nodes: 100 };
                }
            }
        },
    };
};
const all = () => true;

describe("what a picture of a page must not show", () => {
    it("is looked for in the document, through closed shadow roots, by a rule that knows the field and its process", async () => {
        const rule = vi.fn(({ node }: { node: number }) => node !== 2);
        const root = holding(1, input(2), input(3, ["type", "submit"]), {
            backendNodeId: 4,
            localName: "x-field",
            shadowRoots: [{ ...holding(5, input(6, ["TYPE", "password"])), shadowRootType: "closed" }, { ...holding(7, input(8)), shadowRootType: "user-agent" }],
        });

        await expect(findCovers(access({ "": root }), rule)).resolves.toEqual([placeOf(6)]);
        expect(rule.mock.calls.map(([field]) => field)).toEqual([
            { attributes: ["TYPE", "password"], kind: "input", node: 6, process: undefined },
            { attributes: [], kind: "input", node: 2, process: undefined },
        ]);
    });

    it("covers an editor with all of its text, and what lies in it on its own", async () => {
        const editor = { ...holding(2, input(3)), attributes: ["contenteditable", ""] };
        const places = (node: number) => (node === 2 ? [placeOf(2), { height: 5.5, width: 900.2, x: 0.7, y: 21.9 }] : [placeOf(node)]);

        await expect(findCovers(access({ "": holding(1, editor) }, { places }), all)).resolves.toEqual([placeOf(2), { height: 6, width: 901, x: 0, y: 21 }, placeOf(3)]);
    });

    it("covers the whole of a document that can be written in as one", async () => {
        const root = holding(1, { ...holding(2, holding(3)), localName: "body" });

        await expect(findCovers(access({ "": root }, { document: { isEditable: true } }), all)).resolves.toEqual([placeOf(2)]);
        await expect(findCovers(access({ "": root }, { document: { isEditable: true } }), () => false)).resolves.toEqual([]);
    });

    it("looks at what stands in an object as well, which is drawn when the object is not", async () => {
        const root = holding(1, { ...holding(2, input(3)), contentDocument: holding(4), frameId: "f", localName: "object" });

        await expect(findCovers(access({ "": root }), all)).resolves.toEqual([placeOf(3)]);
    });

    const framed = { "": holding(1, { backendNodeId: 2, contentDocument: holding(3, input(4)), frameId: "f", localName: "iframe" }) };

    it("counts a place in a frame from where the frame's content begins", async () => {
        await expect(findCovers(access(framed), all)).resolves.toEqual([{ height: 5, width: 50, x: 300, y: 440 }]);
        // The same for one with a process of its own.
        await expect(findCovers(access({ "": holding(1, { backendNodeId: 2, frameId: "f", localName: "iframe" }), f: holding(1, input(4)) }), all)).resolves.toEqual([
            { height: 5, width: 50, x: 300, y: 440 },
        ]);
    });

    it.each([
        ["is scaled", { document: { height: 60, width: 120 } }],
        ["is turned upside down", { quad: [500, 500, 300, 500, 300, 400, 500, 400] }],
        ["is mirrored", { quad: [500, 400, 300, 400, 300, 500, 500, 500] }],
    ])("covers a frame whole that %s", async (_name, over) => {
        await expect(findCovers(access(framed, over), all)).resolves.toEqual([placeOf(2)]);
        // With nothing to cover in it, it stays.
        await expect(findCovers(access(framed, over), () => false)).resolves.toEqual([]);
    });

    it("covers a frame whole that cannot be looked into, but not one that is not drawn", async () => {
        const closed = { "": holding(1, { backendNodeId: 2, frameId: "gone", localName: "iframe" }, { backendNodeId: 3, localName: "embed" }) };

        await expect(findCovers(access(closed), () => false)).resolves.toEqual([placeOf(2), placeOf(3)]);
        await expect(findCovers(access(closed, { places: () => [] }), () => false)).resolves.toEqual([]);
    });

    it("gives up, so that there is no picture, when a page draws nothing or is too large", async () => {
        await expect(findCovers({ ...access({ "": holding(1, input(2)) }), onEach: async () => [null] }, all)).rejects.toThrow(TypeError);
        await expect(findCovers({ ...access({ "": holding(1) }), send: async () => await { nodes: 1_000_000 } }, all)).rejects.toThrow(RangeError);
    });
});
