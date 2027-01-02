/**
 * Messages that reach this computer before their session is open (acp-agent-host.md §4.6).
 *
 * A phone can send just after it started a session, and the relay can claim the `acp_send` before the `acp_start`
 * it follows. The command is acknowledged once its receipt is on disk (`commands.ts`), and is carried out when the
 * session opens:
 *
 * **Held** while the session is starting or not known yet. The turn's channel is opened at once, so the backend
 * shows the turn as received and its reaper keeps hearing from it.
 *
 * **Sent, in the order they arrived,** when the session opens.
 *
 * **Failed with a reason** when the session never opens, when the envelope expires first, or when the turn is
 * cancelled meanwhile: the stream ends with an error, never with silence.
 *
 * A session already open takes the message at once. One that has ended refuses it.
 */
import type { AppliedCall, Held } from "./commands";
import { ACCEPTED, HELD } from "./commands";
import type { SessionObserver } from "./host-events";
import type { OriginCall, OriginKind, OriginRefusal } from "./origin-prompts";
import type { SessionStatus } from "./types";

export const NEVER_OPENED = "the agent did not open its session in time, so the message was not sent";
export const NOT_OPEN_HERE = "this session is not open on this computer, so the message was not sent";
/** Why a message for a session an earlier run of the app left behind fails at once: nothing in this run will ever open it, so waiting would only delay the answer. */
export const LEFT_BEHIND = "the app on this computer was restarted since this session began, so the message was not sent; send it again";
/** Why a message held with account guidance fails when its server is removed. */
export const SERVER_REMOVED = "the server was removed, so the message was not sent; send it again";
/** What a held message with account guidance fails with when the person switches guidance off for its computer or server. */
export const CONTEXT_SWITCHED_OFF = "account guidance was switched off, so the message was not sent; send it again";
/** What it fails with when the consent it was accepted under has gone (a pairing, an unpair, or an off and on again) though the switch is on. */
export const CONTEXT_CHANGED = "the consent for account guidance changed, so the message was not sent; send it again";

/** How long a message waits for a session this computer has not heard of: the start it follows is claimed within moments, or never comes. */
export const UNKNOWN_SESSION_WAIT_MS = 30_000;

/**
 * How long a message waits for a session that first fetches the work of another computer, whatever its own envelope says: as long as the backend gives such a
 * session to open (`HANDOFF_START_GRACE_MS` in `backend/lunora/acp/lib/constants.ts`, whose test reads this).
 */
export const HANDOFF_OPEN_WAIT_MS = 6 * 60_000;
/** How long a failed start is remembered for the messages that follow it (a command lives five minutes), and how many are. */
const FAILURE_KEEP_MS = 5 * 60_000;
const MAX_FAILURES = 64;

/** What a start that failed is to a prompt nobody typed. */
export interface FailedForOrigin {
    /** The one kind of origin it is so for; every kind where this is left out. */
    kind?: OriginKind;
    refusal: OriginRefusal;
    /** What such a message fails with, in place of the reason for all others. */
    words?: string;
}

interface StartFailure {
    forOrigin: FailedForOrigin | undefined;
    reason: string;
}

/** What the failure of its start is to a message from `origin`, where it has a reason of its own for that. */
const ownFailureOf = ({ forOrigin }: StartFailure, origin: OriginCall | undefined): FailedForOrigin | undefined =>
    (origin !== undefined && (forOrigin?.kind === undefined || forOrigin.kind === origin.kind) ? forOrigin : undefined);

interface HeldSend {
    /** It holds text the person did not write (`as-written.ts`). */
    asWritten?: boolean;
    callId: string;
    /** The account guidance that came with the message, kept in memory beside it for the hold and handed over with it. */
    context?: string;
    expiresAt: number;
    /** The consent epoch of its target the call was accepted under (`AppliedCall.guidanceEpoch`). */
    guidanceEpoch?: number;
    /** The person goes on with work nobody typed (`origin-guard.ts`). */
    holdToAsking?: boolean;
    /** It is taken as the prompt before it was (`as-written.ts`). */
    keepStanding?: boolean;
    /** It brings words an API key wrote (`origin-guard.ts`). */
    keyWords?: boolean;
    /** What sent it, when nobody typed it. */
    origin: OriginCall | undefined;
    sessionId: string;
    text: string;
    timer: ReturnType<typeof setTimeout>;
    turnId: string;
}

