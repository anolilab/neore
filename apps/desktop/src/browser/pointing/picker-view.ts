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

/**
 * When a page that is pointed at or held closes itself. A page that had the keyboard has passed it on to the app by the time anybody hears of it,
 * so where it is now says nothing: it is taken for the controls, and what is being typed reaches neither.
 */
export const claimKeyboard = (window: Window, controls: Pick<WebContents, "focus" | "send">): void => {
    if (!isInFront(window)) {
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
