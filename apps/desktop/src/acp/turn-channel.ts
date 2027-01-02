/** One turn's output on its way to the backend, in order, one batch at a time (`ingest.ts` has the rules). */
import type { HostEvent, PostResult, TurnEndEvent } from "./host-events";
import { jitteredBackoff, turnEndEvent, wireBytes } from "./host-events";

/** At most one post per turn in this interval. */
export const POST_INTERVAL_MS = 250;
/** A turn with nothing to say still posts this often, so the backend's reaper does not time it out. */
export const KEEPALIVE_MS = 30_000;
/** Where a probe for the backend's next `seq` starts; far past anything a turn writes, so the answer is a 409. */
const PROBE_SEQ = 1_000_000_000;

/** A text event's longest text. The backend takes 65536; a smaller piece keeps a post well under its body cap after JSON escaping, twice. */
const MAX_EVENT_TEXT = 16_000;
/** What one post's events add to its body, in UTF-8 bytes. The backend refuses a body past 256 KiB; the rest is the envelope and headroom. */
const MAX_BATCH_BYTES = 200_000;
const MAX_BATCH_EVENTS = 200;
/** Unsent output a turn holds while the backend is out of reach; past this, new text is dropped, not the turn. */
const MAX_PENDING_JSON = 4_000_000;

/** The `error` of a turn that finished although some of the agent's words were dropped: the backend says it when no answer is left. */
const LOST_TEXT = "The agent's answer was lost: this computer could not reach the server for too long.";

/** The same events with the end of the turn stripped of its summary; undefined when no event carries one. */
const withoutSummary = (events: HostEvent[]): HostEvent[] | undefined => {
    if (events.every((event) => event.kind !== "turn_end" || event.summary === undefined)) {
        return undefined;
    }

    return events.map((event) => event.kind === "turn_end" ? { ...event, summary: undefined } : event);
};

/**
 * The kinds of event that are posted alone, so a receiver that refuses them (one that predates them, or will not take one) costs that event and
 * not the turn's output: a file checkpoint, a word about the linked server, and each event of a form question. Order is the queue's: they stay between `turn_start` and `turn_end`.
 */
type ApartKind = "checkpoint" | "linked_server" | "question" | "steer";

const APART_NAMES: Record<ApartKind, string> = {
    checkpoint: "a file checkpoint",
    linked_server: "a word about the linked server",
    question: "a form question's event",
    steer: "a steer event",
};

const QUESTION_KINDS = new Set<string>(["question_refused", "question_request", "question_resolved"]);

const apartOf = (event: HostEvent): ApartKind | undefined => {
    switch (event.kind) {
        case "checkpoint":
        case "linked_server":
        case "steer": {
            return event.kind;
        }
        default: {
            return QUESTION_KINDS.has(event.kind) ? "question" : undefined;
        }
    }
};

const jsonLength = (event: HostEvent): number => JSON.stringify(event).length;

interface Inflight {
    events: HostEvent[];
    firstSeq: number;
}

/** What a channel needs from the poster it belongs to. */
export interface ChannelHost {
    /**
     * The backend closed a turn this host has not ended (Stop, the reaper, a revoke), so the agent may still be
     * running it. A cancel that never arrived (the page was throttled or closed, the call expired) is made good here. `isStop`: a Stop, as
     * the backend says it.
     */
    readonly endedByBackend: (channel: TurnChannel, isStop: boolean) => void;
    readonly finished: (channel: TurnChannel) => void;
    readonly log: (message: string) => void;
    readonly now: () => number;
    readonly random: () => number;
    readonly send: (channel: TurnChannel, firstSeq: number, events: HostEvent[]) => Promise<PostResult>;
    /** `null`: the session is not posted. `undefined`: its thread is not known yet. */
    readonly threadOf: (sessionId: string) => string | null | undefined;
}

/** One turn's output on its way to the backend. */
export class TurnChannel {
    public threadId: string | undefined;

    private attempts = 0;

    private dropped = 0;

    /** Whether any of the dropped output was the agent's answer. */
    private droppedText = false;

    /** Whether any of it came from the agent's own children. */
    private droppedHelperEvent = false;

    private helperEvents: TurnEndEvent["helperEvents"];

    /** The batch being sent, or waiting for its retry. It is never changed or merged into. */
    private inflight: Inflight | undefined;

    private keepalive: ReturnType<typeof setTimeout> | undefined;

    private lastPostAt = 0;

    private nextSeq = 0;

    private pending: HostEvent[] = [];

    private pendingJson = 0;

    /** Resuming a turn from a previous run: the first post only finds out where the backend is. */
    private probe: boolean;

