/**
 * IPC channel names for the local terminal. Shared by `index.ts` (the main process) and the
 * terminal window's preload. The site's preload gets none of them: a terminal is a shell as
 * the user, so only the terminal window's own page may drive one, and `index.ts` refuses every
 * other sender.
 */

export const TERMINAL_CHANNEL = {
    ack: "neore:terminal:ack",
    allowProgramCopy: "neore:terminal:allow-program-copy",
    copy: "neore:terminal:copy",
    input: "neore:terminal:input",
    openPage: "neore:terminal:open-page",
    paste: "neore:terminal:paste",
    programCopy: "neore:terminal:program-copy",
    resize: "neore:terminal:resize",
    screenReader: "neore:terminal:screen-reader",
    start: "neore:terminal:start",
} as const;

/** Main → terminal window. */
export const TERMINAL_EVENT = {
    data: "neore:terminal:data",
    exit: "neore:terminal:exit",
    screenReader: "neore:terminal:screen-reader-changed",
} as const;
