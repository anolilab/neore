/**
 * Reads and works one page through Chromium's debugging protocol, as real input: the page sees a click and keystrokes, not a script.
 * Attached only while an agent's call runs, and a few seconds after, or while a person points at the page (`pointing/`). Frames of other
 * sites are sessions of their own (`Target.setAutoAttach`), so typing reaches the frame the field is in. Input is taken only by a page whose view is in a shown window, which is the caller's to see to.
 *
 * The page may move anything under the mouse or the keyboard at any time, so a click goes only where the element is what is hit, in every
 * frame around it, and a key only to the element that was named.
 */
import { randomInt } from "node:crypto";

import type { WebContents } from "electron";

import type { Box, DomNode } from "./covers.js";
import { attributeOf, findCovers, holdsField, isUpright } from "./covers.js";
import { DriverError } from "./driver-error.js";
import { errorsOf } from "./page-errors.js";
import { CHOOSE_OPTION, DESCRIBE, DRAWN, HAS_DOTS, IS_CLEAR, IS_HIT, KEEPS_KEYBOARD, MEASURE, REPLACE_TEXT } from "./page-scripts.js";
import type { AxNode, ElementRef, FrameTree, Snapshot } from "./snapshot.js";
import { COLOR_FIELD, takeSnapshot } from "./snapshot.js";

/** One command. Chromium answers in milliseconds, or never for a page that hangs. */
const COMMAND_MS = 8000;
/** How long a page may load before it is read as it is, and how long it is given to settle after a step. */
const LOAD_MS = 20_000;
const SETTLE_MS = 400;
/** How long a step may take to send the page somewhere, before the next one is done in it. */
const STEP_MS = 150;
const POLL_MS = 50;
/** How often an element is looked for again that moved before it could be clicked. */
const POINT_ATTEMPTS = 4;
const MAX_FRAMES = 30;
/** How long a page may still use an agent's click for what a browser allows only after one, such as asking for a file. */
const ACTIVATION_MS = 6000;
/** A document with more elements is read piece by piece, from its beginning, and one with more than the second is not read at all. */
const WHOLE_ELEMENTS = 15_000;
const MAX_ELEMENTS = 200_000;
/** The most nodes read of one that is read in pieces. */
const MAX_NODES = 4000;
/** One with more text is not read either, and of an element with more children only that there are some: both arrive in one piece. */
const MAX_TEXT = 3_000_000;
const MAX_CHILDREN = 5000;
/** Nodes of the page's process, shadow roots included, up to which a whole tree is asked for. */
const WHOLE_NODES = 60_000;

const wait = async (ms: number): Promise<void> => {
    await new Promise((resolve) => {
        setTimeout(resolve, ms);
    });
};

interface KeyDescription {
    code: string;
    key: string;
    text?: string;
    vk: number;
}

const key = (name: string, vk: number, text?: string): KeyDescription => {
    return { code: name, key: name, ...(text !== undefined && { text }), vk };
};

/** The keys an agent may press by themselves. No modifiers: a shortcut could reach further than the page. */
const KEYS: ReadonlyMap<string, KeyDescription> = new Map([
    ["ArrowDown", key("ArrowDown", 40)],
    ["ArrowLeft", key("ArrowLeft", 37)],
    ["ArrowRight", key("ArrowRight", 39)],
    ["ArrowUp", key("ArrowUp", 38)],
    ["Backspace", key("Backspace", 8)],
    ["End", key("End", 35)],
    ["Enter", key("Enter", 13, "\r")],
    ["Escape", key("Escape", 27)],
    ["Home", key("Home", 36)],
    ["PageDown", key("PageDown", 34)],
    ["PageUp", key("PageUp", 33)],
    ["Space", { code: "Space", key: " ", text: " ", vk: 32 }],
    ["Tab", key("Tab", 9)],
]);

export const isKey = (name: string): boolean => KEYS.has(name);

/** Keys that only move about the page. Every other one does something to the element that has the keyboard, which the person must know. */
const FREE_KEYS: ReadonlySet<string> = new Set(["Escape", "PageDown", "PageUp", "Tab"]);

export const needsElement = (name: string): boolean => !FREE_KEYS.has(name);

const SPACES = /\s+/u;
const FIELDS: ReadonlySet<string> = new Set([
    "ColorWell",
    "combobox",
    "Date",
    "DateTime",
    "InputTime",
    "listbox",
    "searchbox",
    "spinbutton",
    "textbox",
]);

/** What a browser fills in only for its person: codes, cards and passwords (HTML, "autofill field names"). */
const isSecretField = (attributes: string[]): boolean =>
    attributeOf(attributes, "type") === "password" ||
    (attributeOf(attributes, "autocomplete") ?? "").split(SPACES).some((token) => token === "one-time-code" || token.startsWith("cc-") || token.endsWith("password"));

/** A node has its number in one process only. */
const fieldKey = (node: number, process: string | undefined): string => `${process ?? ""}:${String(node)}`;

/** Over how many drawn frames a page has to hold still. Never the same number, so a page cannot count on the moment. */
const rounds = (): number => randomInt(6, 13);

interface FrameDocument {
    id: string;
    origin: string;
    /** The document it is in, in the same process. */
    parent: string | undefined;
}

export interface Point {
    x: number;
    y: number;
}

/** The page as it is drawn, for a recording. `covers` is what must be painted over before the picture goes anywhere. */
export interface Picture {
    covers: Box[];
    /** What the boxes and points are counted in. */
    height: number;
    png: Buffer;
    width: number;
}

/** How wide a picture is at most, in its own pixels. */
const PICTURE_WIDTH = 1280;
/** How long the agent waits for one, at most. An ordinary page takes a tenth of it. */
const PICTURE_MS = 2000;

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

/** Frames of other sites are gone into this deep. */
const MAX_SPOT_FRAMES = 5;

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

const ASKED = Symbol("the page asks the person");

const CHANGED = "The page changed, so nothing more was done. Read it again.";

export class PageDriver {
    /** Moves with every document of the main frame: elements read before it are gone. */
    private documents = 0;

    /** Set while a key or a press of the agent's is on its way: every other in this page is the person's. */
    private isPressing = false;

    /** Moves with every frame a page adds. */
    private framesAdded = 0;

    /** The person has worked in this document: what its fields hold is theirs, but for what the agent typed since. */
    private isTheirs = false;

