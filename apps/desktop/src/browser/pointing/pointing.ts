/**
 * A person pointing at places of the page in a tab, writing a note on each. While it is on, our own view (`window/picker.ts`) lies over the
 * page and takes every click and key; the page is asked about a place through `PageDriver`, and draws nothing for it. The notes wait here, in
 * memory only, until the person puts them in the message box or discards them.
 *
 * Electron's views and the driver are injected, so every rule here is tested against fakes.
 */
import { randomUUID } from "node:crypto";

import type { PageDriver } from "../agent/driver.js";
import type { Box, Size } from "../layout.js";
import type { Images, Shot } from "./crop.js";
import { pictureOf } from "./crop.js";
import type { NoteResult, NoteSpot, PageNote, PageNoteBatch } from "./notes.js";
import { NO_ANSWER, NOTE_RESULTS, PAGE_NOTE_LIMITS, RESULT_WORDS } from "./notes.js";
import type { PageWords } from "./spot.js";
import { glanceLabel, pageWords, spotWords } from "./spot.js";

/** How long the site has to say what became of a batch. */
export const ANSWER_MS = 30_000;

const BUSY_AGENT = "An agent is still working in this page. Try again when it is done.";
const NO_POINTING = "This page cannot be pointed at right now.";
const MOVING = "The page keeps moving. Try again.";
const TOO_LARGE = "The picture of this place is too large.";
const NOT_READ = "Nothing could be read at that place. Try again.";
const FULL = `At most ${String(PAGE_NOTE_LIMITS.notes)} notes. Put them in the message first.`;

export type PointDriver = Pick<
    PageDriver,
    "boxOf" | "describe" | "document" | "glance" | "holdKeys" | "holdsKeys" | "picture" | "releaseKeys" | "spotAt" | "startPointing" | "stopPointing" | "wheel"
>;

/** The tab that is pointed at. */
export interface PointTarget {
    driver: PointDriver;
    /** The page waits for the person: a login, a dialog, a permission, a certificate. */
    isAsking: () => boolean;
    /** The page in the tab, to tell another one put in its place from it: a tab's page is put away and opened again. */
    page?: object;
    tabId: string;
    title: () => string;
    url: () => string;
    /** The dots of our view for each of the page's. */
    zoom: () => number;
}

export interface Outline {
    box: Box;
    label: string;
}

export interface Card {
    id: string;
    page: PageWords;
    picture: Shot;
    /** Where the place is on our view, so the card opens beside it. */
    place: Box;
    spot: NoteSpot;
}

export interface WaitingNote {
    id: string;
    note: string;
    page: PageWords;
    picture: Shot;
    spot: NoteSpot;
}

export interface PointingState {
    card?: Card;
    isActive: boolean;
    isSending: boolean;
    /** A start is not there yet, and may wait for an agent's call: our view is not over the page. */
    isWaiting: boolean;
    message: string;
    notes: WaitingNote[];
}

export interface PointingOptions {
    /** Refuses the agents' calls on the tab, and waits for one under way. `false` when it did not end in time. */
    agents: (tabId: string, isOn: boolean) => Promise<boolean>;
    /** Tells the site a batch waits for it. */
    deliver: () => void;
    images: Images;
    onChange: () => void;
    onOutline: (outline: Outline | undefined) => void;
    /** Our view over the page: there while pointing. */
    picker: { close: (isChosen: boolean) => void; open: () => void };
}

interface Session {
    card?: Card;
    target: PointTarget;
}

interface Pending {
    batch: PageNoteBatch;
    ids: string[];
    isTaken: boolean;
    timer: NodeJS.Timeout;
}

const isSameBox = (a: Box, b: Box): boolean => Math.abs(a.x - b.x) <= 1 && Math.abs(a.y - b.y) <= 1 && Math.abs(a.width - b.width) <= 1 && Math.abs(a.height - b.height) <= 1;

const scaled = ({ height, width, x, y }: Box, by: number): Box => {
    return { height: height * by, width: width * by, x: x * by, y: y * by };
};

const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/**
 * A place the picker names: a point of its view, or a box in it, counted by a view at `zoom` times its size. Anything else, or outside the view,
 * is nothing.
 */
