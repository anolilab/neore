import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Spot, SpotFacts } from "../agent/spots";
import type { Images } from "./crop";
import { PAGE_NOTE_LIMITS } from "./notes";
import type { Outline, PointDriver, PointTarget } from "./pointing";
import { ANSWER_MS, Pointing, readPlace } from "./pointing";

const SPOT: Spot = { box: { height: 20, width: 100, x: 10, y: 10 }, document: "main", node: 1, owners: [], process: undefined };
const FACTS: SpotFacts = { classes: "", id: "order", isPrivate: false, name: "Place order", path: "button#order", role: "button", tag: "button", testId: "", text: "Place order" };

const picture = { bytes: 1000 };
const image = {
    crop: () => image,
    getSize: () => { return { height: 200, width: 320 }; },
    toBitmap: () => Buffer.alloc(200 * 320 * 4),
    toJPEG: () => Buffer.alloc(picture.bytes),
};
const images: Images = { createFromBitmap: () => image, createFromBuffer: () => image };

const page = { box: SPOT.box, document: 1, leaves: false, moves: false, shown: true };
const done: string[] = [];
/** What a held page is told when the person presses in it; undefined while it is not held. */
const keys: { pressed?: () => void } = {};
const driver: PointDriver = {
    boxOf: async () => page.box,
    describe: async () => FACTS,
    get document() {
        return page.document;
    },
    glance: async () => { return { name: "Place order", role: "button", tag: "button" }; },
    holdKeys: (onPressed) => {
        keys.pressed = onPressed;
    },
    get holdsKeys() {
        return keys.pressed !== undefined;
    },
    picture: async (options) => {
        done.push(`picture ${String(options?.everyField)}`);

        if (page.leaves) {
            page.document += 1;
        }

        if (page.moves) {
            page.box = { ...page.box, y: page.box.y + 20 };
        }

        return page.shown ? { covers: [], height: 600, png: Buffer.alloc(1), width: 800 } : undefined;
    },
    releaseKeys: () => {
        keys.pressed = undefined;
    },
    spotAt: async (point) => {
        done.push(`spot ${String(point.x)},${String(point.y)}`);

        return SPOT;
    },
    startPointing: async () => {
        done.push("start");
    },
    stopPointing: () => {
        done.push("stop");
    },
    wheel: async (dx, dy) => {
        done.push(`wheel ${String(dx)},${String(dy)}`);
    },
};
const target = (tabId = "tab-1"): PointTarget => {
    return { driver, isAsking: () => false, tabId, title: () => "Cart", url: () => "https://shop.example/cart?x=1", zoom: () => 2 };
};

const outlines: (Outline | undefined)[] = [];
const view = { closedByChoice: [] as boolean[], isOpen: false };
const agents = vi.fn(async (_tab: string, _isOn: boolean) => true);
const deliver = vi.fn();
const changed = vi.fn();

const create = (): Pointing => {
    const pointing = new Pointing({
        agents,
        deliver,
        images,
        onChange: changed,
        onOutline: (outline) => {
            outlines.push(outline);
        },
        picker: {
            close: (isChosen) => {
                view.closedByChoice.push(isChosen);
                view.isOpen = false;
            },
            open: () => {
                view.isOpen = true;
            },
        },
    });

    pointing.listen(true);

    return pointing;
};

const noted = async (pointing: Pointing, note = "Too close"): Promise<void> => {
    await pointing.pick({ height: 0, width: 0, x: 40, y: 30 });
    pointing.save(pointing.state().card?.id, note);
};

const pointing = async (): Promise<Pointing> => {
    const made = create();

    await made.start(target());

    return made;
};

beforeEach(() => {
    done.length = 0;
    outlines.length = 0;
    view.isOpen = false;
    view.closedByChoice.length = 0;
    delete keys.pressed;
    picture.bytes = 1000;
    Object.assign(page, { box: SPOT.box, document: 1, leaves: false, moves: false, shown: true });
    vi.clearAllMocks();
});

afterEach(() => {
    vi.useRealTimers();
});

