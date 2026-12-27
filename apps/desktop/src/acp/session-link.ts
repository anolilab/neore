/** A session's link to its thread on the backend: `session_open` until the backend answers. The close of the session is `owed-sessions.ts`'s. */
import type { PostResult, SessionOpenInfo } from "./host-events";
import { jitteredBackoff } from "./host-events";

export class SessionLink {
    /** `null`: this session is not posted (the computer is not paired). */
    public threadId: string | null | undefined;

    private attempts = 0;

    /** The local session is over: no more `session_open`. */
    private closed = false;

    /** The poster is going away: nothing more is sent. */
    private halted = false;

    /** The `session_open` request being made ({@link SessionLink.answered}). */
    private inflight: Promise<void> | undefined;

    private opening = false;

    private timer: ReturnType<typeof setTimeout> | undefined;

    public constructor(
        private readonly sessionId: string,
        private readonly info: SessionOpenInfo,
        private readonly poster: {
            bound: (sessionId: string, threadId: string) => void;
            deviceId: () => string | undefined;
            /** The backend has no such session, or it is over there. */
            forgotten: (sessionId: string) => void;
            /** The session's open leaves: from now on the backend can know it, whatever becomes of the answer. */
            known: (sessionId: string, deviceId: string) => void;
            now: () => number;
            random: () => number;
            /** The session will not be posted: turns waiting on its thread are over. */
            released: (sessionId: string) => void;
            request: (payload: string) => Promise<PostResult>;
        },
    ) {}

    public stop(): void {
        this.halted = true;
        clearTimeout(this.timer);
    }

    /** Whether the local session has ended (`close`). */
    public get isClosed(): boolean {
        return this.closed;
    }

    /**
     * The local session ended: a `session_open` still being retried must not create a backend session for it. An open
     * in flight decides the thread: if it is answered with one, the session binds to it (`attempt`), and its held
     * report and close follow. Only an open that ends without a thread leaves the session local.
     */
    public close(): void {
        this.closed = true;
        clearTimeout(this.timer);

        if (this.threadId === undefined && !this.opening) {
            this.local();
        }
    }

    /**
     * Resolves once no `session_open` is on its way. A close waits for it: sent first, it would be answered "unknown" and the open would then create
     * a session nobody closes.
     */
    public async answered(): Promise<void> {
        await this.inflight;
    }

    /** The computer was paired after this session opened: tries `session_open` again if it was left local. */
    public paired(): void {
        if (this.closed || this.threadId !== null) {
            return;
        }

        this.threadId = undefined;
        void this.open();
    }

    /** Posts `session_open` until the backend answers with the thread. */
    public async open(): Promise<void> {
        // Once the poster has stopped, nothing opens again: a retry answered after the stop must not schedule one.
        if (this.opening || this.closed || this.halted) {
            return;
        }

        this.opening = true;
        this.inflight = this.attempt();
        await this.inflight;
    }

    private async attempt(): Promise<void> {
        try {
            const deviceId = this.poster.deviceId();

            if (deviceId === undefined) {
                this.local();

                return;
            }

            const payload = JSON.stringify({ deviceId, events: [{ ...this.info, kind: "session_open" }], issuedAt: this.poster.now(), kind: "turn", sessionId: this.sessionId, v: 1 });

            // A session the backend started is known there whatever it answers now.
            const startedByBackend = typeof this.threadId === "string";

            this.poster.known(this.sessionId, deviceId);

            const result = await this.poster.request(payload);

            if ((!startedByBackend && result.kind === "refused") || (result.kind === "ok" && result.ended)) {
                this.poster.forgotten(this.sessionId);
            }

            // Also when closed: a thread the backend answered with binds the session, so the report held for it can post
            // and the close follows it. `retryLater` does nothing once closed; the finally below ends the session locally.
            if (result.kind === "ok" && result.threadId !== undefined) {
                // An ended session (its thread was deleted in the app) takes no more turns.
                if (result.ended) {
                    this.local();
                } else {
                    this.threadId = result.threadId;
                    this.poster.bound(this.sessionId, result.threadId);
                }
            } else if (result.kind === "refused") {
                this.local();
            } else if (!this.closed) {
                this.retryLater();
            }
        } catch {
            this.retryLater();
        } finally {
            this.opening = false;

            // Closed while the open was in flight, and no thread came of it: the session stays local.
            if (this.closed && this.threadId === undefined) {
                this.local();
            }
        }
    }

    private local(): void {
        this.threadId = null;
        this.poster.released(this.sessionId);
    }

    private retryLater(): void {
        if (this.closed || this.halted) {
            return;
        }

        this.attempts += 1;
        this.timer = setTimeout(() => {
            this.timer = undefined;
            void this.open();
        }, jitteredBackoff(this.attempts, this.poster.random));
    }
}
