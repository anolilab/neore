import type { MenuItemConstructorOptions } from "electron";

import type { DictationActivity } from "./controller.js";

export interface DictationTray {
    /** A file next to the main bundle (`scripts/build.mjs`). */
    icon: string;
    /** Above the tray's own items. */
    items: MenuItemConstructorOptions[];
    toolTip: string;
}

/** What the tray shows of a locked recording: its window can be out of sight, on another virtual desktop or behind other windows on Wayland. */
export const dictationTray = (activity: DictationActivity | undefined, { cancel, finish }: { cancel: () => void; finish: () => void }): DictationTray => {
    const isRecording = activity === "recording";
    const items: MenuItemConstructorOptions[]
        = activity === undefined
            ? []
            : [
                { enabled: false, label: isRecording ? "Recording a dictation" : "Turning your speech into text" },
                ...isRecording ? [{ click: finish, label: "Finish and insert" }] : [],
                { click: cancel, label: "Cancel dictation" },
                { type: "separator" },
            ];

    return { icon: isRecording ? "icon-recording.png" : "icon.png", items, toolTip: isRecording ? "Neore is recording a dictation" : "Neore" };
};
