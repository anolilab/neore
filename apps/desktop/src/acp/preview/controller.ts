/**
 * The previews a session has open: the checks that run before one opens, the guard that runs every few seconds
 * while it is open, and the one preview a session may hold. Local window only; nothing here is reachable from a page,
 * the backend or an ACP command, and no URL ever comes in: a request names a process (pid, start time, name) and a
 * port, and the address is rebuilt from the live row each time.
 *
 * Everything outside (the process table, the sockets, the probe, the window, the clock) is injected, so each rule is
 * tested against fakes.
 */
import type { PortView, StopTarget } from "../ports/ports";
import { sameProcess as sameListedProcess, STOP_REASON } from "../ports/ports";
import type { PortListeners } from "../ports/process-table";
import type { OpenablePreview } from "./eligibility";
import { previewTarget } from "./eligibility";
import type { ProbeResult, ProbeTarget } from "./probe";
import type { ShareMark } from "./share";

/** How often an open preview is checked again: the same pace as the ports list. */
export const GUARD_MS = 5000;

/** The process and port the person pressed "Open preview" on, as the ports list gave them. */
export interface PreviewRequest extends StopTarget {
    port: number;
}

export type PreviewOutcome = { opened: true } | { opened: false; reason: string };

/** What the row shows beside a port: a preview is open for it (and shared, `share.ts`), or it was and has ended (with the reason, in plain words). */
export type PreviewMark = { reason: string; state: "ended" } | { share?: ShareMark; state: "open" };

export type PortRow = PortView & { preview?: PreviewMark };

export interface PreviewWindowHandle {
    close: () => void;
    focus: () => void;
    /** Called once when the window is gone, whoever closed it; `reason` is set when the window closed itself. */
    onClosed: (listener: (reason?: string) => void) => void;
    /** Says in the window's title that other devices see the page, or no longer. */
    setShared: (isShared: boolean) => void;
}

/** An open preview, as the one that shares it needs it. */
export interface OpenPreview {
    handle: PreviewWindowHandle;
    /** Whether the server is still the one the preview was opened for: the guard's last look, or a new one when that is too long ago. */
    stillServes: () => Promise<boolean>;
    url: string;
}

export interface PreviewDependencies {
    /** The agent's listening rows, re-validated against the live process table (`PortsService.list`). */
    list: (agentPid: number | undefined) => Promise<PortView[]>;
    /** Every listening socket on this computer, for the check that no other process could answer in place of the agent's. */
    listeners: () => Promise<PortListeners>;
    log: (message: string) => void;
    now: () => number;
    /** Told that the window should read the ports again. */
    onChange: () => void;
    /** Told that a session's preview is over, before its window goes. */
    onEnded?: (sessionId: string) => void;
    /** Opens the isolated window for a target. Absent where there is none (a server's manager, a test). */
    openWindow?: (target: OpenablePreview) => PreviewWindowHandle;
    probe: (target: ProbeTarget) => Promise<ProbeResult>;
    /** Runs `run` every `ms` until the returned function is called. */
    repeat: (run: () => void, ms: number) => () => void;
}

/** Fixed words: what a refusal or an ended preview says never carries text from a page, an agent or the process list. */
export const PREVIEW_REASON = {
    already: "a preview is already open for this session; close it first",
    busy: "a preview is already being opened for this session",
    changed: "the server's address changed",
    closedByUser: "the preview window was closed",
    crashed: "the page crashed",
    gone: STOP_REASON.gone,
    loadFailed: "the page could not be loaded",
    quit: "the app is quitting",
    requested: "the preview was closed",
    sessionEnded: "the session ended",
    unavailable: "previews are not available here",
    unreadable: "the listening sockets could not be read to check it",
} as const;

/** Ends the person chose or that leave nothing to explain: no mark is kept on the row. */
const QUIET_REASONS: ReadonlySet<string> = new Set([PREVIEW_REASON.closedByUser, PREVIEW_REASON.quit, PREVIEW_REASON.requested]);

type Verified = { ok: false; reason: string } | { ok: true; target: OpenablePreview };

/** The same process (the ports list's own identity rule: a pid alone is not identity) on the same port. */
const sameProcess = (row: PreviewRequest, key: PreviewRequest): boolean => row.port === key.port && sameListedProcess(row, key);

interface Live {
    agentPid: () => number | undefined;
    handle: PreviewWindowHandle;
    key: PreviewRequest;
    /** When the server was last seen to be the same one. */
    seenAt: number;
    stopGuard: () => void;
    url: string;
}