export const readPlace = (value: unknown, view: Size, zoom = 1): Box | undefined => {
    const { height = 0, width = 0, x, y } = (value ?? {}) as Partial<Record<keyof Box, unknown>>;

    if (!isNumber(x) || !isNumber(y) || !isNumber(width) || !isNumber(height) || x < 0 || y < 0 || width < 0 || height < 0) {
        return undefined;
    }

    const place = scaled({ height, width, x, y }, zoom);

    return place.x + place.width <= view.width && place.y + place.height <= view.height ? place : undefined;
};

export class Pointing {
    private session: Session | undefined;

    /** A start on its way: waiting for an agent's call, then attaching. */
    private starting: { isAttaching: boolean; target: PointTarget } | undefined;

    /** The page whose keys are held back (`PageDriver.holdKeys`) since pointing ended without the person choosing it. */
    private held: Pick<PointTarget, "driver" | "tabId"> | undefined;

    /** Moves with every start and end: what was under way for another one is dropped. */
    private turn = 0;

    /** Moves with every page: an outline or a card asked of the one before is dropped. */
    private page = 0;

    private notes: WaitingNote[] = [];

    private pending: Pending | undefined;

    private message = "";

    private isListening = false;

    private isPicking = false;

    private isLooking = false;

    private wanted: Box | undefined;

    private lastPoint: { x: number; y: number } | undefined;

    public constructor(private readonly options: PointingOptions) {}

    public get listening(): boolean {
        return this.isListening;
    }

    /** The tab that is pointed at, or about to be. */
    public get tab(): string | undefined {
        return (this.session ?? this.starting)?.target.tabId;
    }

    /** Whether it is this very page that is pointed at, or about to be. */
    public isOnPage(page: object): boolean {
        return (this.session ?? this.starting)?.target.page === page;
    }

    /** Whether the person points at the tab, or its keys are held back: it must not bring another page to the front then. */
    public isPointedAt(tabId: string): boolean {
        return this.tab === tabId || this.isHeld(tabId);
    }

    public isHeld(tabId: string): boolean {
        return this.held?.tabId === tabId && this.held.driver.holdsKeys;
    }

    /** The person switched or closed a tab, closed the panel, or sent a tab somewhere: nothing is held any more. */
    public release(): void {
        if (this.held === undefined) {
            return;
        }

        this.dropHold();
        this.options.onChange();
    }

    /**
     * The page the panel shows now. Held keys go with the screen: a page that closed itself, or anything else but the person (`release`), put
     * this one there.
     */
    public shows(page: Pick<PointTarget, "driver" | "tabId"> | undefined): void {
        const { held } = this;

        if (page === undefined || held?.driver.holdsKeys !== true || page.driver === held.driver) {
            return;
        }

        this.dropHold();
        this.hold(page);
    }

    public state(): PointingState {
        return {
            ...(this.session?.card !== undefined && { card: this.session.card }),
            isActive: this.session !== undefined,
            isSending: this.pending !== undefined,
            isWaiting: this.starting !== undefined,
            message: this.message,
            notes: this.notes,
        };
    }

    /** The site said whether it takes notes. One that stopped listening has not taken what it was told of. */
    public listen(isListening: boolean): void {
        this.isListening = isListening;

        if (!isListening) {
            this.dropPending();
        }

        this.options.onChange();
    }

    public async start(target: PointTarget): Promise<void> {
        if (!this.isListening || this.tab !== undefined || this.pending !== undefined) {
            return;
        }

        this.turn += 1;

        const { turn } = this;
        const starting = { isAttaching: false, target };

        this.starting = starting;
        this.message = "";
        this.options.onChange();

        const isFree = await this.options.agents(target.tabId, true);

        // Stopped meanwhile: `stop` has let go of all of it, and a newer start may be under way for the same tab.
        if (turn !== this.turn) {
            return;
        }

        if (!isFree) {
            await this.giveUp(target.tabId, BUSY_AGENT);

            return;
        }

        starting.isAttaching = true;

        try {
            await target.driver.startPointing(target.isAsking);
        } catch {
            if (turn === this.turn) {
                await this.giveUp(target.tabId, NO_POINTING);
            }

            return;
        }

        if (turn !== this.turn) {
            return;
        }

        this.starting = undefined;
        this.session = { target };
        this.options.picker.open();
        this.options.onChange();
    }

