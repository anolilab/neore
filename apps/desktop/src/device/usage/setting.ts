import { StateFile } from "../../state-file";

/**
 * Whether this computer measures what the coding agents use while no page shows it. On unless switched off in the device window. A file that
 * is damaged or cannot be read may have said no, and so does one that says anything but `true`.
 */
export interface MeasuringSetting {
    get: () => boolean;
    /** The person switched it off, which a file that cannot be read does not say: only then is there nothing to keep. */
    isRefused: () => boolean;
    set: (isOn: boolean) => void;
}

export const createMeasuringSetting = (file: string): MeasuringSetting => {
    const stored = new StateFile(file);
    let isOn = stored.text === undefined ? !stored.isLost : (JSON.parse(stored.text) as { measuring?: unknown }).measuring === true;

    return {
        get: () => isOn,
        isRefused: () => !isOn && !stored.isLost,
        set: (next) => {
            stored.write(`${JSON.stringify({ measuring: next })}\n`);
            isOn = next;
        },
    };
};
