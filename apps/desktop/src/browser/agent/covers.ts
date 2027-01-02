/**
 * Where on a page the things are that a picture of it must not show: fields that hold a secret, and what the person wrote. Looked for in the document itself,
 * through every shadow root and frame, and not in the accessibility tree: a field the page hides from that is drawn all the same.
 *
 * Whatever cannot be looked into is covered whole.
 */

export interface Box {
    height: number;
    width: number;
    x: number;
    y: number;
}

/** The parts of a node of `DOM.getDocument` that are read. */
export interface DomNode {
    attributes?: string[];
    backendNodeId: number;
    children?: DomNode[];
    contentDocument?: DomNode;
    frameId?: string;
    localName?: string;
    shadowRoots?: DomNode[];
    shadowRootType?: string;
}

/** What the covers are looked for through: the page's protocol, one session for each process. */
export interface PageAccess {
    /** Runs a script on nodes of a document, each of them its `this`. */
    onEach: (place: { document: string; process: string | undefined }, script: string, nodes: number[]) => Promise<unknown[]>;
    /** The frames with a process of their own. */
    processes: ReadonlySet<string>;
    /** The id of a process's own document. */
    rootOf: (process: string | undefined) => Promise<string>;
    send: (method: string, parameters: object, process: string | undefined) => Promise<unknown>;
}

/** Says whether a field is covered. `kind` is its element, `attributes` are as the document has them. */
export type FieldRule = (field: { attributes: string[]; kind: string; node: number; process: string | undefined }) => boolean;

/** A page with more than this is not recorded: it would take too long to look at twice. */
const MAX_NODES = 60_000;
const MAX_BOXES = 2000;
const MAX_DEPTH = 1000;
const FRAMES: ReadonlySet<string> = new Set(["embed", "fencedframe", "frame", "iframe", "object"]);

/** The elements that hold what a person types or chooses. One list for the pictures and for the words of a pointed-at place (`page-scripts.ts`). */
export const FIELDS: ReadonlySet<string> = new Set(["input", "select", "textarea"]);

/** Inputs with nothing of anybody's in them. */
export const PLAIN_INPUTS: ReadonlySet<string> = new Set(["button", "hidden", "image", "reset", "submit"]);

export const attributeOf = (attributes: string[], name: string): string | undefined => {
    const index = attributes.findIndex((text, at) => at % 2 === 0 && text.toLowerCase() === name);

    return index === -1 ? undefined : (attributes[index + 1] ?? "").toLowerCase();
};

/** Where an element is drawn, as an observer of our own reports it: after the page's last chance to move it. Nothing when the page draws nothing. */
const DRAWN = `const drawn = () => new Promise((resolve) => {
        const observer = new IntersectionObserver((entries) => { observer.disconnect(); resolve(entries.at(-1).boundingClientRect); });
        observer.observe(this);
        setTimeout(() => { observer.disconnect(); resolve(null); }, 300);
    });`;

/** The places of an element: its own, the lines of text in an editor, which can stand outside it, and the options of a list that the page draws itself. */
const PLACES = `async function () {
    ${DRAWN}
    const boxOf = ({ height, width, x, y }) => ({ height, width, x, y });
    const box = await drawn();
    if (box === null) { return null; }
    const places = [boxOf(box)];
    if (this.localName === "select") {
        places.push(...[...this.querySelectorAll("*")].slice(0, ${String(MAX_BOXES)}).map((part) => boxOf(part.getBoundingClientRect())));
    }
    if (!["embed", "fencedframe", "frame", "iframe", "input", "object", "select", "textarea"].includes(this.localName)) {
        const range = this.ownerDocument.createRange();
        range.selectNodeContents(this);
        places.push(...[...range.getClientRects()].slice(0, ${String(MAX_BOXES)}).map(boxOf));
    }
    return places.filter(({ height, width }) => height > 0 && width > 0);
}`;

