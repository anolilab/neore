/**
 * The sessions the backend can know of and has not been told the end of (reasoning: `docs/agents/desktop-owed-closes.md`). Each is one record, from the
 * moment its `session_open` leaves until the backend answered its close: kept on disk in `HostPoster`'s running-turns file, and sent from here alone.
 *
 * A record always says how its session is closed if nothing more is heard of it: `app_stopped` while the agent runs, then how it ended. Only an explicit
 * `closed` gives the plain close that ends the chat for good. It holds ids only: never a prompt, a path, a title or a word of the agent.
 */
import type { CloseReason, PostResult, SessionEnd } from "./host-events";
import { jitteredBackoff } from "./host-events";
import { isRecord } from "./signed-post";

type End = "app_stopped" | SessionEnd;

export interface OwedSession {
    /** The computer or server the session belongs to: its close is posted only while this is still the paired one. Unset: a turn of an older app's file named it. */
    deviceId?: string;
    end: End;
    sessionId: string;
}

/** The word each close carries; none is the plain close. The backend has no word of its own for an agent that ended by itself. */
const CLOSE_REASONS: Readonly<Record<End, CloseReason | undefined>> = {
    agent_ended: "app_stopped",
    app_stopped: "app_stopped",
    closed: undefined,
    stop_unanswered: "stop_unanswered",
};

/** The most records written: a session that never gets its close answered must not grow the file for good. The oldest go first. */
const MAX_OWED = 256;

/** How long a refused close waits for its next try: twice as long after each refusal, up to the second. */
const REFUSED_RETRY_MS = 60_000;
const REFUSED_RETRY_MAX_MS = 600_000;

const isEnd = (value: unknown): value is End => typeof value === "string" && Object.hasOwn(CLOSE_REASONS, value);

/** The records a file holds; anything that is not a record of this shape is left out. */
export const owedSessionsOf = (parsed: unknown): OwedSession[] => {
    const entries: unknown[] = isRecord(parsed) && Array.isArray(parsed.sessions) ? parsed.sessions : [];

    return entries.flatMap((entry) =>
        isRecord(entry) && typeof entry.deviceId === "string" && typeof entry.sessionId === "string" && isEnd(entry.end)
            ? [{ deviceId: entry.deviceId, end: entry.end, sessionId: entry.sessionId }]
            : [],
    );
};

export interface OwedSessionsOptions {
    /** The records changed: the file is to be written. */
    changed: () => void;
    deviceId: () => string | undefined;
    now: () => number;
    random: () => number;
    /** Resolves once what the backend must hear before the close has gone out: it takes nothing more for a session it has closed. */
    ready: (sessionId: string) => Promise<void>;
    request: (payload: string) => Promise<PostResult>;
}

export class OwedSessions {
    private readonly records = new Map<string, OwedSession>();

    /** Sessions an earlier run left and no agent of this run has: a message for one fails at once. Also after the close was answered. */
    private readonly lost = new Set<string>();

    /** The ones of them a start is opening again, under the same id: alive, unless that start fails. */
    private readonly restarting = new Set<string>();

    /** The records whose close is on its way. A session that is opened again gets a new record, which a close on its way neither closes nor settles. */
    private readonly sending = new WeakSet<OwedSession>();

    private stopped = false;

    public constructor(private readonly options: OwedSessionsOptions) {}

    /** What the next write holds, oldest first. */
    public list(): OwedSession[] {
        return Array.from(this.records.values(), (record) => record).slice(-MAX_OWED);
    }

    /** What the last run left. */
    public adopt(left: ReadonlyArray<OwedSession>): void {
        for (const record of left) {
            this.lost.add(record.sessionId);

            if (!this.records.has(record.sessionId)) {
                this.records.set(record.sessionId, record);
            }
        }
    }

    public isLost(sessionId: string): boolean {
        return this.lost.has(sessionId);
    }

    /** The sessions an earlier run left that are still to be closed. */
    public left(): string[] {
        return this.list().flatMap(({ sessionId }) => (this.lost.has(sessionId) ? [sessionId] : []));
    }

