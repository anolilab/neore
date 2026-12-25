/**
 * The real terminal: raw mode, the full-screen modes, the signals, and putting all of it back however the program ends.
 * What it switches on in `ENTER` it switches off in `LEAVE`, and nothing else in the UI changes a mode.
 */
import { writeSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import type { ReadStream, WriteStream } from "node:tty";

export type StopSignal = "SIGHUP" | "SIGTERM";

export interface TerminalListeners {
    /** The program is in the foreground again after `suspend` or a stop from outside: everything has to be drawn anew. */
    onContinue: () => void;
    onInput: (text: string) => void;
    onResize: () => void;
    onStop: (signal: StopSignal) => void;
}

/** What the UI needs of a terminal; `bin.ts` supplies the real one. */
export interface Terminal {
    /** Gives the terminal back as it was. Safe to call twice. */
    close: () => void;
    open: (listeners: TerminalListeners) => void;
    size: () => { columns: number; rows: number };
    /** Ctrl-Z: gives the terminal back and stops the program until the shell continues it. */
    suspend: () => void;
    write: (text: string) => void;
}

/** The alternate screen, no automatic wrap (a row that is too wide must not reach the next one), marked pastes. */
export const ENTER = "\u{1B}[?1049h\u{1B}[?7l\u{1B}[?2004h\u{1B}[0m\u{1B}[2J\u{1B}[H";
export const LEAVE = "\u{1B}[?2026l\u{1B}[r\u{1B}[0m\u{1B}[?2004l\u{1B}[?7h\u{1B}[?25h\u{1B}[?1049l";

/** With no job control above it the kernel does not stop the program: then it goes on by itself after this long. */
const NOT_STOPPED_MS = 250;

export class TtyTerminal implements Terminal {
    private readonly decoder = new StringDecoder("utf8");

    private isEntered = false;

    private isSuspended = false;

    private listeners: TerminalListeners | undefined;

    private notStopped: NodeJS.Timeout | undefined;

    public constructor(
        private readonly input: ReadStream,
        private readonly output: WriteStream & { readonly fd: number },
    ) {}

    public size(): { columns: number; rows: number } {
        return { columns: this.output.columns, rows: this.output.rows };
    }

    public open(listeners: TerminalListeners): void {
        this.listeners = listeners;
        // `exit` is the net under every other way out (an error nobody caught, `process.exit`); the monitor comes before the error
        // is printed, so it is printed on the ordinary screen.
        process.on("exit", this.restoreNow);
        process.on("uncaughtExceptionMonitor", this.restoreNow);
        process.on("SIGTERM", this.onTerminate);
        process.on("SIGHUP", this.onHangUp);

        if (process.platform !== "win32") {
            process.on("SIGCONT", this.onContinue);
            process.on("SIGTSTP", this.onStopRequest);
        }

        this.output.on("resize", this.onResize);
        // The terminal is gone: reading or writing it fails, or its input just ends.
        this.output.on("error", this.onHangUp);
        this.input.on("error", this.onHangUp);
        this.input.on("end", this.onHangUp);
        this.input.on("data", this.onData);
        this.enter();
        this.input.resume();
    }

    public close(): void {
        if (!this.listeners) {
            return;
        }

        this.listeners = undefined;
        clearTimeout(this.notStopped);
        this.leave();
        this.input.off("data", this.onData);
        this.input.off("end", this.onHangUp);
        this.input.pause();
        this.output.off("resize", this.onResize);
        process.off("SIGTERM", this.onTerminate);
        process.off("SIGHUP", this.onHangUp);
        process.off("SIGCONT", this.onContinue);
        process.off("SIGTSTP", this.onStopRequest);
        process.off("exit", this.restoreNow);
        process.off("uncaughtExceptionMonitor", this.restoreNow);
        // The two `error` listeners stay: a terminal that is gone can still report a late failure, which nobody needs to hear.
    }

    public suspend(): void {
        if (this.isSuspended || !this.listeners || process.platform === "win32") {
            return;
        }

        this.isSuspended = true;
        this.leave();
        // Without a listener the signal does what it does to any program. The whole group gets it, as from the terminal's own Ctrl-Z.
        process.off("SIGTSTP", this.onStopRequest);
        process.kill(0, "SIGTSTP");
        this.notStopped = setTimeout(() => {
            if (this.isSuspended) {
                this.onContinue();
            }
        }, NOT_STOPPED_MS);
    }

    public write(text: string): void {
        if (this.isEntered) {
            this.output.write(text);
        }
    }

    private readonly onContinue = (): void => {
        if (!this.listeners) {
            return;
        }

        if (this.isSuspended) {
            this.isSuspended = false;
            clearTimeout(this.notStopped);
            process.on("SIGTSTP", this.onStopRequest);
        } else if (this.isEntered) {
            // Stopped from outside with no chance to clean up: the shell has set the terminal its own way since.
            try {
                this.input.setRawMode(false);
            } catch {
                return;
            }
        } else {
            return;
        }

        this.enter();
        this.listeners.onContinue();
    };

    private readonly onData = (chunk: Buffer | string): void => {
        this.listeners?.onInput(typeof chunk === "string" ? chunk : this.decoder.write(chunk));
    };

    private readonly onHangUp = (): void => {
        this.listeners?.onStop("SIGHUP");
    };

    private readonly onResize = (): void => {
        this.listeners?.onResize();
    };

    private readonly onStopRequest = (): void => {
        this.suspend();
    };

    private readonly onTerminate = (): void => {
        this.listeners?.onStop("SIGTERM");
    };

    /** The last chance, in a process that will not run another turn: written at once, not queued. */
    private readonly restoreNow = (): void => {
        if (!this.isEntered) {
            return;
        }

        this.isEntered = false;

        try {
            writeSync(this.output.fd, LEAVE);
            this.input.setRawMode(false);
        } catch {
            // The terminal is gone.
        }
    };

    private enter(): void {
        this.input.setRawMode(true);
        this.isEntered = true;
        this.output.write(ENTER);
    }

    private leave(): void {
        if (!this.isEntered) {
            return;
        }

        this.output.write(LEAVE);
        this.isEntered = false;

        try {
            this.input.setRawMode(false);
        } catch {
            // The terminal is gone.
        }
    }
}