describe("pointing at a page", () => {
    it("is not offered until the site listens", async () => {
        const made = create();

        made.listen(false);
        await made.start(target());

        expect(made.tab).toBeUndefined();
        expect(done).toEqual([]);
    });

    it("refuses the agents first, then attaches, then puts our view over the page", async () => {
        const made = await pointing();

        expect(agents).toHaveBeenCalledWith("tab-1", true);
        expect(done).toEqual(["start"]);
        expect(view.isOpen).toBe(true);
        expect(made.state().isActive).toBe(true);
    });

    it("does not start while an agent's call does not end, and says so", async () => {
        agents.mockResolvedValueOnce(false);

        const made = await pointing();

        expect(done).toEqual([]);
        expect(view.isOpen).toBe(false);
        expect(made.state().message).toContain("agent");
    });

    it("ends without a trace when stopped while it waited", async () => {
        let free = (_value: boolean): void => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the lib this compiles against has no `withResolvers`
        const promise = new Promise<boolean>((resolve) => {
            free = resolve;
        });

        agents.mockImplementationOnce(async () => await promise);

        const made = create();
        const starting = made.start(target());

        made.stop();
        free(true);
        await starting;

        expect(done).toEqual([]);
        expect(view.isOpen).toBe(false);
        expect(agents).toHaveBeenLastCalledWith("tab-1", false);
    });

    it("keeps the agents refused when it is stopped and started again while the first start still waits", async () => {
        let free = (_value: boolean): void => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the lib this compiles against has no `withResolvers`
        const waiting = new Promise<boolean>((resolve) => {
            free = resolve;
        });

        agents.mockImplementationOnce(async () => await waiting);

        const made = create();
        const first = made.start(target());

        made.stop();
        await made.start(target());
        free(true);
        await first;

        // The first start ran its course and gave nothing back that is the second one's.
        expect(agents.mock.calls.map(([, isOn]) => isOn)).toEqual([true, false, true]);
        expect(made.state().isActive).toBe(true);
        expect(done).toEqual(["start"]);
    });

    it("lets go of the page and then takes agents' calls again when it ends", async () => {
        const made = await pointing();

        made.stop();

        expect(done).toEqual(["start", "stop"]);
        expect(agents).toHaveBeenLastCalledWith("tab-1", false);
        expect(view.isOpen).toBe(false);
    });

    it("looks up a place in the page's own measure and covers every field in its picture", async () => {
        const made = await pointing();

        await made.pick({ height: 0, width: 0, x: 40, y: 30 });

        expect(done).toContain("spot 20,15");
        expect(done).toContain("picture true");
        expect(made.state().card).toMatchObject({
            page: { address: "https://shop.example/cart?x=…", title: "Cart" },
            spot: { height: 20, kind: "element", name: "Place order", width: 100 },
        });
    });

    it("takes a box the person drew as an area", async () => {
        const made = await pointing();

        await made.pick({ height: 80, width: 200, x: 20, y: 20 });

        expect(done).toContain("spot 60,30");
        expect(made.state().card?.spot).toMatchObject({ height: 40, kind: "area", width: 100 });
    });

    it("keeps no note without its picture", async () => {
        const made = await pointing();

        page.shown = false;
        await made.pick({ height: 0, width: 0, x: 40, y: 30 });

        expect(made.state().card).toBeUndefined();
        expect(made.state().message).toBe("The page keeps moving. Try again.");

        page.shown = true;
        page.moves = true;
        await made.pick({ height: 0, width: 0, x: 40, y: 30 });

        expect(made.state().card).toBeUndefined();

        // Another document in the same place, before anyone said it went somewhere.
        page.moves = false;
        page.leaves = true;
        await made.pick({ height: 0, width: 0, x: 40, y: 30 });

        expect(made.state().card).toBeUndefined();
        expect(made.state().message).toBe("The page keeps moving. Try again.");
    });

    it("says it waits from the start until there is a session, through the wait for an agent's call and the attach", async () => {
        let free = (_value: boolean): void => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the lib this compiles against has no `withResolvers`
        const waiting = new Promise<boolean>((resolve) => {
            free = resolve;
        });

        agents.mockImplementationOnce(async () => await waiting);

        let attached = (): void => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- as above
        const attaching = new Promise<void>((resolve) => {
            attached = resolve;
        });
        const slow = { ...target(), driver: { ...driver, startPointing: async () => await attaching } };
        const made = create();
        const starting = made.start(slow);

        expect(made.state()).toMatchObject({ isActive: false, isWaiting: true });

        free(true);
        await vi.waitFor(() => expect(agents).toHaveResolved());

        expect(made.state()).toMatchObject({ isActive: false, isWaiting: true });

        attached();
        await starting;

        expect(made.state()).toMatchObject({ isActive: true, isWaiting: false });
    });

    it("hands nothing over while a card is open, whose words would be lost", async () => {
        const made = await pointing();

        await noted(made);
        await made.pick({ height: 0, width: 0, x: 40, y: 30 });
        made.handOver();

        expect(made.state()).toMatchObject({ isActive: true, isSending: false });
        expect(deliver).not.toHaveBeenCalled();
    });

    it("needs a character of a note, and takes at most ten notes", async () => {
        const made = await pointing();

        await made.pick({ height: 0, width: 0, x: 40, y: 30 });
        made.save(made.state().card?.id, ' '.repeat(3));
        made.save(made.state().card?.id, "x".repeat(PAGE_NOTE_LIMITS.note + 1));
        made.save("another", "Too close");

        expect(made.state().notes).toEqual([]);

        made.save(made.state().card?.id, "  Too close  ");

        expect(made.state().notes).toMatchObject([{ note: "Too close" }]);

        for (let index = 0; index < 12; index += 1) {
            // eslint-disable-next-line no-await-in-loop -- one note after the other
            await noted(made);
        }

        expect(made.state().notes).toHaveLength(PAGE_NOTE_LIMITS.notes);
    });

    it("keeps the notes across a reload and the end of pointing, and drops a card that has no picture yet", async () => {
        const made = await pointing();

        await noted(made);
        await made.hover({ height: 0, width: 0, x: 40, y: 30 });

        expect(outlines.at(-1)).toMatchObject({ label: "button “Place order”" });

        // The page is the same document as far as the picture can tell: only the navigation itself drops the card.
        const picking = made.pick({ height: 0, width: 0, x: 40, y: 30 });

        made.navigated();
        await picking;

        expect(made.state().card).toBeUndefined();
        expect(outlines.at(-1)).toBeUndefined();

        made.stop();

        expect(made.state().notes).toHaveLength(1);
    });

    it("knows the very page it points at, and not another put in the tab", async () => {
        const page = {};
        const made = create();

        await made.start({ ...target(), page });

        expect(made.isOnPage(page)).toBe(true);
        expect(made.isOnPage({})).toBe(false);

        made.stop();

        expect(made.isOnPage(page)).toBe(false);
    });

    it("looks at one place at a time, and of those asked for meanwhile only at the newest", async () => {
        const made = await pointing();

        done.length = 0;
        await Promise.all([10, 20, 30].map(async (x) => await made.hover({ height: 0, width: 0, x, y: 30 })));

        // Half the place: the target is zoomed by 2.
        expect(done.filter((step) => step.startsWith("spot "))).toEqual(["spot 5,15", "spot 15,15"]);
    });

    it("shuts down in order: pointing ends, the tabs close with the keys still held, then the hold goes", async () => {
        const made = await pointing();
        const heldWhenClosed: boolean[] = [];

        await noted(made);
        made.shutDown(() => {
            heldWhenClosed.push(keys.pressed !== undefined);
        });

        expect(heldWhenClosed).toEqual([true]);
        expect(keys.pressed).toBeUndefined();
        expect(made.tab).toBeUndefined();
        expect(made.state().notes).toEqual([]);
    });

    it("keeps the notes through a shut down that is only the window's", async () => {
        const made = await pointing();

        await noted(made);
        made.shutDown(() => {}, { isKeepingNotes: true });

        expect(made.state().notes).toHaveLength(1);
        expect(keys.pressed).toBeUndefined();
    });

    it("forgets everything when it is cleared", async () => {
        const made = await pointing();

        await noted(made);
        made.handOver();
        made.clear();

        expect(made.state()).toMatchObject({ isActive: false, isSending: false, notes: [] });
        expect(made.take()).toBeUndefined();
    });
});