    /** A start of this session was accepted. One that an earlier run left is not lost while it runs: it is neither closed nor refused a message. */
    public startBegins(sessionId: string): void {
        if (!this.lost.delete(sessionId)) {
            return;
        }

        this.restarting.add(sessionId);

        const record = this.records.get(sessionId);

        if (record !== undefined) {
            this.records.set(sessionId, { ...record });
        }
    }

    /** That start failed. Returns whether the session is lost again, and so to be closed. */
    public startFailed(sessionId: string): boolean {
        if (!this.restarting.delete(sessionId)) {
            return false;
        }

        this.lost.add(sessionId);

        return true;
    }

    /** An agent runs for this session in this process: what an earlier run left under its id no longer holds. */
    public opened(sessionId: string): void {
        if (this.lost.delete(sessionId) || this.restarting.delete(sessionId)) {
            this.records.delete(sessionId);
        }
    }

    /** The session's open leaves for the backend, so the backend can know it, whether or not the answer arrives. */
    public known(sessionId: string, deviceId: string): void {
        if (this.stopped || this.records.get(sessionId)?.deviceId === deviceId) {
            return;
        }

        this.records.set(sessionId, { deviceId, end: "app_stopped", sessionId });
        this.options.changed();
    }

    /** The backend has no such session, or it is over there: nothing is owed. */
    public forget(sessionId: string): void {
        if (this.records.delete(sessionId)) {
            this.options.changed();
        }
    }

    /** The session ended here. Not after `stop`: a quit kills the agents, and an exit seen after it is the app's end, which the record says already. */
    public ended(sessionId: string, end: SessionEnd): void {
        const record = this.records.get(sessionId);

        if (record !== undefined && !this.stopped) {
            record.end = end;
            this.options.changed();
        }
    }

    /** Sends the close of a session until the backend answers that it is over, which it also says for one it does not know. Not waited for. */
    public close(sessionId: string): void {
        const record = this.records.get(sessionId);

        if (record === undefined || this.sending.has(record)) {
            return;
        }

        this.sending.add(record);
        void this.send(record);
    }

    /** Nothing more is sent. What is still owed is in the file, for the next start. */
    public stop(): void {
        this.stopped = true;
    }

    private async send(record: OwedSession): Promise<void> {
        const isOwed = (): boolean => this.records.get(record.sessionId) === record;
        let refusals = 0;

        for (let attempt = 1; ; attempt += 1) {
            // eslint-disable-next-line no-await-in-loop -- one try at a time, each after the one before it was not answered
            await this.options.ready(record.sessionId);

            if (this.stopped || !isOwed()) {
                return;
            }

            // eslint-disable-next-line no-await-in-loop -- as above
            const answer = await this.post(record);

            if (answer === "over") {
                if (isOwed()) {
                    this.forget(record.sessionId);
                }

                return;
            }

            refusals += answer === "refused" ? 1 : 0;

            // A refusal settles nothing: an organization's rule can pass in a minute, as can a wrong clock. It is only asked about more rarely.
            const wait
                = answer === "refused"
                    ? Math.min(REFUSED_RETRY_MAX_MS, REFUSED_RETRY_MS * 2 ** Math.min(refusals - 1, 10))
                    : jitteredBackoff(attempt, this.options.random);

            // eslint-disable-next-line no-await-in-loop -- the wait between two tries
            await new Promise((resolve) => {
                setTimeout(resolve, wait).unref();
            });
        }
    }

    private async post(record: OwedSession): Promise<"over" | "refused" | "retry"> {
        const deviceId = this.options.deviceId();

        if (deviceId === undefined) {
            return "retry";
        }

        // Another pairing: the session is not this device's to close.
        if (record.deviceId !== undefined && record.deviceId !== deviceId) {
            return "over";
        }

        const reason = CLOSE_REASONS[record.end];

        try {
            const result = await this.options.request(
                JSON.stringify({
                    close: true,
                    deviceId,
                    events: [],
                    issuedAt: this.options.now(),
                    kind: "turn",
                    ...reason !== undefined && { reason },
                    sessionId: record.sessionId,
                    v: 1,
                }),
            );

            if (result.kind === "ok" && result.ended) {
                return "over";
            }

            return result.kind === "refused" ? "refused" : "retry";
        } catch {
            return "retry";
        }
    }
}