    private isAttached = false;

    /**
     * Set while a person points at the page, to a mark of the time they began: the page stays attached, and its own mouse events are dropped.
     * One that failed to attach lets go of its own time only.
     */
    private pointed: symbol | undefined;

    /** Our own wheel turn is on its way, which the page's drop lets through. */
    private isWheeling = false;

    /** The element that holds each frame, and where that element is. */
    private readonly owners = new Map<string, { document: string; node: number; process: string | undefined }>();

    private leaving: NodeJS.Timeout | undefined;

    /** `mayGoOn` throws when the agent may not go on, and is asked before every input. `isAsking`: the page waits for the person. */
    private readonly call: { isAsking: () => boolean; mayGoOn: () => void } = { isAsking: () => false, mayGoOn: () => {} };

    /** The protocol sessions of the frames that have a process of their own, by their frame id. */
    private readonly sessions = new Map<string, string>();

    /** The fields that held a secret in this document. One that shows it later ("show password") is still one. */
    private readonly secret = new Set<string>();

    /** Where the agent last clicked, as the whole page counts it. */
    private clicked: Point | undefined;

    /** The fields the agent filled in, and may read again. */
    private readonly typed = new Set<string>();

    private wantsFile = false;

    public constructor(private readonly contents: WebContents) {
        contents.on("did-navigate", () => {
            this.documents += 1;
            // A page that comes while the person has the keyboard here can be written in without another key or press.
            this.isTheirs = contents.isFocused();
            this.typed.clear();
            this.secret.clear();
        });
        contents.on("before-input-event", (_event, { type }) => {
            if (type === "keyDown" && !this.isPressing) {
                this.personWorked();
            }
        });
        // Text also comes without a key: from the menu, by voice, from a list of symbols. All of it needs the page to have been pressed or to have the
        // keyboard, which an agent never gives it.
        contents.on("before-mouse-event", (event, { type }) => {
            // While a person points, our view lies over the page and takes the mouse. Should it let something through, the page drops it here.
            if (this.pointed !== undefined && !(type === "mouseWheel" && this.isWheeling)) {
                event.preventDefault();

                return;
            }

            if (type === "mouseDown" && !this.isPressing) {
                this.personWorked();
            }
        });
        contents.on("focus", () => this.personWorked());
    }

    /** The number of the document that is shown: it changes when the page does. */
    public get document(): number {
        return this.documents;
    }

    /** The person had the page: what they typed into it is not the agent's to read. */
    public personWorked(): void {
        this.isTheirs = true;
        this.typed.clear();
    }

    /** Where the agent clicked since this was last asked, or undefined. */
    public takeClick(): Point | undefined {
        const { clicked } = this;

        this.clicked = undefined;

        return clicked;
    }

    /**
     * What the page shows, with the places of every field that holds a secret or what the person typed. Undefined when it would not hold still: a field
     * that moved between the look and the picture would be in it uncovered. With `everyField` every field and editable part is covered, empty ones too.
     */
    public async picture({ everyField = false } = {}): Promise<Picture | undefined> {
        const timer: { id?: NodeJS.Timeout } = {};
        const inTime = new Promise<undefined>((resolve) => {
            timer.id = setTimeout(resolve, PICTURE_MS, undefined);
        });

        try {
            // A page that makes it slow has no picture, and the agent goes on.
            return await Promise.race([this.takePicture(Date.now() + PICTURE_MS, everyField), inTime]);
        } finally {
            clearTimeout(timer.id);
        }
    }

    /** Whether the page asked for a file since this was last read. No dialog opened: an agent has no file to give. */
    public takeFileRequest(): boolean {
        const { wantsFile } = this;

        this.wantsFile = false;

        return wantsFile;
    }

    /** Begins a call. `mayGoOn` throws as soon as the agent may do no more, `isAsking` says whether the page waits for the person. */
    public async begin(mayGoOn: () => void, isAsking: () => boolean): Promise<void> {
        clearTimeout(this.leaving);
        Object.assign(this.call, { isAsking, mayGoOn });
        this.wantsFile = false;
        await this.attach();
    }

    /**
     * A person starts pointing at the page: it is attached until `stopPointing`, whatever an agent's call that ran before does when it ends, and its
     * own mouse events are dropped meanwhile. `isAsking` is the page waiting for the person.
     */
    public async startPointing(isAsking: () => boolean): Promise<void> {
        const mark = Symbol("pointing");

        this.pointed = mark;
        this.personWorked();

        try {
            await this.begin(() => {}, isAsking);
        } catch (error) {
            if (this.pointed === mark) {
                this.stopPointing();
            }

            throw error;
        }
    }

    public stopPointing(): void {
        this.pointed = undefined;
        this.detach();
    }

    /** Ends a call: the page is let go of once it can no longer make use of the agent's last click. */
    public end(): void {
        clearTimeout(this.leaving);

        if (this.pointed !== undefined) {
            return;
        }

        this.leaving = setTimeout(() => this.detach(), ACTIVATION_MS);
        this.leaving.unref();
    }

    /** Lets go of the page at once: nothing of the agent stays in it. One a person points at stays attached until they are done. */
    public detach(): void {
        clearTimeout(this.leaving);

        if (this.pointed !== undefined) {
            return;
        }

        this.isAttached = false;
        this.sessions.clear();

        if (!this.contents.isDestroyed() && this.contents.debugger.isAttached()) {
            this.contents.debugger.detach();
        }
    }

    /** Waits until the page has loaded and stayed so for a moment. A page that never finishes is read as it is. */
    public async settle(): Promise<void> {
        const deadline = Date.now() + LOAD_MS;
        let quiet = 0;

        while (quiet < SETTLE_MS && Date.now() < deadline) {
            // eslint-disable-next-line no-await-in-loop -- waits for the page
            await wait(POLL_MS);
            quiet = this.contents.isDestroyed() || this.contents.isLoadingMainFrame() ? 0 : quiet + POLL_MS;
        }
    }

    /** After one step and before the next: a page that is on its way somewhere is waited for, so the next step cannot land in the one it leaves. */
    public async afterStep(): Promise<void> {
        await wait(STEP_MS);

        if (this.contents.isLoadingMainFrame()) {
            await this.settle();
        }
    }