/** A page the panel puts on screen while another one is held. */
const createNext = () => {
    const held = { is: false };

    return {
        driver: {
            ...driver,
            holdKeys: () => {
                held.is = true;
            },
            get holdsKeys() {
                return held.is;
            },
            releaseKeys: () => {
                held.is = false;
            },
        },
        tabId: "tab-2",
    };
};

describe("the page's keys after pointing ends", () => {
    it("are held back after an end the person did not choose", async () => {
        const made = await pointing();

        made.stop();

        expect(view.closedByChoice).toEqual([false]);
        expect(made.isHeld("tab-1")).toBe(true);
        expect(made.isPointedAt("tab-1")).toBe(true);
        expect(made.isPointedAt("tab-2")).toBe(false);
    });

    it("are the page's after Done or a hand-over", async () => {
        const made = await pointing();

        made.stop({ isChosen: true });

        expect(made.isPointedAt("tab-1")).toBe(false);
        expect(view.closedByChoice).toEqual([true]);

        await made.start(target());
        await noted(made);
        made.handOver();

        expect(made.isPointedAt("tab-1")).toBe(false);
    });

    it("are released by the person switching, closing or sending a tab somewhere, and the controls are told", async () => {
        const made = await pointing();

        made.stop();
        changed.mockClear();
        made.release();

        expect(made.isHeld("tab-1")).toBe(false);
        expect(changed).toHaveBeenCalledOnce();

        const next = createNext();

        made.shows(next);
        expect(next.driver.holdsKeys).toBe(false);
    });

    it("go with the screen to a page that something else put there", async () => {
        const made = await pointing();
        const next = createNext();

        made.stop();
        made.shows({ driver, tabId: "tab-1" });
        made.shows(undefined);
        expect(made.isHeld("tab-1")).toBe(true);

        made.shows(next);
        expect(driver.holdsKeys).toBe(false);
        expect(next.driver.holdsKeys).toBe(true);
        expect(made.isPointedAt("tab-2")).toBe(true);
        expect(made.isPointedAt("tab-1")).toBe(false);
    });

    it("are the page's again at a press in it, and the controls are told", async () => {
        const made = await pointing();
        const next = createNext();

        made.stop();
        changed.mockClear();

        const press = keys.pressed;

        delete keys.pressed;
        press?.();

        expect(made.isPointedAt("tab-1")).toBe(false);
        expect(changed).toHaveBeenCalledOnce();

        made.shows(next);
        expect(next.driver.holdsKeys).toBe(false);
    });
});