    /**
     * Pointing ends. The notes stay. Unless the person chose it, the page's keys are held back: the person may still be typing what was for our
     * view, and the page reloads or takes the keyboard as it likes.
     */
    public stop({ isChosen = false } = {}): void {
        const { session, starting } = this;
        const target = (session ?? starting)?.target;

        if (target === undefined) {
            return;
        }

        this.turn += 1;
        this.starting = undefined;
        this.session = undefined;
        this.wanted = undefined;
        this.lastPoint = undefined;
        this.message = "";

        if (session !== undefined) {
            this.options.picker.close(isChosen);
        }

        // A start that still waits for an agent's call has not attached: letting go would cut that call.
        if (session !== undefined || starting?.isAttaching === true) {
            target.driver.stopPointing();
            this.dropHold();

            if (!isChosen) {
                this.hold(target);
            }
        }

        // After the page is let go of, so no agent's call begins before.
        void this.options.agents(target.tabId, false);
        this.options.onChange();
    }

    /** Another page is in the tab: the outline goes, and so does a card whose picture is not there yet. */
    public navigated(): void {
        this.page += 1;
        this.wanted = undefined;
        this.options.onOutline(undefined);
    }

    /** What is under the mouse. One at a time; of those asked for meanwhile only the newest is looked at. */
    public async hover(place: Box): Promise<void> {
        if (this.session === undefined || this.session.card !== undefined) {
            return;
        }

        this.wanted = place;

        if (this.isLooking) {
            return;
        }

        this.isLooking = true;

        try {
            while (this.wanted !== undefined) {
                const next = this.wanted;

                this.wanted = undefined;
                // eslint-disable-next-line no-await-in-loop -- one look after the other
                await this.look(next);
            }
        } finally {
            this.isLooking = false;
        }
    }

    public async wheel(dx: unknown, dy: unknown): Promise<void> {
        const { session } = this;

        if (session === undefined || session.card !== undefined || !isNumber(dx) || !isNumber(dy)) {
            return;
        }

        const zoom = session.target.zoom();

        try {
            await session.target.driver.wheel(dx / zoom, dy / zoom, this.lastPoint);
        } catch {
            // The page changed; the next turn of the wheel is another one.
        }

        this.options.onOutline(undefined);
    }

    /** The place the person took, or the box they drew: a card opens with the picture exactly as it would go. */
    public async pick(place: Box): Promise<void> {
        const { session } = this;

        if (session === undefined || session.card !== undefined || this.isPicking) {
            return;
        }

        if (this.notes.length >= PAGE_NOTE_LIMITS.notes) {
            this.say(FULL);

            return;
        }

        this.isPicking = true;
        this.wanted = undefined;

        const { page, turn } = this;
        const isStale = (): boolean => turn !== this.turn || page !== this.page;

        try {
            const card = await this.cardOf(session.target, place);

            if (!isStale()) {
                if (typeof card === "string") {
                    this.say(card);
                } else {
                    session.card = card;
                    this.message = "";
                    this.options.onOutline(undefined);
                    this.options.onChange();
                }
            }
        } catch {
            if (!isStale()) {
                this.say(NOT_READ);
            }
        } finally {
            this.isPicking = false;
        }
    }

    public save(id: unknown, note: unknown): void {
        const card = this.session?.card;
        const words = typeof note === "string" ? note.trim() : "";

        if (words === "" || card === undefined || card.id !== id || words.length > PAGE_NOTE_LIMITS.note || this.notes.length >= PAGE_NOTE_LIMITS.notes) {
            return;
        }

        this.notes = [...this.notes, { id: card.id, note: words, page: card.page, picture: card.picture, spot: card.spot }];
        delete (this.session as Session).card;
        this.options.onChange();
    }

    public cancel(id: unknown): void {
        if (this.session?.card?.id !== id) {
            return;
        }

        delete (this.session as Session).card;
        this.options.onChange();
    }

    public remove(id: unknown): void {
        this.notes = this.notes.filter((note) => note.id !== id);
        this.options.onChange();
    }

    public discard(): void {
        this.dropPending();
        this.notes = [];
        this.message = "";
        this.options.onChange();
    }

    /** Pointing ends and the site is told a batch waits. The list empties only once the site says it took them. */
    public handOver(): void {
        // Not with a card open: what is typed in it would be lost with our view.
        if (!this.isListening || this.pending !== undefined || this.notes.length === 0 || this.session?.card !== undefined) {
            return;
        }

        this.stop({ isChosen: true });

        const notes: PageNote[] = this.notes.map(({ note, page, picture, spot }) => {
            return { note, page, picture, spot };
        });
        const timer = setTimeout(() => {
            this.pending = undefined;
            this.say(NO_ANSWER);
        }, ANSWER_MS);

        timer.unref();
        this.pending = { batch: { id: randomUUID(), notes }, ids: this.notes.map(({ id }) => id), isTaken: false, timer };
        this.message = "";
        this.options.onChange();
        this.options.deliver();
    }

