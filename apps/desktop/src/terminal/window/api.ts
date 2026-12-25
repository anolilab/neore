/** What the terminal window's preload exposes as `window.neoreTerminal`. */
export interface TerminalExit {
    crashed: boolean;
    exitCode: number | null;
    /** `user@address` when the shell is on a server, so the page can say the connection ended. */
    host?: string;
}

export interface TerminalWindowApi {
    /** Tells the main process that `chars` characters of output are on screen, so it can resume a paused shell. */
    ack: (chars: number) => Promise<void>;
    /** Lets the program in this shell write to the clipboard (OSC 52) until the shell ends. Rejects when no shell is running. */
    allowProgramCopy: () => Promise<void>;
    copy: (text: string) => Promise<void>;
    input: (data: string) => Promise<void>;
    onData: (handler: (data: string) => void) => () => void;
    onExit: (handler: (exit: TerminalExit) => void) => () => void;
    /** The system's screen reader was switched on or off while this window is open. */
    onScreenReader: (handler: (active: boolean) => void) => () => void;
    /** Opens a web page the person clicked, or allowed a program to open. Resolves why it did not, in plain words. */
    openPage: (address: string) => Promise<string | undefined>;
    paste: () => Promise<string>;
    /** A copy a program asked for (OSC 52). Resolves `false`, and copies nothing, when the shell has no grant. */
    programCopy: (text: string) => Promise<boolean>;
    resize: (cols: number, rows: number) => Promise<void>;
    /** Whether the system reports a screen reader (or another assistive client) now. */
    screenReader: () => Promise<boolean>;
    start: (cols: number, rows: number) => Promise<{ cwd: string; shell: string }>;
}

declare global {
    // The preload exposes this on the page's global object; the terminal page reads it from there.
    var neoreTerminal: TerminalWindowApi;
}
