import { describe, expect, it } from "vitest";

import type { DomNode } from "./covers";
import { holdsField } from "./covers";
import type { Spot, SpotAccess } from "./spots";
import { describeSpot, findSpot } from "./spots";

const node = (localName: string, extra: Partial<DomNode> = {}): DomNode => {
    return { backendNodeId: 1, localName, ...extra };
};

/** A page whose place holds a frame element (node 7) of another site; node 9 is what is in it. */
const framed = (quad: number[]): SpotAccess => {
    return {
        cornerOf: async () => {
            return { x: quad[0] ?? 0, y: quad[1] ?? 0 };
        },
        documentsOf: async (process) => [
            process === undefined
                ? { id: "main", origin: "https://shop.example", parent: undefined }
                : { id: "inner", origin: "https://pay.example", parent: undefined },
        ],
        isProcess: (frame) => frame === "pay",
        send: async (method, parameters, process) => {
            const answers: Record<string, unknown> = {
                "DOM.describeNode": { node: process === undefined ? { frameId: "pay" } : {} },
                "DOM.getBoxModel": { model: { content: quad } },
                "DOM.getContentQuads": { quads: [[0, 0, 10, 0, 10, 10, 0, 10]] },
                "DOM.getNodeForLocation": { backendNodeId: process === undefined ? 7 : 9 },
                "Page.createIsolatedWorld": { executionContextId: 1 },
                "Page.getLayoutMetrics": { cssLayoutViewport: { pageX: 0, pageY: 0 } },
                "Runtime.callFunctionOn": { result: {} },
                "Runtime.evaluate": { result: { value: { height: 100, width: 200 } } },
            };

            return answers[method] ?? parameters;
        },
        worldOf: async () => async () => "object",
    };
};

describe("a place in a frame of another site", () => {
    it("is looked up inside a frame that stands upright and unscaled", async () => {
        const spot = await findSpot(framed([10, 20, 210, 20, 210, 120, 10, 120]), { x: 50, y: 60 });

        expect(spot).toMatchObject({ document: "inner", frameSite: "https://pay.example", node: 9, process: "pay" });
        expect(spot.box).toMatchObject({ x: 10, y: 20 });
    });

    it.each([
        ["turned", [210, 120, 10, 120, 10, 20, 210, 20]],
        ["scaled", [10, 20, 310, 20, 310, 170, 10, 170]],
    ])("takes a %s frame as the element, and names its site", async (_name, quad) => {
        const spot = await findSpot(framed(quad), { x: 50, y: 60 });

        expect(spot).toMatchObject({ document: "main", frameSite: "https://pay.example", node: 7, process: undefined });
    });
});

const SPOT: Spot = { box: { height: 10, width: 10, x: 0, y: 0 }, document: "main", node: 7, owners: [], process: undefined };

/** What the script in the page says, and the element as the protocol gives it with all it holds. */
const described = (facts: { isNamedFromOutside: boolean; isPrivate: boolean }, subtree: DomNode): SpotAccess => {
    return {
        ...framed([]),
        send: async (method, parameters) => {
            switch (method) {
                case "Accessibility.getPartialAXTree": {
                    return { nodes: [{ backendDOMNodeId: 1, name: { value: "Send to SecretTown" }, role: { value: "button" } }] };
                }
                case "DOM.describeNode": {
                    return { node: subtree };
                }
                default: {
                    const asksFacts = JSON.stringify(parameters).includes("this.facts");

                    return { result: { objectId: "o", value: asksFacts ? { classes: "", id: "", path: "", tag: "div", testId: "", text: "Send to", ...facts } : undefined } };
                }
            }
        },
    };
};

describe("the words of an element", () => {
    it("are left out for one that holds a field in a closed shadow root, which no script sees", async () => {
        const holder = node("div", { shadowRoots: [node("#document-fragment", { children: [node("input")], shadowRootType: "closed" })] });

        expect(holdsField(holder)).toBe(true);
        await expect(describeSpot(described({ isNamedFromOutside: false, isPrivate: false }, holder), SPOT)).resolves.toMatchObject({
            isPrivate: true,
            name: "",
            text: "",
        });
    });

    it("keep the text but no name when the name comes from elsewhere in the page", async () => {
        await expect(describeSpot(described({ isNamedFromOutside: true, isPrivate: false }, node("div")), SPOT)).resolves.toMatchObject({
            isPrivate: false,
            name: "",
            text: "Send to",
        });
    });
});