    /** Set once `turn_end` is queued; nothing is accepted after it. */
    private sealed = false;

    /** The kinds of event the backend refused alone in a post (a receiver that predates them): no more are queued, and the turn's output goes on. */
    private readonly refusedKinds = new Set<ApartKind>();

    private sending = false;

    /** Set once the backend acknowledged the post that carried `turn_start`, or the channel ended without one: {@link whenStartPosted} resolves. */
    private startSettled = false;

    private readonly startWaiters: (() => void)[] = [];

    private stopped = false;

    private timer: ReturnType<typeof setTimeout> | undefined;

    public constructor(
        private readonly host: ChannelHost,
        public readonly sessionId: string,
        public readonly turnId: string,
        threadId: string | undefined,
        probe: boolean,
    ) {
        this.threadId = threadId;
        this.probe = probe;
    }

    /** Whether output is still waiting to be delivered. */
    public get busy(): boolean {
        return this.inflight !== undefined || this.pending.length > 0;
    }

    /**
     * Resolves once the backend has acknowledged the post that carries this turn's `turn_start`, or when the channel ends without that (a
     * refused post, a finished or stopped turn): the turn start will not arrive later. A backend that stays out of reach keeps it pending, as
     * the retry goes on; the caller bounds the wait.
     */
    public async whenStartPosted(): Promise<void> {
        if (this.startSettled) {
            return;
        }

        await new Promise<void>((resolve) => {
            this.startWaiters.push(resolve);
        });
    }

    /** Whether the event was taken: a sealed or stopped channel, or one over its cap, takes nothing. */
    public enqueue(event: HostEvent): boolean {
        const apart = apartOf(event);

        if (this.sealed || this.stopped || (apart !== undefined && this.refusedKinds.has(apart))) {
            return false;
        }

        // Over the cap while the backend is out of reach: output is dropped, but the turn's own start and end are kept.
        if (event.kind !== "turn_start" && event.kind !== "turn_end" && this.pendingJson > MAX_PENDING_JSON) {
            this.dropped += 1;
            this.droppedText ||= event.kind === "text";
            this.droppedHelperEvent ||= event.kind.startsWith("child_");

            return false;
        }

        const isText = event.kind === "text" || event.kind === "reasoning";

        const last = this.pending.at(-1);

        // Adjacent deltas of one kind merge into one event, up to the event cap.
        if (isText && last?.kind === event.kind && last.text.length + event.text.length <= MAX_EVENT_TEXT) {
            last.text += event.text;
            this.pendingJson += event.text.length;
        } else if (event.kind === "plan" && this.replacePendingPlan(event)) {
            // A plan is the whole list each time: the one still waiting is replaced, so a burst of updates costs one slot.
        } else if (event.kind === "tool_output" && this.replacePendingOutput(event)) {
            // Only the latest output of a call is shown: one still waiting is replaced in place.
        } else {
            this.pending.push(event);
            this.pendingJson += jsonLength(event);
        }

        this.schedule(Math.max(0, POST_INTERVAL_MS - (this.host.now() - this.lastPostAt)));

        return true;
    }

    public append(kind: "reasoning" | "text", delta: string): void {
        for (let start = 0; start < delta.length; start += MAX_EVENT_TEXT) {
            this.enqueue({ kind, text: delta.slice(start, start + MAX_EVENT_TEXT) });
        }
    }

    /** Whether all the agent's own children sent reached this channel, for the turn's end to say. */
    public noteHelperEvents(isWhole: boolean): void {
        this.helperEvents = isWhole ? "whole" : "lost";
    }

    /** Queues the end of the turn. The channel takes nothing after it. */
    public end(reason: TurnEndEvent["reason"], error?: string, details?: Pick<TurnEndEvent, "askingMode" | "durationMs" | "run" | "stop" | "summary" | "usageLimit">): void {
        if (this.sealed) {
            return;
        }

        const lost = reason === "finished" && this.droppedText ? LOST_TEXT : undefined;

        this.enqueue(turnEndEvent(reason, error ?? lost, { ...details, dropped: this.dropped > 0, helperEvents: this.droppedHelperEvent ? "lost" : this.helperEvents }));
        this.sealed = true;
    }

    /** The session's thread is known: posting can start. */
    public bindThread(threadId: string): void {
        this.threadId = threadId;
        this.schedule(0);
    }

    /** The session will not be posted: a flush now finds that and ends the channel. */
    public release(): void {
        this.schedule(0);
    }

    public stop(): void {
        this.stopped = true;
        clearTimeout(this.timer);
        clearTimeout(this.keepalive);
        this.settleStart();
    }

