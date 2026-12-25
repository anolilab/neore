/**
 * The real terminal: raw mode, the full-screen modes, the signals, and putting all of it back however the program ends.
 * What it switches on in `ENTER` it switches off in `LEAVE`, and nothing else in the UI changes a mode.
 */
import { writeSync } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import type { ReadStream, WriteStream } from "node:tty";

export type StopSignal = "SIGHUP" | "SIGQUIT" | "SIGTERM" | "SIGUSR2";

export interface TerminalListeners {
    /** The program is in the foreground again after `suspend` or a stop from outside: everything has to be drawn anew. */
    onContinue: () => void;
    /** An error nobody caught. The terminal has been given back, and the program goes on for as long as its orderly end takes. */
    onCrash: (error: unknown) => void;
    /** The process ends now, whatever the reason: only what is done at once is done. */
    onExit: () => void;
    onInput: (text: string) => void;
    onResize: () => void;
    onStop: (signal: StopSignal) => void;
}

/** What the UI needs of a terminal; `bin.ts` supplies the real one. */
export interface Terminal {
    /** Gives the terminal back as it was. The signals are still heard, for the time the agent takes to end. Safe to call twice. */
    close: () => void;
    open: (listeners: TerminalListeners) => void;
    /** After `close`: the signals do again what they do to any program. */
    release: () => void;
    size: () => { columns: number; rows: number };
    /** Ctrl-Z: gives the terminal back and stops the program until the shell continues it. */
    suspend: () => void;
    write: (text: string) => void;
}

/** The alternate screen, no automatic wrap (a row that is too wide must not reach the next one), marked pastes. */
const ENTER = "\u{1B}[?1049h\u{1B}[?7l\u{1B}[?2004h\u{1B}[0m\u{1B}[2J\u{1B}[H";
const LEAVE = "\u{1B}[?2026l\u{1B}[r\u{1B}[0m\u{1B}[?2004l\u{1B}[?7h\u{1B}[?25h\u{1B}[?1049l";

/** What asks a program to end. Windows knows the first two. */
const STOP_SIGNALS: ReadonlyArray<StopSignal> = process.platform === "win32" ? ["SIGHUP", "SIGTERM"] : ["SIGHUP", "SIGTERM", "SIGQUIT", "SIGUSR2"];

/** With no job control above it the kernel does not stop the program: then it goes on by itself after this long. */
const NOT_STOPPED_MS = 250;

export class TtyTerminal implements Terminal {
    private readonly decoder = new StringDecoder("utf8");

    /** The terminal is gone, as its streams said, and the signal that comes with it has been heard. */
    private hangUp = { isGone: false, isSignalled: false };

    private isEntered = false;

    private isOpen = false;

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
        this.isOpen = true;
        // `exit` is the net under every other way out (`process.exit`, a loop with nothing left in it).
        process.on("exit", this.onExit);
        process.on("uncaughtException", this.onCrash);

        for (const signal of STOP_SIGNALS) {
            process.on(signal, this.onStopSignal);
        }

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
        if (!this.isOpen) {
            return;
        }

        this.isOpen = false;
        clearTimeout(this.notStopped);
        this.leave();
        this.input.off("data", this.onData);
        this.input.off("end", this.onHangUp);
        this.input.pause();
        this.output.off("resize", this.onResize);
        process.off("SIGCONT", this.onContinue);
        process.off("SIGTSTP", this.onStopRequest);
        // The two `error` listeners stay: a terminal that is gone can still report a late failure, which nobody needs to hear.
    }

    public release(): void {
        for (const signal of STOP_SIGNALS) {
            process.off(signal, this.onStopSignal);
        }

        process.off("exit", this.onExit);
        process.off("uncaughtException", this.onCrash);
        this.listeners = undefined;
    }

    public suspend(): void {
        if (this.isSuspended || !this.isOpen || process.platform === "win32") {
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
        if (!this.isOpen) {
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
        this.listeners?.onContinue();
    };

    private readonly onCrash = (error: unknown): void => {
        this.restoreNow();
        this.listeners?.onCrash(error);
    };

    private readonly onData = (chunk: Buffer | string): void => {
        this.listeners?.onInput(typeof chunk === "string" ? chunk : this.decoder.write(chunk));
    };

    private readonly onExit = (): void => {
        this.restoreNow();
        this.listeners?.onExit();
    };

    /** Reading or writing the terminal failed. The signal that says the same may come before or after: together they are one hang-up. */
    private readonly onHangUp = (): void => {
        if (!this.isOpen || this.hangUp.isGone) {
            return;
        }

        this.hangUp.isGone = true;
        this.listeners?.onStop("SIGHUP");
    };

    private readonly onResize = (): void => {
        this.listeners?.onResize();
    };

    private readonly onStopRequest = (): void => {
        this.suspend();
    };

    private readonly onStopSignal = (signal: NodeJS.Signals): void => {
        const isKnown = signal === "SIGHUP" && this.hangUp.isGone && !this.hangUp.isSignalled;

        if (signal === "SIGHUP") {
            this.hangUp = { isGone: true, isSignalled: true };
        }

        if (!isKnown) {
            this.listeners?.onStop(signal as StopSignal);
        }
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
