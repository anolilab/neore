/** The key presses of the panel's own shortcuts, told apart the same way on the page, on the controls and on the picker. */
import type { Input } from "electron";

/** The platform's command key, alone: Cmd on a Mac, Ctrl elsewhere. */
export const isCommand = (input: Input): boolean => !input.alt && !input.shift && (process.platform === "darwin" ? input.meta : input.control);

/** Turns pointing at the page on and off: the command key, Shift and E. */
export const isPointKey = (input: Input): boolean =>
    !input.alt && input.shift && (process.platform === "darwin" ? input.meta : input.control) && input.key.toLowerCase() === "e";