    /**
     * The computer woke from sleep. The timers did not run meanwhile and the backend may have timed the turn out (`acp/lib/revive.ts` takes it up
     * again from the next post), so the next post goes now, a keepalive when nothing waits, and not after what is left of a backoff or a 30 s pause.
     */
    public wake(): void {
        if (this.stopped || this.sending) {
            return;
        }

        clearTimeout(this.timer);
        this.timer = undefined;
        clearTimeout(this.keepalive);
        this.keepalive = undefined;
        void this.flush();
    }

    /**
     * Replaces the plan still waiting, wherever it sits in the queue. The latest plan goes to the end, where it was last sent: a plan
     * with reply text sent after it keeps that order, and a burst of updates between two texts still costs one slot.
     */
    private replacePendingPlan(event: HostEvent & { kind: "plan" }): boolean {
        const index = this.pending.findIndex((queued) => queued.kind === "plan");
        const queued = this.pending[index];

        if (queued === undefined) {
            return false;
        }

        this.pendingJson -= jsonLength(queued);
        this.pending.splice(index, 1);
        this.pending.push(event);
        this.pendingJson += jsonLength(event);

        return true;
    }

    /**
     * Replaces the output of a call still waiting, so only its latest output is posted. A status change for the call queued after that
     * output keeps the order the agent sent: the newer output then goes after the status, never ahead of it, so the backend does not
     * show a final output next to the status before it.
     */
    private replacePendingOutput(event: HostEvent & { kind: "tool_output" }): boolean {
        const index = this.pending.findIndex((queued) => queued.kind === "tool_output" && queued.id === event.id);
        const queued = this.pending[index];

        if (queued === undefined) {
            return false;
        }

        const statusAfter = this.pending.slice(index + 1).some((later) => later.kind === "tool" && later.id === event.id);

        if (statusAfter) {
            this.pending.splice(index, 1);
            this.pendingJson -= jsonLength(queued);
            this.pending.push(event);
            this.pendingJson += jsonLength(event);

            return true;
        }

        this.pendingJson += jsonLength(event) - jsonLength(queued);
        this.pending[index] = event;

        return true;
    }

    private schedule(delayMs: number): void {
        if (this.timer !== undefined || this.stopped) {
            return;
        }

        this.timer = setTimeout(() => {
            this.timer = undefined;
            void this.flush();
        }, delayMs);
    }

    private async flush(): Promise<void> {
        if (this.sending || this.stopped) {
            return;
        }

        if (this.threadId === undefined) {
            const known = this.host.threadOf(this.sessionId);

            // A refused session is not posted at all: ending here frees the channel instead of letting events pile up behind it.
            if (known === null) {
                this.finish();

                return;
            }

            this.threadId = known;
        }

        if (this.threadId === undefined) {
            // The session is still being opened; its open binds the thread and schedules this.
            return;
        }

        // A batch waiting for its retry goes again as it was. Otherwise the next one is taken, or, with nothing
        // queued, an empty keepalive.
        if (this.inflight === undefined) {
            const events = this.probe ? this.takeAll() : this.takeBatch();

            this.inflight = { events, firstSeq: this.probe ? PROBE_SEQ : this.nextSeq };
            this.pendingJson = this.pending.reduce((sum, event) => sum + jsonLength(event), 0);
        }

        await this.transmit(this.inflight);
    }

    private takeAll(): HostEvent[] {
        const all = [...this.pending];

        this.pending.length = 0;

        return all;
    }

    private takeBatch(): HostEvent[] {
        const batch: HostEvent[] = [];
        let size = 0;

        while (this.pending.length > 0 && batch.length < MAX_BATCH_EVENTS) {
            const [next] = this.pending;
            const length = next === undefined ? 0 : wireBytes(next);

            // A checkpoint or a question's event is posted apart from the turn's output: a receiver that predates it refuses a whole post that carries one.
            if (next !== undefined && apartOf(next) !== undefined) {
                if (batch.length === 0) {
                    batch.push(next);
                    this.pending.shift();
                }

                break;
            }

            if (next === undefined || (batch.length > 0 && size + length > MAX_BATCH_BYTES)) {
                break;
            }

            size += length;
            batch.push(next);
            this.pending.shift();

            // A post with a file in it ends there: the backend stores one file per request (hashing and copying a file is a heavy request).
            if (next.kind === "media") {
                break;
            }
        }

        return batch;
    }