    /** The batch that waits, given out once. */
    public take(): PageNoteBatch | undefined {
        if (this.pending === undefined || this.pending.isTaken) {
            return undefined;
        }

        this.pending.isTaken = true;

        return this.pending.batch;
    }

    public settle(payload: unknown): void {
        const { id, result } = (payload ?? {}) as { id?: unknown; result?: unknown };
        const { pending } = this;

        if (pending === undefined || !pending.isTaken || pending.batch.id !== id) {
            return;
        }

        const known: NoteResult | undefined = NOTE_RESULTS.find((candidate) => candidate === result);

        if (known === "added" || known === "added-without-pictures") {
            this.notes = this.notes.filter((note) => !pending.ids.includes(note.id));
        }

        this.dropPending();
        this.say(RESULT_WORDS[known ?? "unknown"]);
    }

    /** Nothing of the notes stays: another account, a cleared profile, a panel switched off. */
    public clear(): void {
        this.stop();
        this.discard();
    }

    /**
     * The panel goes away or its tabs do: pointing ends, the tabs are closed while the page's keys are still held (a held tab that closes itself is
     * told apart from any other), and then the hold goes too. The notes go unless they are kept for the window coming back.
     */
    public shutDown(closeTabs: () => void, { isKeepingNotes = false } = {}): void {
        if (isKeepingNotes) {
            this.stop();
        } else {
            this.clear();
        }

        closeTabs();
        this.release();
    }

    private hold(page: Pick<PointTarget, "driver" | "tabId">): void {
        this.held = page;
        page.driver.holdKeys(() => {
            this.held = undefined;
            this.options.onChange();
        });
    }

    private dropHold(): void {
        this.held?.driver.releaseKeys();
        this.held = undefined;
    }

    private dropPending(): void {
        clearTimeout(this.pending?.timer);
        this.pending = undefined;
    }

    private say(message: string): void {
        this.message = message;
        this.options.onChange();
    }

    private async giveUp(tabId: string, message: string): Promise<void> {
        this.starting = undefined;
        await this.options.agents(tabId, false);
        this.say(message);
    }

    private async look(place: Box): Promise<void> {
        const { session } = this;

        if (session === undefined) {
            return;
        }

        const { page, turn } = this;
        const zoom = session.target.zoom();
        const point = { x: place.x / zoom, y: place.y / zoom };
        let outline: Outline | undefined;

        this.lastPoint = point;

        try {
            const spot = await session.target.driver.spotAt(point);
            const glance = await session.target.driver.glance(spot);

            outline = { box: scaled(spot.box, zoom), label: glanceLabel(glance) };
        } catch {
            // Nothing there, or the page changed under it.
        }

        if (turn === this.turn && page === this.page && session.card === undefined) {
            this.options.onOutline(outline);
        }
    }

    private async cardOf(target: PointTarget, place: Box): Promise<Card | string> {
        const { driver } = target;
        const zoom = target.zoom();
        const { height, width, x, y } = scaled(place, 1 / zoom);
        const isArea = width > 0 && height > 0;
        const area = isArea ? { height, width, x, y } : undefined;
        const { document } = driver;
        const spot = await driver.spotAt({ x: x + width / 2, y: y + height / 2 });
        const facts = await driver.describe(spot, area);
        const before = await driver.boxOf(spot);
        const shown = await driver.picture({ everyField: true });

        // The picture is of the place that was looked at, or there is none.
        if (shown === undefined || driver.document !== document || !isSameBox(before, await driver.boxOf(spot))) {
            return MOVING;
        }

        const box = area ?? before;
        const picture = pictureOf(this.options.images, shown, box);

        if (picture === undefined) {
            return TOO_LARGE;
        }

        return {
            id: randomUUID(),
            page: pageWords(target.url(), target.title()),
            picture,
            place: scaled(box, zoom),
            spot: { ...spotWords(facts, spot.frameSite), height: Math.round(box.height), kind: isArea ? "area" : "element", width: Math.round(box.width) },
        };
    }
}