export class PreviewController {
    /** The opens that were cancelled while they ran, with why: an open that finds itself here creates no window. */
    private readonly cancelled = new Map<string, string>();

    /** The previews whose guard is reading right now: a tick that finds its preview here is skipped, so reads never pile up. */
    private readonly checking = new Map<Live, Promise<void>>();

    private readonly ended = new Map<string, { key: PreviewRequest; reason: string }>();

    private readonly live = new Map<string, Live>();

    private readonly opening = new Set<string>();

    public constructor(private readonly dependencies: PreviewDependencies) {}

    /**
     * Opens a preview for the process and port the request names, if that process is, right now, a server below the
     * session's agent that may be opened, and answers as a plain HTTP server. Throws only what reading the process
     * table throws (the list is unavailable on this computer); every other refusal is an outcome with its reason.
     */
    public async open(sessionId: string, request: PreviewRequest, agentPid: () => number | undefined): Promise<PreviewOutcome> {
        const { openWindow } = this.dependencies;

        if (openWindow === undefined) {
            return { opened: false, reason: PREVIEW_REASON.unavailable };
        }

        const existing = this.live.get(sessionId);

        if (existing !== undefined) {
            if (sameProcess(request, existing.key)) {
                existing.handle.focus();

                return { opened: true };
            }

            return { opened: false, reason: PREVIEW_REASON.already };
        }

        if (this.opening.has(sessionId)) {
            return { opened: false, reason: PREVIEW_REASON.busy };
        }

        this.opening.add(sessionId);
        this.cancelled.delete(sessionId);
        this.ended.delete(sessionId);

        try {
            const first = await this.verify(agentPid, request);

            if (!first.ok) {
                return { opened: false, reason: first.reason };
            }

            const probed = await this.dependencies.probe(first.target);

            if (!probed.ok) {
                return { opened: false, reason: probed.reason };
            }

            // The server could have stopped, or another process taken its port, while it was probed: judge it again before the window loads.
            const second = await this.verify(agentPid, request, first.target.url);

            if (!second.ok) {
                return { opened: false, reason: second.reason };
            }

            // The session was closed, forgotten or the app quit while these checks ran: nothing is left to show it in.
            const cancelled = this.cancelled.get(sessionId);

            if (cancelled !== undefined) {
                return { opened: false, reason: cancelled };
            }

            this.start(sessionId, request, agentPid, second.target, openWindow(second.target));

            return { opened: true };
        } finally {
            this.opening.delete(sessionId);
            this.cancelled.delete(sessionId);
        }
    }

    /** The session's open preview, or undefined. */
    public current(sessionId: string): OpenPreview | undefined {
        const live = this.live.get(sessionId);

        if (live === undefined) {
            return undefined;
        }

        return {
            handle: live.handle,
            stillServes: async () => {
                // The guard looks every `GUARD_MS`; one that is late (the computer slept) is not relied on.
                if (this.dependencies.now() - live.seenAt > 2 * GUARD_MS) {
                    await this.guard(sessionId, live);
                }

                return this.live.get(sessionId) === live && this.dependencies.now() - live.seenAt <= 2 * GUARD_MS;
            },
            url: live.url,
        };
    }

    /** Closes the session's preview, if it has one. The window is told by the change event. */
    public close(sessionId: string, reason: string = PREVIEW_REASON.requested): void {
        if (this.opening.has(sessionId)) {
            this.cancelled.set(sessionId, reason);
        }

        const live = this.live.get(sessionId);

        if (live !== undefined) {
            this.end(sessionId, live, reason);
        }
    }

    /** Closes every preview, synchronously: the app is quitting. */
    public closeAll(reason: string = PREVIEW_REASON.quit): void {
        for (const sessionId of this.opening) {
            this.cancelled.set(sessionId, reason);
        }

        for (const [sessionId, live] of this.live) {
            this.end(sessionId, live, reason);
        }
    }

    /** The session is gone: nothing about its previews is kept. */
    public forget(sessionId: string): void {
        this.close(sessionId, PREVIEW_REASON.sessionEnded);
        this.ended.delete(sessionId);
    }

