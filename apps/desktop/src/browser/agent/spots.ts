/**
 * What is at a place of a page, for a person who points at it (`pointing/`): the element, also in a frame of another site, where it is, and
 * what the page says about it. Read over the driver's protocol sessions; nothing is drawn, changed or sent as input.
 */
import type { Box, DomNode } from "./covers.js";
import { holdsField, isUpright } from "./covers.js";
import type { FrameDocument, Point } from "./driver.js";
import { CHANGED, DriverError } from "./driver-error.js";
import { DESCRIBE } from "./page-scripts.js";
import type { AxNode } from "./snapshot.js";

/** What a person pointed at, as the page's protocol knows it. */
export interface Spot {
    /** Where it is, as the whole page counts places. */
    box: Box;
    document: string;
    /** The site of the frame it is in, when that is not the page's. */
    frameSite?: string;
    node: number;
    /** The elements of the frames it was reached through, from the outside in. */
    owners: { node: number; process: string | undefined }[];
    process: string | undefined;
}

/** What the page says about an element: all of it the page's own text, and to be cleaned before it goes anywhere (`pointing/spot.ts`). */
export interface SpotFacts {
    classes: string;
    id: string;
    /** A field or an editable part, in one, holding one, or shown as dots: its name and text can hold what was filled in. */
    isPrivate: boolean;
    name: string;
    path: string;
    role: string;
    tag: string;
    testId: string;
    text: string;
}

/** The page's protocol, as far as a spot is read through it. A process is named by its frame; `undefined` is the page's own. */
export interface SpotAccess {
    /** Where a frame element's content begins. */
    cornerOf: (owner: { node: number; process: string | undefined }) => Promise<Point>;
    /** The documents one process holds, its own first. */
    documentsOf: (process: string | undefined) => Promise<FrameDocument[]>;
    /** Whether a frame has a process of its own. */
    isProcess: (frame: string) => boolean;
    send: (method: string, parameters: object, process: string | undefined) => Promise<unknown>;
    /** Finds nodes of a document as our scripts see them. */
    worldOf: (place: { document: string; process: string | undefined }) => Promise<(node: number) => Promise<string>>;
}

/**
 * The node at a point of a process's page, in the measure of what is seen of it. This one command counts from the top of the document, every
 * other from the top of what is seen of it. One rule for an agent's click (`driver.ts`) and for a person's pointing.
 */
export const nodeAt = async (access: Pick<SpotAccess, "send">, { x, y }: Point, process: string | undefined): Promise<{ backendNodeId: number; frameId?: string }> => {
    const { cssLayoutViewport: view } = (await access.send("Page.getLayoutMetrics", {}, process)) as { cssLayoutViewport: { pageX: number; pageY: number } };

    return (await access.send("DOM.getNodeForLocation", { x: Math.round(x + view.pageX), y: Math.round(y + view.pageY) }, process)) as {
        backendNodeId: number;
        frameId?: string;
    };
};

/** Frames of other sites are gone into this deep. */
const MAX_FRAMES = 5;

const boxOfQuads = (quads: number[][]): Box | undefined => {
    if (quads.length === 0) {
        return undefined;
    }

    const xs = quads.flatMap((quad) => [quad[0] ?? 0, quad[2] ?? 0, quad[4] ?? 0, quad[6] ?? 0]);
    const ys = quads.flatMap((quad) => [quad[1] ?? 0, quad[3] ?? 0, quad[5] ?? 0, quad[7] ?? 0]);
    const x = Math.min(...xs);
    const y = Math.min(...ys);

    return { height: Math.max(...ys) - y, width: Math.max(...xs) - x, x, y };
};

