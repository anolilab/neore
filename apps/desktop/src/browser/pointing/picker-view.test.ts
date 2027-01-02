import type { BrowserWindow, WebContents } from "electron";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { KeyboardPlace } from "./picker-view";
import { claimKeyboard, handBackKeyboard, KeyboardTrail, readPickerPlace, takeKeyboardBack, wirePicker } from "./picker-view";

const front = { appHasKeyboard: false, isDestroyed: false, isFocused: true };
const window = {
    isDestroyed: () => front.isDestroyed,
    isFocused: () => front.isFocused,
    webContents: { isFocused: () => front.appHasKeyboard },
} as unknown as BrowserWindow;
const did = { onCloseTab: vi.fn(), onGone: vi.fn(), onPointKey: vi.fn() };

const createPicker = () => {
    const listeners = new Map<string, (...args: unknown[]) => void>();
    const listen = (name: string, listener: (...args: unknown[]) => void): void => {
        listeners.set(name, listener);
    };
    const picker = { focus: vi.fn(), on: listen, once: listen };

    wirePicker(picker as unknown as WebContents, window, did);

    return { emit: (name: string, ...args: unknown[]) => listeners.get(name)?.(...args), focus: picker.focus };
};

/** Whether our view's own handling of a key press was stopped. */
const press = (key: string, modifiers: { shift?: boolean } = {}, type = "keyDown"): boolean => {
    const event = { preventDefault: vi.fn() };
    const command = process.platform === "darwin" ? { control: false, meta: true } : { control: true, meta: false };

    createPicker().emit("before-input-event", event, { ...command, alt: false, key, shift: false, type, ...modifiers });

    return event.preventDefault.mock.calls.length > 0;
};

beforeEach(() => {
    Object.assign(front, { appHasKeyboard: false, isDestroyed: false, isFocused: true });
    vi.clearAllMocks();
});

describe("the keys of the picker", () => {
    it("neither zoom it nor reload it", () => {
        for (const key of ["0", "+", "-", "=", "r"]) {
            expect(press(key), key).toBe(true);
        }

        expect(press("c")).toBe(false);
        expect(press("0", {}, "keyUp")).toBe(false);
        expect(did.onCloseTab).not.toHaveBeenCalled();
    });

    it("close the tab, and turn pointing off", () => {
        expect(press("w")).toBe(true);
        expect(did.onCloseTab).toHaveBeenCalledOnce();

        expect(press("E", { shift: true })).toBe(true);
        expect(did.onPointKey).toHaveBeenCalledOnce();
    });

    it("are taken as it loads only in the window in front", () => {
        const picker = createPicker();

        front.isFocused = false;
        picker.emit("did-finish-load");
        expect(picker.focus).not.toHaveBeenCalled();

        front.isFocused = true;
        picker.emit("did-finish-load");
        expect(picker.focus).toHaveBeenCalledOnce();
    });

    it("are not waited for from a picker that is gone", () => {
        createPicker().emit("render-process-gone");

        expect(did.onGone).toHaveBeenCalledOnce();
    });
});

describe("the keyboard when a page takes it", () => {
    const taken = async (found: boolean): Promise<{ atOnce: number; later: number }> => {
        const focus = vi.fn();

        takeKeyboardBack(() => (found ? { picker: { focus }, window } : undefined));

        const atOnce = focus.mock.calls.length;

        await new Promise((resolve) => {
            setImmediate(resolve);
        });

        return { atOnce, later: focus.mock.calls.length };
    };

    it("goes back to the picker, not from inside the page's own event", async () => {
        await expect(taken(true)).resolves.toEqual({ atOnce: 0, later: 1 });
    });

    it("stays when pointing is over by then, or the window is behind or gone", async () => {
        await expect(taken(false)).resolves.toMatchObject({ later: 0 });

        front.isFocused = false;
        await expect(taken(true)).resolves.toMatchObject({ later: 0 });

        Object.assign(front, { isDestroyed: true, isFocused: true });
        await expect(taken(true)).resolves.toMatchObject({ later: 0 });
    });
});