    /** The ports list with a mark on the row a preview is open for, or ended on. */
    public mark(sessionId: string, rows: PortView[], share?: ShareMark): PortRow[] {
        const live = this.live.get(sessionId)?.key;
        const ended = this.ended.get(sessionId);

        return rows.map((row) => {
            if (live !== undefined && sameProcess(row, live)) {
                return { ...row, preview: { state: "open", ...share !== undefined && { share } } };
            }

            return ended !== undefined && sameProcess(row, ended.key) ? { ...row, preview: { reason: ended.reason, state: "ended" } } : row;
        });
    }

    /** One fresh read: the same process still listens below the agent on that port, may be opened, and is not shadowed. `url` is the address it must still have. */
    private async verify(agentPid: () => number | undefined, key: PreviewRequest, url?: string): Promise<Verified> {
        const pid = agentPid();
        const rows = await this.dependencies.list(pid);

        // A pid is reused only after its process ended, which ends the session: an agent that ended while its ports were read may have handed its pid to another process.
        if (pid === undefined || agentPid() !== pid) {
            return { ok: false, reason: PREVIEW_REASON.sessionEnded };
        }

        // One process can listen on several addresses of a port (`10.0.0.5` and `127.0.0.1`): the request names the process and the port, so the row that may be opened is the one that counts.
        const candidates = rows.filter((candidate) => sameProcess(candidate, key));

        if (candidates.length === 0) {
            return { ok: false, reason: PREVIEW_REASON.gone };
        }

        let read: PortListeners;

        try {
            read = await this.dependencies.listeners();
        } catch {
            return { ok: false, reason: PREVIEW_REASON.unreadable };
        }

        let refusal: string = PREVIEW_REASON.gone;

        for (const [index, candidate] of candidates.entries()) {
            const target = previewTarget(candidate, read, rows);

            if (!target.ok) {
                // The first row's reason is the one worth showing when none can be opened.
                refusal = index === 0 ? target.reason : refusal;
            } else if (url === undefined || target.url === url) {
                return { ok: true, target };
            } else {
                refusal = PREVIEW_REASON.changed;
            }
        }

        return { ok: false, reason: refusal };
    }

    private start(sessionId: string, key: PreviewRequest, agentPid: () => number | undefined, target: OpenablePreview, handle: PreviewWindowHandle): void {
        const live: Live = { agentPid, handle, key, seenAt: this.dependencies.now(), stopGuard: () => undefined, url: target.url };

        this.live.set(sessionId, live);
        live.stopGuard = this.dependencies.repeat(() => {
            // eslint-disable-next-line unicorn/prefer-await -- a timer callback; `guard` catches everything itself
            this.guard(sessionId, live).catch(() => {});
        }, GUARD_MS);
        handle.onClosed((reason) => {
            this.endIfCurrent(sessionId, live, reason ?? PREVIEW_REASON.closedByUser);
        });
        this.dependencies.log(`[preview] open session=${sessionId} port=${String(key.port)}`);
        this.dependencies.onChange();
    }

    /** Runs the checks again; a preview that fails any of them is closed with the reason, and the row says why. Whoever asks meanwhile waits for the same look. */
    private async guard(sessionId: string, live: Live): Promise<void> {
        const running = this.checking.get(live);

        if (running !== undefined) {
            await running;

            return;
        }

        const look = this.look(sessionId, live);

        this.checking.set(live, look);

        try {
            await look;
        } finally {
            this.checking.delete(live);
        }
    }

    private async look(sessionId: string, live: Live): Promise<void> {
        try {
            const result = await this.verify(live.agentPid, live.key, live.url);

            if (result.ok) {
                Object.assign(live, { seenAt: this.dependencies.now() });
            } else {
                this.endIfCurrent(sessionId, live, result.reason);
            }
        } catch {
            // Whatever could not be read cannot be shown to be the same server: the preview ends rather than stays on trust.
            this.endIfCurrent(sessionId, live, PREVIEW_REASON.unreadable);
        }
    }

    private endIfCurrent(sessionId: string, live: Live, reason: string): void {
        if (this.live.get(sessionId) === live) {
            this.end(sessionId, live, reason);
        }
    }

    private end(sessionId: string, live: Live, reason: string): void {
        this.live.delete(sessionId);
        this.dependencies.onEnded?.(sessionId);

        // A close the person asked for needs no explanation on the row; any other end says why.
        if (!QUIET_REASONS.has(reason)) {
            this.ended.set(sessionId, { key: live.key, reason });
        }

        live.stopGuard();
        live.handle.close();
        this.dependencies.log(`[preview] close session=${sessionId} port=${String(live.key.port)} reason=${reason}`);
        this.dependencies.onChange();
    }
}
