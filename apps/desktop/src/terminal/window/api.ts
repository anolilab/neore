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
    /** Lets the program in this SSH session write to the clipboard (OSC 52) until the session ends. Rejects for a local shell or no session. */
    allowProgramCopy: () => Promise<void>;
    copy: (text: string) => Promise<void>;
    input: (data: string) => Promise<void>;
    onData: (handler: (data: string) => void) => () => void;
    onExit: (handler: (exit: TerminalExit) => void) => () => void;
    paste: () => Promise<string>;
    /** A copy a program asked for (OSC 52). Resolves `false`, and copies nothing, when the session is on a server and has no grant. */
    programCopy: (text: string) => Promise<boolean>;
    resize: (cols: number, rows: number) => Promise<void>;
    start: (cols: number, rows: number) => Promise<{ cwd: string; shell: string }>;
}

declare global {
    // The preload exposes this on the page's global object; the terminal page reads it from there.
    var neoreTerminal: TerminalWindowApi;
}