describe("the keyboard when the picker goes", () => {
    const handBack = (hasIt: boolean, isChosen = true, isCrashed = false): { focused: boolean; sent: unknown[] } => {
        const controls = { focus: vi.fn(), send: vi.fn() };

        handBackKeyboard(window, { isCrashed: () => isCrashed, isFocused: () => hasIt }, controls, isChosen);

        return { focused: controls.focus.mock.calls.length > 0, sent: controls.send.mock.calls.flat() };
    };

    it("goes to the panel's controls if the picker had it", () => {
        expect(handBack(true)).toEqual({ focused: true, sent: [] });
        expect(handBack(false, false)).toEqual({ focused: false, sent: [] });
    });

    it("is on nothing in them after an end the person did not choose", () => {
        expect(handBack(true, false)).toEqual({ focused: true, sent: ["neore:browser:drop-keyboard"] });
    });

    it("goes to them from a picker whose process is gone, unless the app beside it has it", () => {
        expect(handBack(false, false, true).focused).toBe(true);

        front.appHasKeyboard = true;
        expect(handBack(false, false, true).focused).toBe(false);
    });

    it("stays where it is while another window is in front", () => {
        front.isFocused = false;

        expect(handBack(true, false)).toEqual({ focused: false, sent: [] });
    });
});

describe("the keyboard when a held page closes itself", () => {
    /** The keyboard goes from one place to the next, as the window reports it. */
    const trailOf = (...places: KeyboardPlace[]): KeyboardTrail => {
        const trail = new KeyboardTrail();
        let holder: KeyboardPlace | undefined;

        for (const place of places) {
            if (holder !== undefined) {
                trail.lost(holder);
            }

            trail.gained(place);
            holder = place;
        }

        return trail;
    };
    const claim = (trail = new KeyboardTrail()): unknown[] => {
        const controls = { focus: vi.fn(), send: vi.fn() };

        claimKeyboard(window, controls, trail);

        return [controls.focus.mock.calls.length, ...controls.send.mock.calls.flat()];
    };

    it("is the controls', on nothing in them", () => {
        expect(claim()).toEqual([1, "neore:browser:drop-keyboard"]);
    });

    it("are theirs although the app has them by then, and stay with another window in front", () => {
        front.appHasKeyboard = true;
        expect(claim()).toEqual([1, "neore:browser:drop-keyboard"]);

        front.isFocused = false;
        expect(claim()).toEqual([0]);
    });

    it("stays in the chat when the person had moved it there from our view before the page closed", () => {
        expect(claim(trailOf("ours", "site"))).toEqual([0]);
        expect(claim(trailOf("page", "ours", "site"))).toEqual([0]);
    });

    it("is the controls' when the page itself had it and passed it to the site as it went", () => {
        expect(claim(trailOf("page", "site"))).toEqual([1, "neore:browser:drop-keyboard"]);
    });

    it("is the controls' when the site got it with no word of where it came from", () => {
        const trail = new KeyboardTrail();

        trail.gained("ours");
        trail.gained("page");
        trail.gained("site");

        expect(claim(trail)).toEqual([1, "neore:browser:drop-keyboard"]);
    });

    it("is the controls' again once the person's keyboard left the site", () => {
        expect(claim(trailOf("ours", "site", "ours"))).toEqual([1, "neore:browser:drop-keyboard"]);
    });
});

describe("a place the picker names", () => {
    it("is counted by the view's own size once the menu has zoomed it, and the zoom is taken back", () => {
        const picker = { getZoomFactor: () => 2, setZoomFactor: vi.fn() };

        expect(readPickerPlace(picker, { height: 600, width: 800 }, { x: 100, y: 50 })).toEqual({ height: 0, width: 0, x: 200, y: 100 });
        expect(picker.setZoomFactor).toHaveBeenCalledWith(1);
    });
});
