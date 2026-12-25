import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

/**
 * Whether computers of the person's connect to each other directly for a shared preview. On unless switched off in the device window, here, for this computer
 * alone, as the one that shares and as the one that looks. A file that cannot be read says nothing, and one that says anything but `true` says no.
 */
export interface DirectSetting {
    get: () => boolean;
    /** Told when it was switched. */
    onChange: (listener: () => void) => void;
    set: (isOn: boolean) => void;
}

export const createDirectSetting = (file: string): DirectSetting => {
    let isOn = true;
    const listeners: (() => void)[] = [];

    try {
        isOn = (JSON.parse(readFileSync(file, "utf8")) as { direct?: unknown } | null)?.direct === true;
    } catch {
        // Not written yet.
    }

    return {
        get: () => isOn,
        onChange: (listener) => {
            listeners.push(listener);
        },
        set: (next) => {
            mkdirSync(path.dirname(file), { mode: 0o700, recursive: true });
            writeFileSync(file, `${JSON.stringify({ direct: next })}\n`, { mode: 0o600 });
            isOn = next;

            for (const listener of listeners) {
                listener();
            }
        },
    };
};
