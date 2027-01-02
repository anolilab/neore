/**
 * The keys and the keyboard of the picker, our view over the page. Electron's objects are passed in, so the rules are tested against fakes.
 * `focus()` on any view brings its window forward, so none is made unless the window is in front.
 */
import type { BrowserWindow, WebContents } from "electron";

import { BROWSER_EVENT } from "../channels.js";
import { isCommand, isPointKey } from "../keys.js";
import type { Box, Size } from "../layout.js";
import { readPlace } from "./pointing.js";

type Window = Pick<BrowserWindow, "isDestroyed" | "isFocused">;

const isInFront = (window: Window): boolean => !window.isDestroyed() && window.isFocused();

const focusPicker = (window: Window, picker: Pick<WebContents, "focus">): void => {
    if (isInFront(window)) {
        picker.focus();
    }
};

/**
 * For a page that takes the keyboard while it is pointed at. On the next tick: taken from inside the page's own `focus` event, the page would have
 * it after all. `find` answers then, with nothing when pointing is over.
 */
export const takeKeyboardBack = (find: () => { picker: Pick<WebContents, "focus">; window: Window } | undefined): void => {
    setImmediate(() => {
        const found = find();

        if (found !== undefined) {
            focusPicker(found.window, found.picker);
        }
    });
};

/**
 * Before the picker goes: a keyboard it has is for the panel's controls, never for whatever would get it next. After an end the person did not
 * choose, it is for nothing in them either.
 */
export const handBackKeyboard = (
    window: Pick<BrowserWindow, "webContents"> & Window,
    picker: Pick<WebContents, "isCrashed" | "isFocused">,
    controls: Pick<WebContents, "focus" | "send">,
    isChosen: boolean,
): void => {
    if (!isInFront(window)) {
        return;
    }

    // One whose process is gone cannot say that it had it: it did, unless the app beside it does.
    const hadIt = picker.isFocused() || (picker.isCrashed() && !window.webContents.isFocused());

    if (!hadIt) {
        return;
    }

    controls.focus();

    if (!isChosen) {
        controls.send(BROWSER_EVENT.dropKeyboard);
    }
};

/** Where the keyboard can be in the window: a tab's page, the app's own site (the chat), or one of our views (the controls, the picker). */
export type KeyboardPlace = "ours" | "page" | "site";

/**
 * Where the keyboard went while the tabs were alive. A page that is destroyed while it has the keyboard passes it on to the site before anybody
 * hears of it, so the site having it then says nothing; the site having it from a view of ours does: that was the person, moving on.
 */
export class KeyboardTrail {
    private left: KeyboardPlace | undefined;

    private siteFrom: KeyboardPlace | undefined;

    public gained(place: KeyboardPlace): void {
        this.siteFrom = place === "site" ? this.left : undefined;
    }

    /** The site has the keyboard, and it did not get it from a page that was going away. */
    public isWithSite(): boolean {
        return this.siteFrom !== undefined && this.siteFrom !== "page";
    }

    public lost(place: KeyboardPlace): void {
        this.left = place;

        if (place === "site") {
            this.siteFrom = undefined;
        }
    }
}

/** Tells the trail when this page of the window gets the keyboard or loses it. */
export const followKeyboard = (trail: KeyboardTrail, contents: Pick<WebContents, "on">, place: KeyboardPlace): void => {
    contents.on("focus", () => trail.gained(place));
    contents.on("blur", () => trail.lost(place));
};

/**
 * When a page that is pointed at or held closes itself. A page that had the keyboard has passed it on to the app by the time anybody hears of it,
 * so where it is now says nothing: it is taken for the controls, and what is being typed reaches neither. Unless the person had moved it to the
 * site before, from one of our views: that is where it stays.
 */
export const claimKeyboard = (window: Window, controls: Pick<WebContents, "focus" | "send">, trail: KeyboardTrail): void => {
    if (!isInFront(window) || trail.isWithSite()) {
        return;
    }

    controls.focus();
    controls.send(BROWSER_EVENT.dropKeyboard);
};

export const wirePicker = (
    picker: Pick<WebContents, "focus" | "on" | "once">,
    window: Window,
    { onCloseTab, onGone, onPointKey }: { onCloseTab: () => void; onGone: () => void; onPointKey: () => void },
): void => {
    picker.on("before-input-event", (event, input) => {
        if (input.type !== "keyDown") {
            return;
        }

        const key = isCommand(input) ? input.key.toLowerCase() : "";

        if (isPointKey(input)) {
            event.preventDefault();
            onPointKey();
        } else if (key === "w") {
            event.preventDefault();
            onCloseTab();
        } else if (["0", "+", "-", "=", "r"].includes(key)) {
            // Not a reload of our own view, and no zoom: places on it are counted as the page's.
            event.preventDefault();
        }
    });
    // A start that waited for an agent can end with the person elsewhere.
    picker.once("did-finish-load", () => focusPicker(window, picker));
    picker.on("render-process-gone", () => onGone());
};

/** A place the picker names. The menu can zoom it too, and it then counts places larger than the page lies under it: it goes back to its own size. */
export const readPickerPlace = (picker: Pick<WebContents, "getZoomFactor" | "setZoomFactor">, size: Size, value: unknown): Box | undefined => {
    const zoom = picker.getZoomFactor();

    if (zoom !== 1) {
        picker.setZoomFactor(1);
    }

    return readPlace(value, size, zoom);
};