/** Where the content of a frame begins, in the document the frame is in. */
const CORNER = `async function () {
    ${DRAWN}
    const box = await drawn();
    if (box === null) { return null; }
    const { paddingLeft, paddingTop } = getComputedStyle(this);
    return { x: box.x + this.clientLeft + parseFloat(paddingLeft), y: box.y + this.clientTop + parseFloat(paddingTop) };
}`;

/** `this` is a document. */
const DOCUMENT = `function () { return { height: innerHeight, isEditable: this.designMode === "on", width: innerWidth }; }`;

interface DocumentFacts {
    height: number;
    /** The whole document can be written in: an older kind of editor, usually in a frame. */
    isEditable: boolean;
    width: number;
}

interface Found {
    body: number | undefined;
    /** Fields and editable parts that are covered. */
    covered: number[];
    frames: DomNode[];
}

/** Whether an element is covered itself. What an editable part holds goes with it, but for a frame or a field, which have a place of their own. */
const isCovered = ({ attributes = [], backendNodeId: node, localName: kind = "" }: DomNode, process: string | undefined, rule: FieldRule): boolean => {
    if (FIELDS.has(kind)) {
        return !(kind === "input" && PLAIN_INPUTS.has(attributeOf(attributes, "type") ?? "")) && rule({ attributes, kind, node, process });
    }

    const editable = attributeOf(attributes, "contenteditable");

    return editable !== undefined && editable !== "false" && rule({ attributes, kind: "editable", node, process });
};

/** One document's fields and frames, without what its frames hold. */
const search = (root: DomNode, process: string | undefined, rule: FieldRule): Found => {
    const found: Found = { body: undefined, covered: [], frames: [] };
    const open: { depth: number; node: DomNode }[] = [{ depth: 0, node: root }];
    let count = 0;

    for (let next = open.pop(); next !== undefined; next = open.pop()) {
        const { depth, node } = next;
        const { backendNodeId, children = [], localName: kind = "", shadowRoots = [] } = node;

        count += 1;

        if (count > MAX_NODES || depth > MAX_DEPTH) {
            throw new RangeError("the page is too large");
        }

        if (kind === "body") {
            found.body ??= backendNodeId;
        }

        if (FRAMES.has(kind)) {
            found.frames.push(node);
        }

        if (isCovered(node, process, rule)) {
            found.covered.push(backendNodeId);
        }

        if (FIELDS.has(kind)) {
            continue;
        }

        // The browser's own parts of an element are drawn with it. What stands in an `object` is drawn when the object is not.
        for (const child of [...children, ...shadowRoots.filter(({ shadowRootType }) => shadowRootType !== "user-agent")]) {
            open.push({ depth: depth + 1, node: child });
        }
    }

    return found;
};

/** Whether a node, as the protocol gives it with all it holds (closed shadow roots included), is or holds a field or an editable part. */
export const holdsField = (root: DomNode): boolean => {
    const open: DomNode[] = [root];

    for (let node = open.pop(); node !== undefined; node = open.pop()) {
        const { children = [], localName: kind = "", shadowRoots = [] } = node;

        if (isCovered(node, undefined, () => true)) {
            return true;
        }

        if (!FIELDS.has(kind)) {
            open.push(...children, ...shadowRoots.filter(({ shadowRootType }) => shadowRootType !== "user-agent"));
        }
    }

    return false;
};

const isBoxes = (value: unknown): value is Box[] => Array.isArray(value);

/** Whether a frame's content is drawn as it lies: not scaled, turned or mirrored. Only then does a place in it say where it is on the page. */
export const isUpright = (quad: number[], { height, width }: { height: number; width: number }): boolean => {
    const [x1 = 0, y1 = 0, x2 = 0, y2 = 0, x3 = 0, y3 = 0, x4 = 0, y4 = 0] = quad;
    const isNear = (a: number, b: number): boolean => Math.abs(a - b) <= 1;

    return isNear(y1, y2) && isNear(x2, x3) && isNear(y3, y4) && isNear(x4, x1) && isNear(x2 - x1, width) && isNear(y4 - y1, height);
};

