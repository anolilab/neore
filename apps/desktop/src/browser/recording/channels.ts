/** Between the window that shows a recording and the main process, which knows what each such window shows: the page names no recording. */
export const RECORDING_CHANNEL = {
    load: "neore:browser-recording:load",
    picture: "neore:browser-recording:picture",
    save: "neore:browser-recording:save",
} as const;