export interface EarlySendsOptions {
    /** Whether the person's switch for account guidance is on right now for the computer or server these messages are for. */
    contextAllowed?: () => boolean;
    /** The command's receipt can leave the log: the message was sent, or ended with an error. `strict`: a failed write is thrown, not left to the next one. */
    finished: (callId: string, strict?: boolean) => Promise<void> | void;
    /** The epoch of the consent for account guidance of the computer or server these messages are for, as it stands now. */
    guidanceEpoch?: () => number;
    /** Whether an earlier run of the app left this session behind (`HostPoster.isLost`): a message for it fails now, not after the wait for a session nobody has heard of. */
    isLost?: (sessionId: string) => boolean;
    log?: (message: string) => void;
    now?: () => number;
    observer: Pick<SessionObserver, "turnEnded"> & { turnHeld?: (sessionId: string, turnId: string, user: string, threadId: string) => void };
    /** Hands the message to an open session, with its account guidance when it came with some. Throws when it cannot take it. */
    send: (sessionId: string, text: string, options: { asWritten?: boolean; context?: string; holdToAsking?: boolean; keepStanding?: boolean; keyWords?: boolean; origin: OriginCall | undefined; turnId: string }) => void;
    /** What the manager knows of the session. `undefined`: it has not heard of it (yet). */
    statusOf: (sessionId: string) => SessionStatus | undefined;
}

export class EarlySends {
    private readonly held = new Map<string, HeldSend[]>();

    /** sessionId → until when its start is waited for, for a start that is known to take longer. */
    private readonly expected = new Map<string, number>();

    /** sessionId → why its start failed, for the messages that arrive after it. */
    private readonly failures = new Map<string, StartFailure & { until: number }>();

    public constructor(private readonly options: EarlySendsOptions) {}

    /** Whether a message is waiting for its session to open. */
    public get waiting(): boolean {
        return this.held.size > 0;
    }

    /** Sends the message now, or holds it. Throws to refuse one for a session that has ended. */
    public submit(command: { asWritten?: boolean; context?: string; holdToAsking?: boolean; keepStanding?: boolean; keyWords?: boolean; sessionId: string; text: string; turnId: string }, call: Pick<AppliedCall, "callId" | "expiresAt" | "guidanceEpoch" | "origin" | "threadId">): Held | typeof ACCEPTED {
        const { asWritten, context, holdToAsking, keepStanding, keyWords, sessionId, text, turnId } = command;
        const status = this.options.statusOf(sessionId);

        if (status === "ended") {
            throw new Error("this session has ended");
        }

        if (status === "idle" || status === "busy") {
            this.options.send(sessionId, text, { asWritten, context, holdToAsking, keepStanding, keyWords, origin: call.origin, turnId });

            return ACCEPTED;
        }

        if (status === undefined && this.options.isLost?.(sessionId) === true) {
            throw new Error(LEFT_BEHIND);
        }

        if (call.threadId === undefined) {
            throw new Error("this session is not open yet");
        }

        const failure = status === undefined ? this.failureOf(sessionId) : undefined;

        if (failure !== undefined) {
            throw new Error(ownFailureOf(failure, call.origin)?.refusal ?? `the agent did not start: ${failure.reason}`);
        }

        const until = this.expected.get(sessionId);
        const expiresAt = Math.max(call.expiresAt, until ?? 0);
        const wait = Math.max(0, expiresAt - this.now());
        const entry: HeldSend = {
            asWritten,
            callId: call.callId,
            ...context !== undefined && { context },
            expiresAt,
            ...call.guidanceEpoch !== undefined && { guidanceEpoch: call.guidanceEpoch },
            holdToAsking,
            keepStanding,
            keyWords,
            origin: call.origin,
            sessionId,
            text,
            // A session nobody has heard of is waited for briefly; one that is starting, until the envelope expires.
            timer: setTimeout(() => this.timedOut(entry), status === undefined && until === undefined ? Math.min(wait, UNKNOWN_SESSION_WAIT_MS) : wait),
            turnId,
        };

        entry.timer.unref();
        this.held.set(sessionId, [...this.held.get(sessionId) ?? [], entry]);
        this.options.observer.turnHeld?.(sessionId, turnId, text, call.threadId);

        return HELD;
    }