    public async read(): Promise<Snapshot> {
        this.owners.clear();

        const budget = { left: MAX_FRAMES };
        const [main] = await this.documentsOf(undefined);

        if (main === undefined) {
            throw new DriverError(CHANGED);
        }

        const tree = await this.frameTree(main.id, main.origin, undefined, budget);

        return takeSnapshot(tree, { title: this.contents.getTitle(), url: this.contents.getURL() });
    }

    /** The console errors and failed requests of the page, in words for the agent. */
    public errors(): string | undefined {
        return errorsOf(this.contents, this.isTheirs);
    }

    /** The element as it is now: what the page calls it may have changed since it was read. Undefined when it is gone. */
    public async look(element: ElementRef): Promise<Pick<ElementRef, "detail" | "name" | "origin" | "role"> | undefined> {
        try {
            const documents = await this.documentsOf(this.sessionOf(element.process));
            const origin = documents.find(({ id }) => id === element.document)?.origin ?? "";
            const { nodes } = (await this.send(
                "Accessibility.getPartialAXTree",
                { backendNodeId: element.node, fetchRelatives: false },
                this.sessionOf(element.process),
            )) as { nodes: AxNode[] };
            const [found] = takeSnapshot(
                {
                    ...element,
                    children: new Map(),
                    hidden: new Set(),
                    isPart: false,
                    isTheirs: false,
                    nodes: nodes.map(({ childIds: _children, parentId: _parent, ...rest }) => rest),
                    origin,
                },
                { title: "", url: "" },
            ).refs.values();

            return found;
        } catch {
            return undefined;
        }
    }

