import type { TouchIdView } from "../types";

/** What the settings say of the `sudo` password saved for Touch ID: whether there is one, why it cannot be used now, and what happened to the last one. */
export const touchIdStatus = (view: TouchIdView): string =>
    [
        ...view.allowed ? [view.saved ? "A password is saved on this Mac." : "No password is saved. The next time you type it for a command, tick the box there to save it."] : [],
        ...view.unavailable === null ? [] : [view.unavailable],
        ...view.note === null ? [] : [view.note],
    ].join(" ");