    /** A start that takes longer than most is under way: the messages for its session, those held already among them, wait as long as it may take. */
    public expect(sessionId: string, waitMs: number): void {
        const until = this.now() + waitMs;
        const waiting = this.held.get(sessionId) ?? [];

        this.expected.set(sessionId, until);

        for (const entry of waiting) {
            clearTimeout(entry.timer);
            entry.expiresAt = Math.max(entry.expiresAt, until);
            entry.timer = setTimeout(() => this.timedOut(entry), entry.expiresAt - this.now());
            entry.timer.unref();
        }
    }

    /** The session is open: what waited for it goes in, in the order it arrived. */
    public opened(sessionId: string): void {
        const waiting = this.held.get(sessionId) ?? [];

        this.held.delete(sessionId);
        this.expected.delete(sessionId);
        this.failures.delete(sessionId);

        for (const entry of waiting) {
            clearTimeout(entry.timer);

            if (this.now() >= entry.expiresAt) {
                void this.end(entry, NEVER_OPENED);

                continue;
            }

            // Judged again as it is released: a pairing or a switch that changed meanwhile must stop guidance held under the old one,
            // also when the switch is on again by now (a re-paired server is not the one that was asked).
            if (entry.context !== undefined && this.options.contextAllowed?.() === false) {
                void this.end(entry, CONTEXT_SWITCHED_OFF);

                continue;
            }

            if (entry.context !== undefined && entry.guidanceEpoch !== undefined && this.options.guidanceEpoch?.() !== entry.guidanceEpoch) {
                void this.end(entry, CONTEXT_CHANGED);

                continue;
            }

            try {
                this.options.send(entry.sessionId, entry.text, { asWritten: entry.asWritten, context: entry.context, holdToAsking: entry.holdToAsking, keepStanding: entry.keepStanding, keyWords: entry.keyWords, origin: entry.origin, turnId: entry.turnId });
                void this.options.finished(entry.callId);
            } catch (error) {
                void this.end(entry, `the agent could not take the message: ${(error as Error).message}`);
            }
        }
    }

    /** The session did not open: every message waiting for it fails with the reason, or with what it is to one nobody typed. */
    public failed(sessionId: string, reason: string, forOrigin?: FailedForOrigin): void {
        const waiting = this.held.get(sessionId) ?? [];

        this.held.delete(sessionId);
        this.expected.delete(sessionId);
        this.remember(sessionId, { forOrigin, reason });

        for (const entry of waiting) {
            clearTimeout(entry.timer);

            const own = ownFailureOf({ forOrigin, reason }, entry.origin);

            void this.end(entry, `the agent did not start, so the message was not sent: ${own?.words ?? reason}`, { originRefusal: own?.refusal });
        }
    }

    /** The turns of this kind of origin that wait for their session, as the manager counts those that run or are queued. */
    public originTurns(kind: OriginKind): { sessionId: string; turnId: string }[] {
        const turns = [...this.held].flatMap(([, waiting]) => waiting).filter(({ origin }) => origin?.kind === kind);

        return turns.map(({ sessionId, turnId }) => {
            return { sessionId, turnId };
        });
    }

    /** Whether a message waits for this session that another than this kind of origin sent: the person, or another kind. */
    public holdsOther(sessionId: string, kind: OriginKind): boolean {
        return this.held.get(sessionId)?.some(({ origin }) => origin?.kind !== kind) === true;
    }

    /** Whether a message the person typed waits for this session. */
    public holdsTyped(sessionId: string): boolean {
        return this.held.get(sessionId)?.some(({ origin }) => origin === undefined) === true;
    }

    /** Whether a message waits for this session. */
    public holds(sessionId: string): boolean {
        return this.held.has(sessionId);
    }

