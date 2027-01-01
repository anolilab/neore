import { StateFile } from "../../../state-file";

/**
 * Whether computers of the person's connect to each other directly for a shared preview. On unless switched off in the device window, here, for this computer
 * alone, as the one that shares and as the one that looks. One that is damaged or cannot be read may have said no, and so does one that says anything but `true`.
 */
export interface DirectSetting {
    get: () => boolean;
    /** Told when it was switched. */
    onChange: (listener: () => void) => void;
    set: (isOn: boolean) => void;
}

export const createDirectSetting = (file: string): DirectSetting => {
    const stored = new StateFile(file);
    let isOn = !stored.isLost;
    const listeners: (() => void)[] = [];

    if (stored.text !== undefined) {
        isOn = (JSON.parse(stored.text) as { direct?: unknown }).direct === true;
    }

    return {
        get: () => isOn,
        onChange: (listener) => {
            listeners.push(listener);
        },
        set: (next) => {
            stored.write(`${JSON.stringify({ direct: next })}\n`);
            isOn = next;

            for (const listener of listeners) {
                listener();
            }
        },
    };
};
