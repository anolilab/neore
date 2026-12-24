/**
 * The "Background processes" panel of the device window: what Neore's own agent (its `s4b` arm) left running for an open session, with a
 * Stop button on each one that still runs. The panel exists only for a session the manager says has process control
 * (`SessionSummary.processControl`), so without the arm nothing of it is on screen.
 *
 * Pure, so the rules are tested without a page: the words (state is always said in words, never by colour alone), and the guards that
 * keep a read or a click from one session off the screen of another.
 */
import type { ProcessRow } from "../../acp/processes";

/** How often the open session's processes are read again while the panel is shown, and the least gap between two reads. */
export const PROCESSES_POLL_MS = 5000;
export const PROCESSES_MIN_GAP_MS = 1500;

/** A runtime in words: `45 s`, `3 min 5 s`, `2 h 4 min`. */
export const formatRuntime = (milliseconds: number): string => {
    const seconds = Math.floor(milliseconds / 1000);

    if (seconds < 60) {
        return `${String(seconds)} s`;
    }

    const minutes = Math.floor(seconds / 60);

    if (minutes < 60) {
        return `${String(minutes)} min ${String(seconds % 60)} s`;
    }

    return `${String(Math.floor(minutes / 60))} h ${String(minutes % 60)} min`;
};

/** How the process stands, in words. */
export const stateText = (row: ProcessRow): string => {
    switch (row.state) {
        case "running": {
            return "running";
        }

        case "stopped": {
            return "stopped";
        }

        case "timedOut": {
            return "ended at its time limit";
        }

        default: {
            if (row.exitCode !== undefined) {
                return `exited with code ${String(row.exitCode)}`;
            }

            return row.signal === undefined ? "exited" : `ended by ${row.signal}`;
        }
    }
};

/** One row as the person reads it. The command is the agent's own text, shown as text and never as markup. */
export const rowText = (row: ProcessRow): string => `${row.id}: ${row.command} — ${stateText(row)}, ${row.state === "running" ? "running for" : "ran for"} ${formatRuntime(row.runtimeMs)}, ${String(row.outputBytes)} bytes of output`;

/** The Stop button's name: it says which process, so a screen reader hears what it ends. */
export const stopLabel = (row: ProcessRow): string => `Stop ${row.id} (${row.command}) and everything it started`;

/** The status line: what the list holds, so a process that appears or ends is announced once per change. */
export const statusText = (rows: ReadonlyArray<ProcessRow>): string => {
    if (rows.length === 0) {
        return "No background processes.";
    }

    const running = rows.filter((row) => row.state === "running").length;
    const noun = rows.length === 1 ? "background process" : "background processes";

    return `${String(rows.length)} ${noun}, ${String(running)} running.`;
};

/**
 * What the panel has drawn and may act on. A read that finishes after the session changed, or after a newer read began, is dropped, and a
 * Stop drawn for another session never reaches the agent; a repeat click on a row that is already stopping is ignored.
 */
export class ProcessesPanelModel {
    private serial = 0;

    private sessionId: string | undefined;

    private readAt = 0;

    private readonly stopping = new Set<string>();

    /** The open session changed (or none): everything drawn for the old one is void. */
    public select(sessionId: string | undefined): void {
        this.sessionId = sessionId;
        this.serial += 1;
        this.readAt = 0;
        this.stopping.clear();
    }

    /** Whether the panel should read now: it has a session, and the last read was long enough ago (or `force`). */
    public due(now: number, force = false): boolean {
        return this.sessionId !== undefined && (force || now - this.readAt >= PROCESSES_MIN_GAP_MS);
    }

    /** A read is starting for the open session; the token comes back to {@link accepts}. */
    public begin(now: number): number {
        this.serial += 1;
        this.readAt = now;

        return this.serial;
    }

    /** Whether the answer of the read `token` was taken for `sessionId` and is still the newest, so it may be drawn. */
    public accepts(token: number, sessionId: string): boolean {
        return token === this.serial && sessionId === this.sessionId;
    }

    /** A Stop on `id` was clicked on a row drawn for `sessionId`: false when it is for another session or is already going. */
    public beginStop(sessionId: string, id: string): boolean {
        if (sessionId !== this.sessionId || this.stopping.has(id)) {
            return false;
        }

        this.stopping.add(id);

        return true;
    }

    public endStop(id: string): void {
        this.stopping.delete(id);
    }

    public isStopping(id: string): boolean {
        return this.stopping.has(id);
    }
}