    /** Stop for a turn still held: it is withdrawn and its stream told it was cancelled. */
    public cancel(sessionId: string, turnId: string): boolean {
        const waiting = this.held.get(sessionId) ?? [];
        const index = waiting.findIndex((entry) => entry.turnId === turnId);
        const [entry] = index === -1 ? [] : waiting.splice(index, 1);

        if (entry === undefined) {
            return false;
        }

        this.forgetIfEmpty(sessionId, waiting);
        clearTimeout(entry.timer);
        this.options.observer.turnEnded(sessionId, turnId, "cancelled", undefined, { neverSent: true });
        void this.options.finished(entry.callId);

        return true;
    }

    /**
     * The person switched account guidance off here: a message still held with some is removed and its turn fails, so the guidance
     * is not handed to an agent after the switch said no. A message held without any is left alone, and one already handed to its
     * session has run under the setting it was accepted with.
     */
    public async withdrawContext(reason: string): Promise<void> {
        const revoked: (Promise<void> | void)[] = [];

        for (const [sessionId, waiting] of this.held) {
            const withContext = waiting.filter((entry) => entry.context !== undefined);

            for (const entry of withContext) {
                clearTimeout(entry.timer);
                waiting.splice(waiting.indexOf(entry), 1);
                revoked.push(this.end(entry, reason, { strict: true }));
            }

            this.forgetIfEmpty(sessionId, waiting);
        }

        // The turns have failed and the entries are gone from memory by now; this says when the log no longer holds them, or why not.
        await Promise.all(revoked);
    }

    /** Ends a turn that was held and never ran; the one place that tells its stream and clears its receipt. */
    private end(entry: HeldSend, reason: string, { originRefusal, strict = false }: { originRefusal?: OriginRefusal; strict?: boolean } = {}): Promise<void> | void {
        this.options.log?.(`[acp-host] a held message was not sent: ${reason}`);
        this.options.observer.turnEnded(entry.sessionId, entry.turnId, "failed", reason.slice(0, 1000), { ...entry.origin !== undefined && { originRefusal }, neverSent: true });

        return this.options.finished(entry.callId, strict);
    }

    private remember(sessionId: string, failure: StartFailure): void {
        const now = this.now();

        for (const [id, { until }] of this.failures) {
            if (until <= now) {
                this.failures.delete(id);
            }
        }

        this.failures.delete(sessionId);
        this.failures.set(sessionId, { ...failure, until: now + FAILURE_KEEP_MS });

        while (this.failures.size > MAX_FAILURES) {
            this.failures.delete(this.failures.keys().next().value as string);
        }
    }

    private failureOf(sessionId: string): StartFailure | undefined {
        const known = this.failures.get(sessionId);

        return known !== undefined && known.until > this.now() ? known : undefined;
    }

    /** The wait is over: a session that appeared meanwhile is waited for until the envelope expires, any other is not open here. */
    private timedOut(entry: HeldSend): void {
        const status = this.options.statusOf(entry.sessionId);
        const remaining = entry.expiresAt - this.now();

        if (status !== undefined && status !== "ended" && remaining > 0) {
            // eslint-disable-next-line no-param-reassign -- the held entry owns its timer, which `opened` and `cancel` clear
            entry.timer = setTimeout(() => this.fail(entry, NEVER_OPENED), remaining);
            entry.timer.unref();

            return;
        }

        this.fail(entry, status === undefined && remaining > 0 ? NOT_OPEN_HERE : NEVER_OPENED);
    }

    private fail(entry: HeldSend, reason: string): void {
        const waiting = this.held.get(entry.sessionId) ?? [];
        const index = waiting.indexOf(entry);

        if (index === -1) {
            return;
        }

        waiting.splice(index, 1);
        this.forgetIfEmpty(entry.sessionId, waiting);
        void this.end(entry, reason);
    }

    /** A session with nothing held leaves no key behind. */
    private forgetIfEmpty(sessionId: string, waiting: HeldSend[]): void {
        if (waiting.length === 0) {
            this.held.delete(sessionId);
        }
    }

    private now(): number {
        return (this.options.now ?? Date.now)();
    }
}