describe("handing the notes over", () => {
    const handedOver = async (): Promise<Pointing> => {
        const made = await pointing();

        await noted(made, "Wrong colour");
        await noted(made, "Typo");
        made.handOver();

        return made;
    };

    it("ends pointing, tells the site, and gives the batch out once", async () => {
        const made = await handedOver();

        expect(view.isOpen).toBe(false);
        expect(deliver).toHaveBeenCalledOnce();

        const batch = made.take();

        expect(batch?.notes.map(({ note }) => note)).toEqual(["Wrong colour", "Typo"]);
        expect(Object.keys(batch?.notes[0] ?? {}).toSorted((a, b) => a.localeCompare(b))).toEqual(["note", "page", "picture", "spot"]);
        expect(made.take()).toBeUndefined();
        expect(made.state().notes).toHaveLength(2);
    });

    it("empties the list once the site says it took them", async () => {
        const made = await handedOver();

        made.settle({ id: made.take()?.id, result: "added" });

        expect(made.state()).toMatchObject({ isSending: false, notes: [] });
    });

    it("keeps them on a refusal and on a word it does not know, and hands them out again", async () => {
        const made = await handedOver();

        made.settle({ id: made.take()?.id, result: "wrong-mode" });

        expect(made.state()).toMatchObject({ isSending: false, message: expect.stringContaining("images or videos") });
        expect(made.state().notes).toHaveLength(2);

        made.handOver();
        made.settle({ id: made.take()?.id, result: "<b>added</b>" });

        expect(made.state().notes).toHaveLength(2);
        expect(made.state().message).toBe("The app could not take the notes. They are still here.");
    });

    it("ignores an answer about a batch nobody took, or another one", async () => {
        const made = await handedOver();

        made.settle({ id: "guess", result: "added" });

        expect(made.state().notes).toHaveLength(2);
        expect(made.state().isSending).toBe(true);
    });

    it("keeps them when the site does not answer", async () => {
        vi.useFakeTimers();

        const made = await handedOver();

        made.take();
        await vi.advanceTimersByTimeAsync(ANSWER_MS);

        expect(made.state()).toMatchObject({ isSending: false, message: "The app did not answer. The notes are still here." });
        expect(made.state().notes).toHaveLength(2);
    });

    it("keeps them when the site stops listening", async () => {
        const made = await handedOver();

        made.listen(false);

        expect(made.state()).toMatchObject({ isSending: false });
        expect(made.take()).toBeUndefined();
        expect(made.state().notes).toHaveLength(2);
    });
});

describe("a place the picker names", () => {
    const size = { height: 600, width: 400 };

    it("is counted by the view's own size when the menu has zoomed it", () => {
        expect(readPlace({ height: 10, width: 10, x: 40, y: 60 }, size, 1.5)).toEqual({ height: 15, width: 15, x: 60, y: 90 });
        expect(readPlace({ x: 300, y: 10 }, size, 1.5)).toBeUndefined();
    });

    it("is a point or a box inside the view, and nothing else", () => {
        expect(readPlace({ x: 1, y: 2 }, size)).toEqual({ height: 0, width: 0, x: 1, y: 2 });
        expect(readPlace({ height: 10, width: 10, x: 1, y: 2 }, size)).toEqual({ height: 10, width: 10, x: 1, y: 2 });

        for (const value of [undefined, "x", {}, { x: -1, y: 0 }, { x: NaN, y: 0 }, { x: 401, y: 0 }, { height: 700, width: 1, x: 0, y: 0 }]) {
            expect(readPlace(value, size), JSON.stringify(value)).toBeUndefined();
        }
    });
});