    public async click(element: ElementRef): Promise<void> {
        const before = { documents: this.documents, frames: this.framesAdded };
        const session = this.sessionOf(element.process);

        await this.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: element.node }, session);

        let point = await this.settledPoint(element, session);
        // Last, with nothing slow between its last look and the click.
        let near = await this.nearPoint(element, point);

        for (let attempt = 1; near === "moved" && attempt < POINT_ATTEMPTS; attempt += 1) {
            // eslint-disable-next-line no-await-in-loop -- one try after the other
            point = await this.settledPoint(element, session);
            // eslint-disable-next-line no-await-in-loop -- as above
            near = await this.nearPoint(element, point);
        }

        if (near === "cover") {
            throw new DriverError("A frame lies over the whole page, so nothing on it is clicked. Ask the user to take control and close it, or to click themselves.");
        }

        if (near !== "") {
            throw new DriverError("Something else lies over that element or moves near it, so it was not clicked.");
        }

        if (this.documents !== before.documents || this.framesAdded !== before.frames) {
            throw new DriverError(CHANGED);
        }

        this.isPressing = true;

        try {
            await this.input("Input.dispatchMouseEvent", { button: "left", clickCount: 1, type: "mousePressed", ...point }, session);
            await this.sendInput("Input.dispatchMouseEvent", { button: "left", clickCount: 1, type: "mouseReleased", ...point }, session);
        } finally {
            this.isPressing = false;
        }

        try {
            // Only now: nothing slow may stand between the last look and the click.
            this.clicked = await this.onPage(point, element.process);
        } catch {
            // The frame went away with the click.
        }
    }

    /** Replaces what a field holds. */
    public async type(element: ElementRef, text: string): Promise<void> {
        // A click on a colour opens the system's own picker on the person's screen: that field only gets the keyboard.
        if (element.role === COLOR_FIELD) {
            this.call.mayGoOn();
            await this.send("DOM.focus", { backendNodeId: element.node }, this.sessionOf(element.process));
        } else {
            await this.click(element);
            this.call.mayGoOn();
        }

        const taken = await this.unlessAsking(this.run(element, REPLACE_TEXT, [{ value: text }]));

        if (taken === "format") {
            throw new DriverError("That field takes a date as 2026-12-31, a time as 23:59, both as 2026-12-31T23:59, a month as 2026-12, a colour as #336699.");
        }

        if (taken !== true && taken !== ASKED) {
            throw new DriverError("That element did not take the text, or the page moved the keyboard away from it.");
        }

        this.typed.add(fieldKey(element.node, element.process));
    }

    /** Presses a key, in the element that has to have the keyboard for it, or in the page. */
    public async press(name: string, element: ElementRef | undefined): Promise<void> {
        const description = KEYS.get(name);

        if (description === undefined || (element === undefined && needsElement(name))) {
            throw new DriverError("That key cannot be pressed here.");
        }

        if (element !== undefined) {
            await this.needKeyboard(element);
        }

        const { code, key: value, text, vk } = description;
        const session = element === undefined ? undefined : this.sessionOf(element.process);

        this.isPressing = true;

        try {
            await this.input(
                "Input.dispatchKeyEvent",
                {
                    code,
                    key: value,
                    type: text === undefined ? "rawKeyDown" : "keyDown",
                    ...(text !== undefined && { text }),
                    windowsVirtualKeyCode: vk,
                },
                session,
            );
            await this.sendInput("Input.dispatchKeyEvent", { code, key: value, type: "keyUp", windowsVirtualKeyCode: vk }, session);
        } finally {
            this.isPressing = false;
        }
    }

    public async select(element: ElementRef, option: string): Promise<void> {
        this.call.mayGoOn();

        const chosen = await this.unlessAsking(this.run(element, CHOOSE_OPTION, [{ value: option }]));

        if (chosen !== true && chosen !== ASKED) {
            throw new DriverError("The list has no such option, or more than one.");
        }

        this.typed.add(fieldKey(element.node, element.process));
    }

    public async scroll(direction: "down" | "up"): Promise<void> {
        const { cssVisualViewport: view } = (await this.send("Page.getLayoutMetrics")) as { cssVisualViewport: { clientHeight: number; clientWidth: number } };

        await this.input("Input.dispatchMouseEvent", {
            deltaX: 0,
            deltaY: view.clientHeight * (direction === "down" ? 0.8 : -0.8),
            type: "mouseWheel",
            x: view.clientWidth / 2,
            y: view.clientHeight / 2,
        });
    }

    public back(): void {
        this.call.mayGoOn();
        this.contents.navigationHistory.goBack();
    }

    /** Scrolls by a distance at a place, both as the page counts them, by at most one screen. */
    public async wheel(dx: number, dy: number, at: Point | undefined): Promise<void> {
        const { cssVisualViewport: view } = (await this.send("Page.getLayoutMetrics")) as { cssVisualViewport: { clientHeight: number; clientWidth: number } };
        const within = (value: number, limit: number): number => Math.max(-limit, Math.min(limit, value));

        this.isWheeling = true;

        try {
            await this.input("Input.dispatchMouseEvent", {
                deltaX: within(dx, view.clientWidth),
                deltaY: within(dy, view.clientHeight),
                type: "mouseWheel",
                x: at?.x ?? view.clientWidth / 2,
                y: at?.y ?? view.clientHeight / 2,
            });
        } finally {
            this.isWheeling = false;
        }
    }

    /**
     * The element at a place of the page, in the page's own measure. A frame of another site that stands upright and unscaled is gone into; any other
     * is the element itself, and its site is named.
     */
    public async spotAt(point: Point): Promise<Spot> {
        const [main] = await this.documentsOf(undefined);

        if (main === undefined) {
            throw new DriverError(CHANGED);
        }

        let at = point;
        const owners: Spot["owners"] = [];
        let process: string | undefined;

        for (let depth = 0; ; depth += 1) {
            const session = this.sessionOf(process);
            // This one command counts from the top of the document, every other from the top of what is seen of it.
            // eslint-disable-next-line no-await-in-loop -- from the outside in
            const { cssLayoutViewport: view } = (await this.send("Page.getLayoutMetrics", {}, session)) as {
                cssLayoutViewport: { pageX: number; pageY: number };
            };
            // eslint-disable-next-line no-await-in-loop -- as above
            const hit = (await this.send(
                "DOM.getNodeForLocation",
                { x: Math.round(at.x + view.pageX), y: Math.round(at.y + view.pageY) },
                session,
            )) as { backendNodeId: number; frameId?: string };
            // eslint-disable-next-line no-await-in-loop -- as above
            const documents = await this.documentsOf(session);
            const document = documents.find(({ id }) => id === hit.frameId) ?? documents[0];

            if (document === undefined) {
                throw new DriverError(CHANGED);
            }

            const { origin } = document;

            // A place in a text is a place in the element that holds it.
            // eslint-disable-next-line no-await-in-loop -- as above
            const node = await this.elementOf(hit.backendNodeId, { document: document.id, process });
            // eslint-disable-next-line no-await-in-loop -- as above
            const inner = depth < MAX_SPOT_FRAMES ? await this.frameAt(node, process) : undefined;

            if (inner !== undefined) {
                owners.push({ node, process });
                at = { x: at.x - inner.corner.x, y: at.y - inner.corner.y };
                process = inner.frame;
                continue;
            }

            // eslint-disable-next-line no-await-in-loop -- the last round
            const held = await this.frameSiteOf(node, process);
            const site = held ?? (origin === main.origin ? undefined : origin);

            const spot = { document: document.id, node, owners, process };

            // eslint-disable-next-line no-await-in-loop -- as above
            return { ...spot, box: await this.boxOf(spot), ...(site !== undefined && { frameSite: site }) };
        }
    }

    /** Where the element of a spot is now, as the whole page counts it: moved and gone both say the page changed. */
    public async boxOf({ node, owners, process }: Pick<Spot, "node" | "owners" | "process">): Promise<Box> {
        const box = await this.boxIn(node, process);
        let { x, y } = box;

        for (const owner of owners) {
            // eslint-disable-next-line no-await-in-loop -- one frame after the other
            const corner = await this.cornerOf(owner);

            x += corner.x;
            y += corner.y;
        }

        return { ...box, x, y };
    }

    /** What the outline over a spot is labelled with while the person moves the mouse: nothing of it goes anywhere. */
    public async glance(spot: Spot): Promise<{ name: string; role: string; tag: string }> {
        const session = this.sessionOf(spot.process);
        const { node } = (await this.send("DOM.describeNode", { backendNodeId: spot.node }, session)) as { node: { localName?: string } };
        const { nodes } = (await this.send("Accessibility.getPartialAXTree", { backendNodeId: spot.node, fetchRelatives: false }, session)) as {
            nodes: AxNode[];
        };
        const known = nodes.find(({ backendDOMNodeId }) => backendDOMNodeId === spot.node);

        return { name: String(known?.name?.value ?? ""), role: String(known?.role?.value ?? ""), tag: node.localName ?? "" };
    }

    /**
     * What the page says about a spot. With `area`, a box the person drew (as the whole page counts it), about the smallest element that holds all
     * of it.
     */
    public async describe(spot: Spot, area?: Box): Promise<SpotFacts> {
        const relative = area === undefined ? [] : [area.x - spot.box.x, area.y - spot.box.y, area.width, area.height];
        const objectOf = await this.worldOf(spot);
        const { result } = (await this.send(
            "Runtime.callFunctionOn",
            { arguments: relative.map((value) => { return { value }; }), functionDeclaration: DESCRIBE, objectId: await objectOf(spot.node), returnByValue: false },
            this.sessionOf(spot.process),
        )) as { result: { objectId?: string } };

        if (result.objectId === undefined) {
            throw new DriverError(CHANGED);
        }

        const session = this.sessionOf(spot.process);
        const { result: element } = (await this.send(
            "Runtime.callFunctionOn",
            { functionDeclaration: "function () { return this.element; }", objectId: result.objectId, returnByValue: false },
            session,
        )) as { result: { objectId?: string } };
        const { result: facts } = (await this.send(
            "Runtime.callFunctionOn",
            { functionDeclaration: "function () { return this.facts; }", objectId: result.objectId, returnByValue: true },
            session,
        )) as { result: { value?: Omit<SpotFacts, "name" | "role"> } };

        if (element.objectId === undefined || facts.value === undefined) {
            throw new DriverError(CHANGED);
        }

        // With all it holds: a field in a closed shadow root is seen this way only.
        const { node } = (await this.send("DOM.describeNode", { depth: -1, objectId: element.objectId, pierce: true }, session)) as {
            node: DomNode;
        };
        const { nodes } = (await this.send("Accessibility.getPartialAXTree", { backendNodeId: node.backendNodeId, fetchRelatives: false }, session)) as {
            nodes: AxNode[];
        };
        const known = nodes.find(({ backendDOMNodeId }) => backendDOMNodeId === node.backendNodeId);

        const isPrivate = facts.value.isPrivate || holdsField(node);

        return {
            ...facts.value,
            isPrivate,
            name: isPrivate ? "" : String(known?.name?.value ?? ""),
            role: String(known?.role?.value ?? ""),
            text: isPrivate ? "" : facts.value.text,
        };
    }

    /** The element a node is or is in, as the protocol numbers it. */
    private async elementOf(node: number, place: { document: string; process: string | undefined }): Promise<number> {
        const session = this.sessionOf(place.process);
        const objectOf = await this.worldOf(place);
        const { result } = (await this.send(
            "Runtime.callFunctionOn",
            { functionDeclaration: "function () { return this.nodeType === 1 ? this : this.parentElement; }", objectId: await objectOf(node), returnByValue: false },
            session,
        )) as { result: { objectId?: string } };

        if (result.objectId === undefined) {
            return node;
        }

        const { node: found } = (await this.send("DOM.describeNode", { objectId: result.objectId }, session)) as { node: { backendNodeId: number } };

        return found.backendNodeId;
    }

    /** The frame an element holds when it has a process of its own and its content lies as it is drawn: only then does a place say where it is. */
    private async frameAt(node: number, process: string | undefined): Promise<{ corner: Point; frame: string } | undefined> {
        const session = this.sessionOf(process);

        try {
            const { node: described } = (await this.send("DOM.describeNode", { backendNodeId: node }, session)) as { node: { frameId?: string } };
            const inner = described.frameId === undefined ? undefined : this.sessions.get(described.frameId);

            if (inner === undefined || described.frameId === undefined) {
                return undefined;
            }

            const { model } = (await this.send("DOM.getBoxModel", { backendNodeId: node }, session)) as { model: { content: number[] } };
            const [frame] = await this.documentsOf(inner);

            if (frame === undefined) {
                return undefined;
            }

            const { executionContextId } = (await this.send("Page.createIsolatedWorld", { frameId: frame.id }, inner)) as { executionContextId: number };
            const { result } = (await this.send(
                "Runtime.evaluate",
                { contextId: executionContextId, expression: "({ height: innerHeight, width: innerWidth })", returnByValue: true },
                inner,
            )) as { result: { value: { height: number; width: number } } };

            return isUpright(model.content, result.value) ? { corner: { x: model.content[0] ?? 0, y: model.content[1] ?? 0 }, frame: described.frameId } : undefined;
        } catch {
            // It went away.
            return undefined;
        }
    }

    /** The site of the frame an element holds, when it is one and of another site: it was not gone into. */
    private async frameSiteOf(node: number, process: string | undefined): Promise<string | undefined> {
        const session = this.sessionOf(process);
        const { node: described } = (await this.send("DOM.describeNode", { backendNodeId: node }, session)) as { node: { frameId?: string } };
        const inner = described.frameId === undefined ? undefined : this.sessions.get(described.frameId);

        if (inner === undefined) {
            return undefined;
        }

        const [frame] = await this.documentsOf(inner);

        return frame?.origin;
    }

    /** An element's border box, as its process counts places. */
    private async boxIn(node: number, process: string | undefined): Promise<Box> {
        const { quads } = (await this.send("DOM.getContentQuads", { backendNodeId: node }, this.sessionOf(process))) as { quads: number[][] };
        const box = boxOfQuads(quads);

        if (box === undefined) {
            throw new DriverError("That element is not visible.");
        }

        return box;
    }

    private async takePicture(deadline: number, everyField: boolean): Promise<Picture | undefined> {
        while (Date.now() < deadline) {
            const { documents } = this;
            // eslint-disable-next-line no-await-in-loop -- one try after the other
            const before = await this.covers(everyField);
            // eslint-disable-next-line no-await-in-loop -- as above
            const { cssLayoutViewport: view, cssVisualViewport: seen } = (await this.send("Page.getLayoutMetrics")) as {
                cssLayoutViewport: { clientHeight: number; clientWidth: number; pageX: number; pageY: number };
                cssVisualViewport: { scale: number };
            };
            const { clientHeight: height, clientWidth: width, pageX, pageY } = view;

            // Nothing is drawn, or the person has pinched the page larger, and a place on it is another in the picture.
            if (width === 0 || height === 0 || seen.scale !== 1) {
                return undefined;
            }

            // The picture is cut in the window's own measure, everything else counts the page's.
            const zoom = this.contents.getZoomFactor();

            // eslint-disable-next-line no-await-in-loop -- as above
            const { data } = (await this.send("Page.captureScreenshot", {
                clip: { height: height * zoom, scale: Math.min(1, PICTURE_WIDTH / (width * zoom)), width: width * zoom, x: pageX * zoom, y: pageY * zoom },
                format: "png",
                optimizeForSpeed: true,
            })) as { data: string };

            // eslint-disable-next-line no-await-in-loop -- as above
            const after = await this.covers(everyField);

            if (documents === this.documents && zoom === this.contents.getZoomFactor() && JSON.stringify(before) === JSON.stringify(after)) {
                return { covers: after, height, png: Buffer.from(data, "base64"), width };
            }
        }

        return undefined;
    }

    /** The middle of the element, with the mouse there and the element what it hits. Looked for again when the page moved it meanwhile. */
    private async settledPoint(element: ElementRef, session: string | undefined): Promise<Point> {
        let point = await this.middleOf(element, session);

        for (let attempt = 0; attempt < POINT_ATTEMPTS; attempt += 1) {
            // First, because the page may answer to the mouse with something else in that place. Twice, each time after the page was drawn: the browser
            // finds what is under the mouse by what it drew last, which just after scrolling is something else.
            for (let move = 0; move < 2; move += 1) {
                // eslint-disable-next-line no-await-in-loop -- one after the other
                await this.run(element, DRAWN, []);
                // eslint-disable-next-line no-await-in-loop -- as above
                await this.input("Input.dispatchMouseEvent", { type: "mouseMoved", ...point }, session);
            }

            // eslint-disable-next-line no-await-in-loop -- as above
            if (await this.isHit(element, point)) {
                return point;
            }

            // eslint-disable-next-line no-await-in-loop -- as above
            const now = await this.middleOf(element, session);

            if (now.x === point.x && now.y === point.y) {
                break;
            }

            point = now;
        }

        throw new DriverError("Something else lies over that element, so it was not clicked.");
    }

    private async middleOf({ node }: ElementRef, session: string | undefined): Promise<Point> {
        const { quads } = (await this.send("DOM.getContentQuads", { backendNodeId: node }, session)) as { quads: number[][] };
        const [quad] = quads;

        if (quad === undefined) {
            throw new DriverError("That element is not visible.");
        }

        return { x: Math.round(((quad[0] ?? 0) + (quad[4] ?? 0)) / 2), y: Math.round(((quad[1] ?? 0) + (quad[5] ?? 0)) / 2) };
    }

    private async attach(): Promise<void> {
        const { debugger: protocol } = this.contents;

        if (this.isAttached && protocol.isAttached()) {
            return;
        }

        this.sessions.clear();
        protocol.removeAllListeners("message");
        protocol.on("message", (_event, method, parameters: { sessionId?: string; targetInfo?: { targetId: string; type: string } }) => {
            const { sessionId, targetInfo } = parameters;

            switch (method) {
                case "Page.fileChooserOpened": {
                    this.wantsFile = true;
                    break;
                }
                case "Page.frameAttached": {
                    this.framesAdded += 1;
                    break;
                }
                case "Target.attachedToTarget": {
                    if (sessionId !== undefined && targetInfo?.type === "iframe") {
                        this.sessions.set(targetInfo.targetId, sessionId);
                        void this.prepareFrame(sessionId);
                    }

                    break;
                }
                case "Target.detachedFromTarget": {
                    for (const [frame, session] of this.sessions) {
                        if (session === sessionId) {
                            this.sessions.delete(frame);
                        }
                    }

                    break;
                }
                default: {
                    break;
                }
            }
        });

        try {
            protocol.attach("1.3");
        } catch {
            throw new DriverError("The page cannot be driven right now.");
        }

        this.isAttached = true;
        await this.prepare(undefined);
    }

    /** Makes one process of the page ready: the frames in it are found, and a click there opens no file dialog on the person's screen. */
    private async prepare(session: string | undefined): Promise<void> {
        await this.send("Page.enable", {}, session);
        await this.send("Page.setInterceptFileChooserDialog", { enabled: true }, session);
        await this.send("DOM.enable", {}, session);
        await this.send("Accessibility.enable", {}, session);
        await this.send("Target.setAutoAttach", { autoAttach: true, flatten: true, waitForDebuggerOnStart: false }, session);
    }

    private async prepareFrame(session: string): Promise<void> {
        try {
            await this.prepare(session);
        } catch {
            // It went away again.
        }
    }

    private sessionOf(frame: string | undefined): string | undefined {
        const session = frame === undefined ? undefined : this.sessions.get(frame);

        if (frame !== undefined && session === undefined) {
            throw new DriverError(CHANGED);
        }

        return session;
    }

    /** Whether a click at the point reaches the element, in its own process and through every frame it is in. */
    private async isHit(element: ElementRef, point: Point): Promise<boolean> {
        // This one command counts from the top of the document, every other from the top of what is seen of it.
        const hitAt = async ({ x, y }: Point, session: string | undefined): Promise<number> => {
            const { cssLayoutViewport: view } = (await this.send("Page.getLayoutMetrics", {}, session)) as { cssLayoutViewport: { pageX: number; pageY: number } };
            const { backendNodeId } = (await this.send(
                "DOM.getNodeForLocation",
                { x: Math.round(x + view.pageX), y: Math.round(y + view.pageY) },
                session,
            )) as { backendNodeId: number };

            return backendNodeId;
        };
        const hit = await hitAt(point, this.sessionOf(element.process));

        const isOwn = hit === element.node || (await this.run(element, IS_HIT, [{ node: hit }])) === true;

        if (!isOwn) {
            return false;
        }

        let at = point;
        let frame = element.process;

        while (frame !== undefined) {
            const owner = this.owners.get(frame);

            if (owner === undefined) {
                return false;
            }

            // eslint-disable-next-line no-await-in-loop -- from the inside out
            const corner = await this.cornerOf(owner);

            at = { x: corner.x + at.x, y: corner.y + at.y };

            // eslint-disable-next-line no-await-in-loop -- as above
            if ((await hitAt(at, this.sessionOf(owner.process))) !== owner.node) {
                return false;
            }

            frame = owner.process;
        }

        return true;
    }

    /** A point that one process counts from its own corner, as the whole page counts it. */
    private async onPage(point: Point, process: string | undefined): Promise<Point> {
        let { x, y } = point;
        let frame = process;

        while (frame !== undefined) {
            const owner = this.owners.get(frame);

            if (owner === undefined) {
                throw new DriverError(CHANGED);
            }

            // eslint-disable-next-line no-await-in-loop -- from the inside out
            const corner = await this.cornerOf(owner);

            x += corner.x;
            y += corner.y;
            frame = owner.process;
        }

        return { x: Math.round(x), y: Math.round(y) };
    }

    /** Every place on the page that is not to be seen in a picture. */
    private async covers(everyField: boolean): Promise<Box[]> {
        return await findCovers(
            {
                onEach: async (place, script, nodes) => await this.runEach(place, script, nodes),
                processes: new Set(this.sessions.keys()),
                rootOf: async (process) => {
                    const [own] = await this.documentsOf(this.sessionOf(process));

                    if (own === undefined) {
                        throw new DriverError(CHANGED);
                    }

                    return own.id;
                },
                send: async (method, parameters, process) => await this.send(method, parameters, this.sessionOf(process)),
            },
            ({ attributes, kind, node, process }) => {
                const field = fieldKey(node, process);

                if (kind !== "editable" && isSecretField(attributes)) {
                    this.secret.add(field);
                }

                return everyField || this.secret.has(field) || (this.isTheirs && !this.typed.has(field));
            },
        );
    }

    /** Where a frame's content begins, in the coordinates of the process its element is in. */
    private async cornerOf({ node, process }: { node: number; process: string | undefined }): Promise<Point> {
        const { model } = (await this.send("DOM.getBoxModel", { backendNodeId: node }, this.sessionOf(process))) as { model: { content: number[] } };

        return { x: model.content[0] ?? 0, y: model.content[1] ?? 0 };
    }

    /** What but the element's own frames is near the point, in every document around it, for as long as the page is looked at: `""` for nothing. */
    private async nearPoint(element: ElementRef, point: Point): Promise<string> {
        const count = rounds();
        const checks: Promise<unknown>[] = [];
        // The point as each process counts it, and the element or frame the document is looked at from.
        let at = point;
        let anchor: { document: string; node: number; process: string | undefined } = element;

        for (;;) {
            const isHolder = anchor !== element;
            const owner = this.owners.get(anchor.document);
            // A frame in the same process counts from the corner of that process, a document from its own.
            // eslint-disable-next-line no-await-in-loop -- from the inside out
            const corner = owner === undefined ? { x: 0, y: 0 } : await this.cornerOf(owner);
            const isOwnProcess = anchor.document === anchor.process;
            const inside = owner === undefined || isOwnProcess ? at : { x: at.x - corner.x, y: at.y - corner.y };
            // eslint-disable-next-line no-await-in-loop -- as above
            const frames = await this.framesIn(anchor);

            checks.push(
                this.run(anchor, IS_CLEAR, [{ value: inside.x }, { value: inside.y }, { value: count }, { value: isHolder }, ...frames.map((node) => { return { node }; })]),
            );

            if (owner === undefined) {
                break;
            }

            at = isOwnProcess ? { x: corner.x + at.x, y: corner.y + at.y } : at;
            anchor = owner;
        }

        const results = await Promise.all(checks);

        return String(results.find((result) => result !== "") ?? "");
    }

    /** The elements that hold the frames of one document, wherever in it they are. */
    private async framesIn({ document, process }: { document: string; process: string | undefined }): Promise<number[]> {
        const session = this.sessionOf(process);
        const documents = await this.documentsOf(session);
        const holders: number[] = [];
        const objectOf = await this.worldOf({ document, process });

        // A frame with a process of its own does not say where it belongs: one that is not in this document has no element here.
        const ids = [...documents.filter(({ parent }) => parent === document).map(({ id }) => id), ...this.sessions.keys()];

        const wanted = new Set(ids);

        for (const id of wanted) {
            try {
                // eslint-disable-next-line no-await-in-loop -- a few of them
                const { backendNodeId } = (await this.send("DOM.getFrameOwner", { frameId: id }, session)) as { backendNodeId: number };

                // eslint-disable-next-line no-await-in-loop -- as above
                await objectOf(backendNodeId);
                holders.push(backendNodeId);
            } catch {
                // Not in this document.
            }
        }

        return holders;
    }

    private async needKeyboard(element: ElementRef): Promise<void> {
        const count = rounds();
        const holders: { document: string; node: number; process: string | undefined }[] = [element];

        // A frame keeps its own idea of what has the keyboard while another one has it: each document around it has to agree.
        for (let owner = this.owners.get(element.document); owner !== undefined; owner = this.owners.get(owner.document)) {
            holders.push(owner);
        }

        const kept = await Promise.all(holders.map(async (holder) => await this.run(holder, KEEPS_KEYBOARD, [{ value: count }])));

        if (kept.some((result) => result !== true)) {
            throw new DriverError("The page moved the keyboard away from that element, so nothing more was typed.");
        }
    }

    /** Finds nodes of a document as the scripts see them, all in one world. Rejects for a node of another document. */
    private async worldOf({ document, process }: { document: string; process: string | undefined }): Promise<(node: number) => Promise<string>> {
        const session = this.sessionOf(process);
        const { executionContextId } = (await this.send("Page.createIsolatedWorld", { frameId: document }, session)) as { executionContextId: number };

        return async (node) => {
            const { object } = (await this.send("DOM.resolveNode", { backendNodeId: node, executionContextId }, session)) as { object: { objectId: string } };

            return object.objectId;
        };
    }

    /** Runs one of our scripts on an element. */
    private async run(
        element: { document: string; node: number; process: string | undefined },
        script: string,
        passed: ({ node: number } | { value: boolean | number | string })[],
    ): Promise<unknown> {
        const objectOf = await this.worldOf(element);
        const objectId = await objectOf(element.node);
        const values = await Promise.all(passed.map(async (item) => ("value" in item ? item : { objectId: await objectOf(item.node) })));

        return await this.callOn(objectId, script, values, element.process);
    }

    /** Runs one of our scripts on each of some nodes of a document. */
    private async runEach(place: { document: string; process: string | undefined }, script: string, nodes: number[]): Promise<unknown[]> {
        if (nodes.length === 0) {
            return [];
        }

        const objectOf = await this.worldOf(place);

        return await Promise.all(nodes.map(async (node) => await this.callOn(await objectOf(node), script, [], place.process)));
    }

    private async callOn(objectId: string, script: string, values: object[], process: string | undefined): Promise<unknown> {
        const { exceptionDetails, result } = (await this.send(
            "Runtime.callFunctionOn",
            { arguments: values, awaitPromise: true, functionDeclaration: script, objectId, returnByValue: true },
            this.sessionOf(process),
        )) as { exceptionDetails?: unknown; result: { value?: unknown } };

        return exceptionDetails === undefined ? result.value : undefined;
    }

    /** The documents one process holds, with their sites: its own first. */
    private async documentsOf(session: string | undefined): Promise<FrameDocument[]> {
        interface Entry {
            childFrames?: Entry[];
            frame: { id: string; parentId?: string; securityOrigin: string };
        }

        const { frameTree } = (await this.send("Page.getFrameTree", {}, session)) as { frameTree: Entry };
        const listed: FrameDocument[] = [];
        const list = ({ childFrames, frame }: Entry): void => {
            const origin = URL.parse(frame.securityOrigin)?.origin ?? "null";

            listed.push({ id: frame.id, origin: origin === "null" ? "an unnamed page" : origin, parent: frame.parentId });

            const inner = childFrames ?? [];

            for (const child of inner) {
                list(child);
            }
        };

        list(frameTree);

        return listed;
    }

    private async frameTree(document: string, origin: string, process: string | undefined, budget: { left: number }): Promise<FrameTree> {
        const session = this.sessionOf(process);
        const { isPart, nodes } = await this.nodesOf(document, session);
        const documents = await this.documentsOf(session);
        const children = new Map<number, FrameTree>();

        for (const node of nodes) {
            const owner = node.role?.value === "Iframe" && budget.left > 0 ? node.backendDOMNodeId : undefined;

            if (owner !== undefined) {
                // eslint-disable-next-line no-param-reassign -- one budget for the whole page
                budget.left -= 1;

                // eslint-disable-next-line no-await-in-loop -- one frame after the other
                const inner = await this.innerTree({ document, node: owner, process }, documents, budget);

                if (inner !== undefined) {
                    children.set(owner, inner);
                }
            }
        }

        return { children, document, hidden: await this.hiddenFields(nodes, { document, process }), isPart, isTheirs: this.isTheirs, nodes, origin, process };
    }

    /** The tree inside a frame element, from the frame's own session when it has a process of its own. */
    private async innerTree(
        owner: { document: string; node: number; process: string | undefined },
        documents: FrameDocument[],
        budget: { left: number },
    ): Promise<FrameTree | undefined> {
        const { node: holder, process } = owner;

        try {
            const { node } = (await this.send("DOM.describeNode", { backendNodeId: holder }, this.sessionOf(process))) as { node: { frameId?: string } };
            const { frameId } = node;

            if (frameId === undefined) {
                return undefined;
            }

            this.owners.set(frameId, owner);

            const own = this.sessions.get(frameId);

            if (own === undefined) {
                return await this.frameTree(frameId, documents.find(({ id }) => id === frameId)?.origin ?? "an unnamed page", process, budget);
            }

            const [inner] = await this.documentsOf(own);

            return inner === undefined ? undefined : await this.frameTree(inner.id, inner.origin, frameId, budget);
        } catch {
            // The frame went away while the page was read.
            return undefined;
        }
    }

    /** The fields whose content is a secret, or was typed by the person. */
    private async hiddenFields(nodes: AxNode[], place: { document: string; process: string | undefined }): Promise<Set<number>> {
        const { process } = place;
        const hidden = new Set<number>();
        const filled = nodes.flatMap(({ backendDOMNodeId: id, role, value }) =>
            // A list says nothing itself, but its options say which of them is chosen.
            id !== undefined && FIELDS.has(String(role?.value)) && (role?.value === "listbox" || String(value?.value ?? "") !== "") ? [id] : [],
        );

        const dots = await this.runEach(place, HAS_DOTS, filled);

        for (const [index, id] of filled.entries()) {
            // eslint-disable-next-line no-await-in-loop -- a page has a few of them
            const { node } = (await this.send("DOM.describeNode", { backendNodeId: id }, this.sessionOf(process))) as { node: { attributes?: string[] } };
            const field = fieldKey(id, process);

            // A field the script gave no answer for counts as one with dots.
            if (dots[index] !== false || isSecretField(node.attributes ?? [])) {
                this.secret.add(field);
            }

            if (this.secret.has(field) || (this.isTheirs && !this.typed.has(field))) {
                hidden.add(id);
            }
        }

        return hidden;
    }

    /** A document's accessibility tree: whole, or for a very large one its beginning, so it does not take the app's memory. */
    private async nodesOf(document: string, session: string | undefined): Promise<{ isPart: boolean; nodes: AxNode[] }> {
        const { executionContextId } = (await this.send("Page.createIsolatedWorld", { frameId: document }, session)) as { executionContextId: number };
        const { result } = (await this.send(
            "Runtime.evaluate",
            { contextId: executionContextId, expression: MEASURE, returnByValue: true },
            session,
        )) as { result: { value: { elements: number; text: number } } };
        const { elements, text } = result.value;
        const { nodes: count } = (await this.send("Memory.getDOMCounters", {}, session)) as { nodes: number };

        if (elements > MAX_ELEMENTS || text > MAX_TEXT) {
            throw new DriverError("This page is too large to be read.");
        }

        if (elements <= WHOLE_ELEMENTS && count <= WHOLE_NODES) {
            const { nodes } = (await this.send("Accessibility.getFullAXTree", { frameId: document }, session)) as { nodes: AxNode[] };

            return { isPart: false, nodes };
        }

        const { node: root } = (await this.send("Accessibility.getRootAXNode", { frameId: document }, session)) as { node: AxNode };
        const nodes = [root];
        const open = [root];

        while (open.length > 0 && nodes.length < MAX_NODES) {
            const next = open.pop();

            if (next?.childIds !== undefined && next.childIds.length > 0 && next.childIds.length <= MAX_CHILDREN) {
                // eslint-disable-next-line no-await-in-loop -- in the order of the page
                const { nodes: found } = (await this.send("Accessibility.getChildAXNodes", { frameId: document, id: next.nodeId }, session)) as {
                    nodes: AxNode[];
                };
                const children = found.slice(0, MAX_NODES - nodes.length);

                nodes.push(...children);
                open.push(...children.toReversed());
            }
        }

        return { isPart: true, nodes };
    }

    /** Sends one input, unless the agent may do no more. */
    private async input(method: string, parameters: object, session?: string): Promise<void> {
        this.call.mayGoOn();
        await this.sendInput(method, parameters, session);
    }

    /** Sends one input. A page that answers it with a dialog says it is done only once the dialog is closed, which is the person's to do. */
    private async sendInput(method: string, parameters: object, session: string | undefined): Promise<void> {
        await this.unlessAsking(this.send(method, parameters, session));
    }

    /** What the page answers, or `ASKED` as soon as it waits for the person: whatever it was doing for us ends only with their answer. */
    private async unlessAsking<Result>(answer: Promise<Result>): Promise<Result | typeof ASKED> {
        const progress = { isDone: false };
        const answered = async (): Promise<Result> => {
            try {
                return await answer;
            } finally {
                progress.isDone = true;
            }
        };
        const untilAsking = async (): Promise<typeof ASKED> => {
            while (!progress.isDone && !this.call.isAsking()) {
                // eslint-disable-next-line no-await-in-loop -- waits for the page
                await wait(POLL_MS);
            }

            // Done meanwhile: the other one has the answer.
            return progress.isDone ? await new Promise<never>(() => {}) : ASKED;
        };

        return await Promise.race([answered(), untilAsking()]);
    }

    private async send(method: string, parameters: object = {}, session?: string): Promise<unknown> {
        const timer: { id?: NodeJS.Timeout } = {};

        try {
            return await Promise.race([
                this.contents.debugger.sendCommand(method, parameters, session),
                new Promise((_resolve, reject) => {
                    timer.id = setTimeout(() => reject(new DriverError("The page does not respond.")), COMMAND_MS);
                }),
            ]);
        } catch (error) {
            // The protocol's own words can quote the page.
            throw error instanceof DriverError ? error : new DriverError("The page changed, or does not allow that.");
        } finally {
            clearTimeout(timer.id);
        }
    }
}