/** Where the element of a spot is now, as the whole page counts it: moved and gone both say the page changed. */
export const boxOfSpot = async (access: SpotAccess, { node, owners, process }: Pick<Spot, "node" | "owners" | "process">): Promise<Box> => {
    const { quads } = (await access.send("DOM.getContentQuads", { backendNodeId: node }, process)) as { quads: number[][] };
    const box = boxOfQuads(quads);

    if (box === undefined) {
        throw new DriverError("That element is not visible.");
    }

    let { x, y } = box;

    for (const owner of owners) {
        // eslint-disable-next-line no-await-in-loop -- one frame after the other
        const corner = await access.cornerOf(owner);

        x += corner.x;
        y += corner.y;
    }

    return { ...box, x, y };
};

/** The element a node is or is in, as the protocol numbers it. */
const elementOf = async (access: SpotAccess, node: number, place: { document: string; process: string | undefined }): Promise<number> => {
    const objectOf = await access.worldOf(place);
    const { result } = (await access.send(
        "Runtime.callFunctionOn",
        { functionDeclaration: "function () { return this.nodeType === 1 ? this : this.parentElement; }", objectId: await objectOf(node), returnByValue: false },
        place.process,
    )) as { result: { objectId?: string } };

    if (result.objectId === undefined) {
        return node;
    }

    const { node: found } = (await access.send("DOM.describeNode", { objectId: result.objectId }, place.process)) as { node: { backendNodeId: number } };

    return found.backendNodeId;
};

/** The frame an element holds, when that frame has a process of its own. */
const ownProcessFrameOf = async (access: SpotAccess, node: number, process: string | undefined): Promise<string | undefined> => {
    const { node: described } = (await access.send("DOM.describeNode", { backendNodeId: node }, process)) as { node: { frameId?: string } };

    return described.frameId !== undefined && access.isProcess(described.frameId) ? described.frameId : undefined;
};

/** The frame an element holds when its content lies as it is drawn: only then does a place say where it is in it. */
const frameAt = async (access: SpotAccess, node: number, process: string | undefined): Promise<{ corner: Point; frame: string } | undefined> => {
    try {
        const frame = await ownProcessFrameOf(access, node, process);

        if (frame === undefined) {
            return undefined;
        }

        const { model } = (await access.send("DOM.getBoxModel", { backendNodeId: node }, process)) as { model: { content: number[] } };
        const [document] = await access.documentsOf(frame);

        if (document === undefined) {
            return undefined;
        }

        const { executionContextId } = (await access.send("Page.createIsolatedWorld", { frameId: document.id }, frame)) as { executionContextId: number };
        const { result } = (await access.send(
            "Runtime.evaluate",
            { contextId: executionContextId, expression: "({ height: innerHeight, width: innerWidth })", returnByValue: true },
            frame,
        )) as { result: { value: { height: number; width: number } } };

        return isUpright(model.content, result.value) ? { corner: { x: model.content[0] ?? 0, y: model.content[1] ?? 0 }, frame } : undefined;
    } catch {
        // It went away.
        return undefined;
    }
};

/**
 * The element at a place of the page, in the page's own measure. A frame of another site that stands upright and unscaled is gone into; any other
 * is the element itself, and its site is named.
 */
export const findSpot = async (access: SpotAccess, point: Point): Promise<Spot> => {
    const [main] = await access.documentsOf(undefined);

    if (main === undefined) {
        throw new DriverError(CHANGED);
    }

    let at = point;
    const owners: Spot["owners"] = [];
    let process: string | undefined;

    for (let depth = 0; ; depth += 1) {
        // eslint-disable-next-line no-await-in-loop -- from the outside in
        const hit = await nodeAt(access, at, process);
        // eslint-disable-next-line no-await-in-loop -- as above
        const documents = await access.documentsOf(process);
        const document = documents.find(({ id }) => id === hit.frameId) ?? documents[0];

        if (document === undefined) {
            throw new DriverError(CHANGED);
        }

        const { origin } = document;

        // A place in a text is a place in the element that holds it.
        // eslint-disable-next-line no-await-in-loop -- as above
        const node = await elementOf(access, hit.backendNodeId, { document: document.id, process });
        // eslint-disable-next-line no-await-in-loop -- as above
        const inner = depth < MAX_FRAMES ? await frameAt(access, node, process) : undefined;

        if (inner !== undefined) {
            owners.push({ node, process });
            at = { x: at.x - inner.corner.x, y: at.y - inner.corner.y };
            process = inner.frame;
            continue;
        }

        // The site of a frame that was not gone into.
        // eslint-disable-next-line no-await-in-loop -- the last round
        const held = await ownProcessFrameOf(access, node, process);
        // eslint-disable-next-line no-await-in-loop -- as above
        const [heldDocument] = held === undefined ? [] : await access.documentsOf(held);
        const site = heldDocument?.origin ?? (origin === main.origin ? undefined : origin);
        const spot = { document: document.id, node, owners, process };

        // eslint-disable-next-line no-await-in-loop -- as above
        return { ...spot, box: await boxOfSpot(access, spot), ...(site !== undefined && { frameSite: site }) };
    }
};

