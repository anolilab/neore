/** A yes-or-no question of the shell, for what a page may ask for but not decide. */
import type { BrowserWindow } from "electron";
import { dialog } from "electron";

export interface NativeQuestion {
    /** The words of the button that says yes. */
    accept: string;
    /** Shown whole. */
    detail: string;
    message: string;
}

/** Asks on `parent`, or on its own without one. Cancel is the default button, and closing the question is a no. */
export const askOn = async (parent: BrowserWindow | null | undefined, { accept, detail, message }: NativeQuestion): Promise<boolean> => {
    const options = { buttons: ["Cancel", accept], cancelId: 0, defaultId: 0, detail, message, noLink: true, type: "question" as const };
    const { response } = await (parent === null || parent === undefined ? dialog.showMessageBox(options) : dialog.showMessageBox(parent, options));

    return response === 1;
};