/** The boxes to cover in one document, as it counts places itself. Rejects when they cannot be known. */
const boxesIn = async (access: PageAccess, rule: FieldRule, place: { document: string; process: string | undefined; root: DomNode }): Promise<{ boxes: Box[]; size: DocumentFacts }> => {
    const { process } = place;
    const { body, covered, frames } = search(place.root, process, rule);
    const [facts] = (await access.onEach(place, DOCUMENT, [place.root.backendNodeId])) as (DocumentFacts | undefined)[];

    if (facts === undefined) {
        throw new TypeError("the page is gone");
    }

    if (body !== undefined && facts.isEditable && rule({ attributes: [], kind: "editable", node: body, process })) {
        covered.push(body);
    }

    const placesOf = async (nodes: number[]): Promise<Box[][]> => {
        const places = await access.onEach(place, PLACES, nodes);

        return places.map((boxes) => {
            if (!isBoxes(boxes)) {
                throw new TypeError("the page is not drawn");
            }

            return boxes;
        });
    };
    const own = await placesOf(covered);
    const holders = await placesOf(frames.map(({ backendNodeId }) => backendNodeId));

    /** What to cover of one frame, on the page around it. */
    const insideOf = async (frame: DomNode, whole: Box[]): Promise<Box[]> => {
        // Not drawn at all.
        if (whole.length === 0) {
            return [];
        }

        const { backendNodeId, contentDocument, frameId } = frame;

        if (frameId === undefined) {
            return whole;
        }

        try {
            const isOwnProcess = access.processes.has(frameId);

            if (!isOwnProcess && contentDocument === undefined) {
                return whole;
            }

            const inner = isOwnProcess ? await documentOf(access, frameId) : { document: frameId, process, root: contentDocument as DomNode };
            const { boxes, size } = await boxesIn(access, rule, inner);

            if (boxes.length === 0) {
                return [];
            }

            // For its form alone: it counts places from the corner of the process, not of this document.
            const { model } = (await access.send("DOM.getBoxModel", { backendNodeId }, process)) as { model: { content: number[] } };
            const [corner] = (await access.onEach(place, CORNER, [backendNodeId])) as ({ x: number; y: number } | null | undefined)[];

            if (!corner || !isUpright(model.content, size)) {
                return whole;
            }

            return boxes.map(({ height, width, x, y }) => {
                return { height, width, x: x + corner.x, y: y + corner.y };
            });
        } catch {
            return whole;
        }
    };
    const inside = await Promise.all(frames.map(async (frame, index) => await insideOf(frame, holders[index] ?? [])));
    const all = [...own, ...inside].flat();

    if (all.length > MAX_BOXES) {
        throw new RangeError("the page is too large");
    }

    return { boxes: all, size: facts };
};

/** The document of one process, with all it holds. */
const documentOf = async (access: PageAccess, process: string | undefined): Promise<{ document: string; process: string | undefined; root: DomNode }> => {
    const { nodes } = (await access.send("Memory.getDOMCounters", {}, process)) as { nodes: number };

    if (nodes > MAX_NODES) {
        throw new RangeError("the page is too large");
    }

    const { root } = (await access.send("DOM.getDocument", { depth: -1, pierce: true }, process)) as { root: DomNode };

    return { document: await access.rootOf(process), process, root };
};

/** Every box to cover on the page. Rejects for a page that is too large, or that draws nothing now. */
export const findCovers = async (access: PageAccess, rule: FieldRule): Promise<Box[]> => {
    const { boxes } = await boxesIn(access, rule, await documentOf(access, undefined));

    // Whole dots, in an order that two looks at one page share.
    return boxes
        .map(({ height, width, x, y }) => {
            return { height: Math.ceil(height), width: Math.ceil(width), x: Math.floor(x), y: Math.floor(y) };
        })
        .toSorted((a, b) => a.y - b.y || a.x - b.x || a.width - b.width || a.height - b.height);
};