/** What the outline over a spot is labelled with while the person moves the mouse: nothing of it goes anywhere. */
export const glanceAt = async (access: SpotAccess, { node, process }: Spot): Promise<{ name: string; role: string; tag: string }> => {
    const { node: described } = (await access.send("DOM.describeNode", { backendNodeId: node }, process)) as { node: { localName?: string } };
    const { nodes } = (await access.send("Accessibility.getPartialAXTree", { backendNodeId: node, fetchRelatives: false }, process)) as { nodes: AxNode[] };
    const known = nodes.find(({ backendDOMNodeId }) => backendDOMNodeId === node);

    return { name: String(known?.name?.value ?? ""), role: String(known?.role?.value ?? ""), tag: described.localName ?? "" };
};

/**
 * What the page says about a spot. With `area`, a box the person drew (as the whole page counts it), about the smallest element that holds all
 * of it.
 */
export const describeSpot = async (access: SpotAccess, spot: Spot, area?: Box): Promise<SpotFacts> => {
    const relative = area === undefined ? [] : [area.x - spot.box.x, area.y - spot.box.y, area.width, area.height];
    const objectOf = await access.worldOf(spot);
    const { result } = (await access.send(
        "Runtime.callFunctionOn",
        { arguments: relative.map((value) => { return { value }; }), functionDeclaration: DESCRIBE, objectId: await objectOf(spot.node), returnByValue: false },
        spot.process,
    )) as { result: { objectId?: string } };

    if (result.objectId === undefined) {
        throw new DriverError(CHANGED);
    }

    const { result: element } = (await access.send(
        "Runtime.callFunctionOn",
        { functionDeclaration: "function () { return this.element; }", objectId: result.objectId, returnByValue: false },
        spot.process,
    )) as { result: { objectId?: string } };
    const { result: facts } = (await access.send(
        "Runtime.callFunctionOn",
        { functionDeclaration: "function () { return this.facts; }", objectId: result.objectId, returnByValue: true },
        spot.process,
    )) as { result: { value?: Omit<SpotFacts, "name" | "role"> & { isNamedFromOutside: boolean } } };

    if (element.objectId === undefined || facts.value === undefined) {
        throw new DriverError(CHANGED);
    }

    // With all it holds: a field in a closed shadow root is seen this way only.
    const { node } = (await access.send("DOM.describeNode", { depth: -1, objectId: element.objectId, pierce: true }, spot.process)) as { node: DomNode };
    const { nodes } = (await access.send("Accessibility.getPartialAXTree", { backendNodeId: node.backendNodeId, fetchRelatives: false }, spot.process)) as {
        nodes: AxNode[];
    };
    const known = nodes.find(({ backendDOMNodeId }) => backendDOMNodeId === node.backendNodeId);
    const { isNamedFromOutside, ...said } = facts.value;
    const isPrivate = said.isPrivate || holdsField(node);

    return {
        ...said,
        isPrivate,
        // A name can be put together from elements elsewhere in the page, a filled field among them.
        name: isPrivate || isNamedFromOutside ? "" : String(known?.name?.value ?? ""),
        role: String(known?.role?.value ?? ""),
        text: isPrivate ? "" : said.text,
    };
};
