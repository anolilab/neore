/** The shell's native questions and messages. All of them go through here, so that none can stop a recording from ending. */
import type { BrowserWindow, MessageBoxOptions, MessageBoxReturnValue } from "electron";
import { dialog } from "electron";

export interface NativeQuestion {
    /** The words of the button that says yes. */
    accept: string;
    /** Shown whole. */
    detail: string;
    message: string;
}

/** The dictation, and the window a question goes on while it records. */
export interface RecordingGuard {
    /** Ends the recording, whose text still comes, and resolves once the microphone is off. */
    interrupt: () => Promise<void>;
    isRecording: () => boolean;
    mainWindow: () => BrowserWindow | undefined;
}

const recording: { guard?: RecordingGuard } = {};

export const guardRecording = (guard: RecordingGuard): void => {
    recording.guard = guard;
};

/**
 * On macOS a question without a window stops every timer and message of the main process until it is answered (Electron's `runModal`): a recording
 * would go on past its limit, and nothing in its window would work. So it goes on the main window then, or the recording is ended first.
 */
const placeOf = async (parent: BrowserWindow | null | undefined): Promise<BrowserWindow | undefined> => {
    const { guard } = recording;

    if (parent !== null && parent !== undefined) {
        return parent;
    }

    if (process.platform !== "darwin" || guard?.isRecording() !== true) {
        return undefined;
    }

    const main = guard.mainWindow();

    if (main?.isVisible() === true) {
        return main;
    }

    await guard.interrupt();

    return undefined;
};

/** Shows a native message on `parent`, or on its own without one. */
export const showNative = async (parent: BrowserWindow | null | undefined, options: MessageBoxOptions): Promise<MessageBoxReturnValue> => {
    const place = await placeOf(parent);

    return await (place === undefined ? dialog.showMessageBox(options) : dialog.showMessageBox(place, options));
};

/** Asks on `parent`, or on its own without one. Cancel is the default button, and closing the question is a no. */
export const askOn = async (parent: BrowserWindow | null | undefined, { accept, detail, message }: NativeQuestion): Promise<boolean> => {
    const { response } = await showNative(parent, { buttons: ["Cancel", accept], cancelId: 0, defaultId: 0, detail, message, noLink: true, type: "question" });

    return response === 1;
};