    private async transmit(inflight: Inflight): Promise<void> {
        this.lastPostAt = this.host.now();
        this.sending = true;
        clearTimeout(this.keepalive);
        this.keepalive = undefined;

        let result: PostResult;

        try {
            result = await this.host.send(this, inflight.firstSeq, inflight.events);
        } catch {
            result = { kind: "retry" };
        } finally {
            this.sending = false;
        }

        if (this.stopped) {
            return;
        }

        switch (result.kind) {
            case "gap": {
                await this.resend(inflight, result.next);
                break;
            }
            case "ok": {
                this.attempts = 0;
                this.probe = false;
                this.inflight = undefined;
                this.nextSeq = result.next;

                if (inflight.events.some((event) => event.kind === "turn_start")) {
                    this.settleStart();
                }

                if (result.ended && !this.sealed) {
                    this.host.endedByBackend(this, result.stopped === true);
                }

                if (result.ended || inflight.events.some((event) => event.kind === "turn_end")) {
                    this.finish();
                } else {
                    this.afterAck();
                }

                break;
            }
            case "refused": {
                if (this.dropRefusedApart(inflight)) {
                    break;
                }

                const plain = withoutSummary(inflight.events);

                // The summary is a courtesy and the end of the turn is not: one the backend will not take is sent
                // again without it, once, so the reply is still saved.
                if (plain !== undefined) {
                    this.host.log("[acp-host] the backend refused this turn's summary of changed files; the turn ends without it");
                    this.inflight = { events: plain, firstSeq: inflight.firstSeq };
                    this.schedule(Math.max(0, POST_INTERVAL_MS - (this.host.now() - this.lastPostAt)));
                    break;
                }

                this.host.log("[acp-host] the backend refused this turn's output; it is no longer posted");
                this.finish();
                break;
            }
            default: {
                this.attempts += 1;
                // `inflight` stays as it is; what is queued meanwhile waits behind it. Output that arrived during the
                // post left a 250 ms timer: the backoff replaces it, or the outage is retried at the normal cadence.
                clearTimeout(this.timer);
                this.timer = undefined;
                this.schedule(jitteredBackoff(this.attempts, this.host.random));
            }
        }
    }

    /**
     * A post that held only checkpoints, or only a question's events, was refused (a receiver that predates them, or one that will not take this
     * one): it is dropped, never the turn, and no more of that kind are queued. False for anything else, including a keepalive with nothing in it,
     * which is the channel's own to give up on.
     */
    private dropRefusedApart(inflight: Inflight): boolean {
        const [first] = inflight.events;
        const kind = first === undefined ? undefined : apartOf(first);

        if (kind === undefined || inflight.events.some((event) => apartOf(event) !== kind)) {
            return false;
        }

        this.host.log(`[acp-host] the backend refused ${APART_NAMES[kind]}; no more are posted for this turn`);
        this.refusedKinds.add(kind);
        this.inflight = undefined;
        this.attempts = 0;
        this.pending = this.pending.filter((event) => apartOf(event) !== kind);
        this.pendingJson = this.pending.reduce((sum, event) => sum + jsonLength(event), 0);
        this.afterAck();

        return true;
    }

    /** The backend said where it is. A probe learns its position this way; anything else resends from there. */
    private async resend(inflight: Inflight, next: number): Promise<void> {
        if (!this.probe && next < inflight.firstSeq) {
            this.host.log("[acp-host] the backend lost output this host had already sent; the turn is no longer posted");
            this.finish();

            return;
        }

        // The backend already has the events before `next`: a turn start among them is recorded, though no later post carries it.
        if (inflight.events.slice(0, Math.max(0, next - inflight.firstSeq)).some((event) => event.kind === "turn_start")) {
            this.settleStart();
        }

        this.probe = false;
        this.nextSeq = next;
        this.inflight = { events: inflight.events.slice(Math.max(0, next - inflight.firstSeq)), firstSeq: next };
        // The resend is a post like any other: it waits out the interval.
        this.schedule(Math.max(0, POST_INTERVAL_MS - (this.host.now() - this.lastPostAt)));
    }

    private settleStart(): void {
        this.startSettled = true;

        for (const resolve of this.startWaiters) {
            resolve();
        }

        this.startWaiters.length = 0;
    }

    /** After an acknowledged batch: more output waits, or the turn idles under a keepalive. */
    private afterAck(): void {
        if (this.pending.length > 0) {
            this.schedule(Math.max(0, POST_INTERVAL_MS - (this.host.now() - this.lastPostAt)));

            return;
        }

        this.keepalive = setTimeout(() => {
            this.keepalive = undefined;
            void this.flush();
        }, KEEPALIVE_MS);
    }

    private finish(): void {
        if (this.dropped > 0) {
            this.host.log(`[acp-host] ${String(this.dropped)} pieces of output were dropped while the backend was out of reach`);
        }

        this.stop();
        this.pending.length = 0;
        this.inflight = undefined;
        this.host.finished(this);
    }
}
