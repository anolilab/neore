/**
 * Posts a coding agent's turn output to the backend (acp-agent-host.md §4.2–4.5), straight from the main
 * process. The page is not in this path.
 *
 * - **One batch at a time per turn, at most one post per 250 ms** (`turn-channel.ts`). Deltas queued in between
 * are merged. A batch that is out is never changed: a retry carries exactly the events the first try did, since
 * the backend claims each by `(turnId, seq)` and drops one it already has.
 * - **Signed in Rust.** `sign` is `DeviceCore.signTurn`; the device secret never leaves it.
 * - **A 409 answers `{ next }` when a post starts past the backend's next free `seq`.** Only a restart's probe
 * (which starts far past on purpose) expects it: it learns where the backend is and sends from there, after the
 * same 250 ms. On an ordinary batch it means the backend lost output the host had already had acknowledged, and
 * the turn is no longer posted.
 * - **A post the backend will never take** (403 not ours, 400 a field past its limits, 413 a body past its cap) ends
 * the turn's posting. The host cuts every field to the backend's limits and every batch to its byte cap first,
 * so these mean version skew, not a long prompt.
 * - **Backoff, jittered and capped**, for anything that is not an answer: a network error, a 5xx, a 429, a 409 that
 * names no `next` (the session's previous turn is still ending), a redirect (never followed: the signed body is
 * not sent to wherever it points). The batch is kept; the queue behind it is bounded.
 * - **A 401 is retried for a while, then it ends the posting.** The backend answers 401 alike for a skewed clock
 * and for a device that was removed, so one blip must not drop a turn; but a streak of them that has lasted a
 * minute is a revoked computer, and posting for ever would only keep its turns in memory and in the running-turns
 * file. The streak ends with any other answer, and with a gap of a minute between two 401s.
 * - **A keepalive** (a post with no events) while a turn runs, so a long tool call is not mistaken for a dead host.
 * - **A turn cut off by a restart** is recorded on disk while it runs. On the next start each such turn is ended
 * with the reason `interrupted`, at the `seq` the backend says is next.
 * - **A session's end** is owed to the backend until it answered, over a restart too (`owed-sessions.ts`, in the same file).
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";

import { writeFileAtomic } from "../atomic-file";
import { guarded } from "../guarded";
import { readState as readStateText } from "../state-file";
import type { CheckpointEvent } from "./checkpoints/types";
import type { ChildEvent } from "./children";
import type { AgentUsage, ForkHold, ForkHoldReserved, ForkRenewal, HostEvent, HostSessionInfo, PermissionOutcomeKind, PermissionRequestEvent, PostResult, QuestionRefusedEvent, QuestionRequestEvent, QuestionResolvedEvent, SessionEnd, SessionObserver, SessionStatePatch, SteerOutcomeEvent, ToolReport, TurnEndDetails, TurnEndEvent, TurnMarks } from "./host-events";
import { capExit, capPermissionRequest, capPrompt, capQuestionRefused, capQuestionResolved, capRequestId, CHECKPOINT_POSTING, childHostEvents, endReasonOf, jitteredBackoff, NOT_SENT, reportedStopOf, sessionOpenInfo, wirePost } from "./host-events";
import type { ImportIo } from "./import-post";
import type { MediaOptions } from "./media";
import { collectMedia, imageReferences } from "./media";
import type { OwedSession } from "./owed-sessions";
import { OwedSessions, owedSessionsOf } from "./owed-sessions";
import type { PlanEntry } from "./plan";
import type { RemovedDevices } from "./removed-devices";
import { SessionLink } from "./session-link";
import { answerFields, isRecord, postSigned, provesRemoval } from "./signed-post";
import type { StartModelError } from "./start-model";
import { MAX_TOOL_OUTPUT_CHARS } from "./tool-output";
import type { ChannelHost } from "./turn-channel";
import { TurnChannel } from "./turn-channel";
import type { StopReason } from "./types";

export type { HostEvent, HostSessionInfo, PermissionOutcomeKind, PermissionRequestEvent, SessionObserver } from "./host-events";
export { KEEPALIVE_MS, POST_INTERVAL_MS } from "./turn-channel";

const REQUEST_TIMEOUT_MS = 20_000;
/** The fork-hold question has a person waiting on it: shorter than a post, which has the whole backoff to fall back on. */
const FORK_HOLD_TIMEOUT_MS = 5000;
/** The most of a turn's text kept for its references; a reply is capped at the same length on the backend. */
const MAX_TURN_TEXT_CHARS = 256_000;
const REFUSED_STATUSES = new Set([400, 403, 413]);

/** How often the backend is asked whether the chats of idle sessions are gone, and how long an answer may take: a start can wait on it. */
export const SESSION_CHECK_MS = 60_000;
const SESSION_CHECK_TIMEOUT_MS = 5000;

/** How many times a start report (a worktree that could not be made, an agent that is signed out) is posted before it is given up on (the backend then ends the session without it). */
const START_REPORT_ATTEMPTS = 3;

/** Agent state is coalesced to one post per session per this many ms; a failed post waits this long before its retry. */
const STATE_DEBOUNCE_MS = 2000;
const STATE_RETRY_MS = 30_000;

/** A report is posted this many times at most while nothing newer replaces it; then it is dropped (the agent's next report carries the value again). */
export const MAX_STATE_ATTEMPTS = 10;

/**
 * A report waiting to be posted. `at` is when the agent's value was observed, not when it is sent: a value sent again
 * after a newer one was posted carries its old `at`, and the backend drops it.
 */
interface PendingState extends SessionStatePatch {
    at: number;
    /** The report's place in this session's observation order (`stateSeq`): the backend keeps the newest one, whatever the clocks say. */
    seq: number;
}

/**
 * The report to keep after a send failed: a field observed later wins, whichever send it went out with. Two sends can be in
 * flight at once, so the one that failed may be the older value; it must not replace the newer one. "Later" is the
 * sequence number, not the clock: the clock can move back, and a report observed later can carry an earlier time.
 */
export const newerPending = (failed: PendingState, waiting: PendingState | undefined): PendingState => {
    if (waiting === undefined) {
        return failed;
    }

    const [older, newer] = waiting.seq < failed.seq ? [waiting, failed] : [failed, waiting];
    const usage = mergeUsage(older.usage, newer.usage);

    return { ...older, ...newer, ...usage !== undefined && { usage }, at: newer.at, seq: Math.max(older.seq, newer.seq) };
};

/**
 * A usage report's counts are the newer ones; the cost is the newer one when it has one, otherwise the older one (a running total), but for an
 * estimate the newer one takes back.
 */
const mergeUsage = (older: AgentUsage | undefined, newer: AgentUsage | undefined): AgentUsage | undefined => {
    if (newer === undefined) {
        return older;
    }

    const isTakenBack = newer.noEstimate === true && older?.cost?.estimated === true;
    const cost = newer.cost ?? (isTakenBack ? undefined : older?.cost);
    const noEstimate = cost === undefined ? newer.noEstimate ?? older?.noEstimate : undefined;

    return { size: newer.size, used: newer.used, ...cost !== undefined && { cost }, ...noEstimate && { noEstimate } };
};

/**
 * The fields a report sends only on change: the agent's options, its legacy states and its command list. A dropped report hands these
 * on to the session's next report, so the agent's one-time list is not lost with the usage.
 */
const changeOnlyFieldsOf = (state: SessionStatePatch): SessionStatePatch => {
    return {
        ...state.availableCommands !== undefined && { availableCommands: state.availableCommands },
        ...state.configOptions !== undefined && { configOptions: state.configOptions },
        ...state.models !== undefined && { models: state.models },
        ...state.modes !== undefined && { modes: state.modes },
    };
};

/** A run of 401s this long and this many is a device the backend no longer knows, not a clock blip. */
const REVOKED_AFTER_MS = 60_000;
const REVOKED_AFTER_ATTEMPTS = 5;

type StartReport = SteerOutcomeEvent | { code: `model_${StartModelError["problem"]}` | "agent_signed_out" | "project_untrusted"; kind: "start_failed" } | { kind: "worktree_failed"; reason: string };

export interface PosterOptions {
    /**
     * Stops a turn the backend ended while this computer's agent was still on it (`AcpManager.cancelTurn`). `isStop`: a Stop ended it, rather
     * than the reaper, which also ends what runs beside the turn.
     */
    cancelTurn?: (sessionId: string, turnId: string, isStop: boolean) => void;
    /** This computer's paired device id; undefined while it is not paired. */
    deviceId: () => string | undefined;
    /** `&lt;backend origin>/hosts/ingest`. */
    endpoint: URL;
    fetch?: typeof fetch;
    log?: (message: string) => void;
    /** The files a turn's reply refers to (`media.ts`). Without it, a reply's images are text. */
    media?: Omit<MediaOptions, "deviceId" | "fetch" | "log" | "now">;
    now?: () => number;
    random?: () => number;

    /**
     * What a removal of this computer from the account does. `holds` checks the backend's signed notice (`DeviceCore.removalNoticeHolds`); only one that holds
     * calls `onRemoved`, once for a pairing, which puts the device among the `removed` ones, for which nothing is posted. No other answer does: not a bare
     * 401, an error, a timeout or a body that says so without the signature.
     */
    removal?: {
        holds: (deviceId: string, payload: string, signature: string) => boolean;
        onRemoved: (deviceId: string) => void;
        removed: Pick<RemovedDevices, "has">;
    };
    /** Ends the agent of a session whose chat is gone (`AcpManager.closeIdle`). Without it, nothing is asked. */
    sessionOver?: (sessionId: string) => Promise<void>;
    /** `DeviceCore.signTurn`. */
    sign: (payload: string) => string;
    /** A file under the app's data folder, holding the turns that are running. */
    stateFile: string;
}

const settledAfter = async (previous: Promise<void>, read: Promise<unknown>): Promise<void> => {
    await previous;
    await read;
};

/** A turn recorded on disk while it runs. */
export interface RunningTurn {
    sessionId: string;
    threadId: string;
    turnId: string;
}

/** The most characters of a pending handoff taken from the backend's answer: the same bound as a prompt, which it is put in front of. */
const MAX_HANDOFF_CHARS = 100_000;

/** The answer's `pendingHandoff` as it is taken, or `undefined` when it has no `text` of 1 to {@link MAX_HANDOFF_CHARS} characters. */
const handoffOf = (value: unknown): ForkHoldReserved["pendingHandoff"] =>
    isRecord(value) && typeof value.text === "string" && value.text !== "" && value.text.length <= MAX_HANDOFF_CHARS
        ? { text: value.text, ...(value.keyWords === true && { keyWords: true }) }
        : undefined;

/** The field texts of a report, for the fields it carries: a report whose texts a session already has is not posted again. */
const valuesOf = (report: PendingState): Map<string, string> => {
    const values = new Map<string, string>();

    for (const key of ["availableCommands", "configOptions", "models", "modes", "usage"] as const) {
        if (report[key] !== undefined) {
            values.set(key, JSON.stringify(report[key]));
        }
    }

    return values;
};

/**
 * A call id the backend accepts (at most 128 bytes). A longer id is cut and followed by a hash of the whole, so two ids that share a
 * prefix stay two calls. The cut is at 24 characters, so the result stays under the byte limit for any characters.
 */
const boundedCallId = (id: string): string => {
    if (Buffer.byteLength(id) <= 128) {
        return id;
    }

    return `${id.slice(0, 24)}#${createHash("sha256").update(id).digest("hex").slice(0, 32)}`;
};

export class HostPoster implements SessionObserver {
    private readonly channelHost: ChannelHost;

    private readonly channels = new Map<string, TurnChannel>();

    /** Sessions that ended locally and wait for their turns to drain before the backend is told. */
    private readonly closing = new Set<string>();

    /** What each session shows the backend, to name its agent and folder when a reply's files are read. */
    private readonly infos = new Map<string, HostSessionInfo>();

    private readonly sessions = new Map<string, SessionLink>();

    /** The agent's own reports not yet posted, by session: the newest value of each field (`sessionState`). */
    private readonly pendingState = new Map<string, PendingState>();

    private stateTimer: ReturnType<typeof setTimeout> | undefined;

    /** Runs from the first session on; with none idle it asks nothing ({@link checkSessions}). */
    private checkTimer: ReturnType<typeof setInterval> | undefined;

    /** Sessions the desktop has ended: a report still waiting for a thread that will never come is dropped. */
    private readonly endedSessions = new Set<string>();

    /** When the pending timer fires: a sooner report moves it earlier, a later one leaves it. */
    private stateDueAt: number | undefined;

    /** The state post on its way, per session: at most one per session, so a session's reports stay in order. */
    private readonly stateInFlight = new Map<string, Promise<void>>();

    /** When a session's failed report may be retried: its own backoff, unaffected by other sessions' reports. */
    private readonly stateRetryAt = new Map<string, number>();

    /** Failed posts of a session's current report, reset by a fresh report or a success (`MAX_STATE_ATTEMPTS`). */
    private readonly stateAttempts = new Map<string, number>();

    /**
     * The newest sequence number handed out per session. Kept for the life of the process, not forgotten with the post bookkeeping:
     * a report after the session ended must still count above the ones before it, or the backend would drop it as older.
     */
    private readonly stateSeq = new Map<string, number>();

    /** Where this process's sequence numbers start: the clock when it first numbers a report (`nextStateSeq`). */
    private stateSeqBase: number | undefined;

    /** When a session last posted its report: its next one waits out `STATE_DEBOUNCE_MS` from it, whichever pass runs. */
    private readonly stateSentAt = new Map<string, number>();

    /** The values last posted for a session, one JSON text per field: a report whose values are these again is not posted. */
    private readonly sentValues = new Map<string, Map<string, string>>();

    /** What each running turn's calls last posted as their output (`tool_output`), by turn and call id. */
    private readonly postedOutput = new Map<string, string>();

    /** The state of each call (`<turn>\0<call id>`) as last queued, so a report that changes nothing is not posted. */
    private readonly postedTool = new Map<string, string>();

    /** The change-only fields (options, legacy states, command list) of a report that was dropped: the next report carries them. */
    private readonly heldOptions = new Map<string, SessionStatePatch>();

    /** Sessions whose option fields the backend refused once and that are waiting on the next report: a second refusal is not held again. */
    private readonly optionsRefused = new Set<string>();

    /** The text of each running turn, kept for the references its reply makes (capped). */
    private readonly texts = new Map<string, string>();

    private stopped = false;

    /** The run of consecutive 401s, if any: its length, when it began and when the latest came. */
    private unauthorized: { count: number; last: number; reported: boolean; since: number } | undefined;

    /** What the last run left running, until `recover` has ended it. */
    private unrecovered: RunningTurn[] = [];

    /** The state file is there and could not be read: what it holds is not known, so nothing is written over it until a read works. */
    private stateUnreadable = false;

    /** Serialises writes of the state file; a write never overtakes the one before it. */
    private writing: Promise<void> = Promise.resolve();

    /** The report of a start that failed, on its way: the session's close waits for it. */
    private readonly startReports = new Map<string, Promise<void>>();

    private readonly owed = new OwedSessions({
        changed: () => this.persist(),
        deviceId: () => this.options.deviceId(),
        now: () => this.now(),
        random: () => this.random(),
        ready: async (sessionId) => {
            await this.startReports.get(sessionId);
            await this.sessions.get(sessionId)?.answered();
            await this.flushReport(sessionId);
        },
        request: async (payload) => await this.request(payload),
    });

    public constructor(private readonly options: PosterOptions) {
        this.channelHost = {
            endedByBackend: (channel, isStop) => this.options.cancelTurn?.(channel.sessionId, channel.turnId, isStop),
            finished: (channel) => {
                this.channels.delete(channel.turnId);
                this.texts.delete(channel.turnId);

                for (const posted of [this.postedOutput, this.postedTool]) {
                    for (const key of posted.keys()) {
                        if (key.startsWith(`${channel.turnId}\u{0}`)) {
                            posted.delete(key);
                        }
                    }
                }

                this.persist();
                this.closeWhenDrained(channel.sessionId);
            },
            log: (message) => this.options.log?.(message),
            now: () => this.now(),
            random: () => this.random(),
            send: async (channel, firstSeq, events) => await this.sendTurn(channel, firstSeq, events),
            threadOf: (sessionId) => this.sessions.get(sessionId)?.threadId,
        };
    }

    /**
     * Asks the backend about each session that is idle here whether its chat still needs it, and ends the agent of one whose chat was deleted or
     * taken over elsewhere. An idle session posts nothing, so its agent would otherwise run on for as long as the app does. Only a clear yes ends
     * one: no answer (offline, asleep, a backend that does not know the question) leaves it for the next time. Never throws.
     *
     * The question is also how a computer without a running turn learns that it was removed (`isOver`). A session whose open was refused stays local and has no
     * chat to ask about, so when there is no other, one of those asks: for the notice alone, whatever else the answer says.
     */
    public async checkSessions(): Promise<void> {
        const { sessionOver } = this.options;
        const deviceId = this.options.deviceId();

        if (deviceId === undefined || sessionOver === undefined || this.stopped || this.isRemoved()) {
            return;
        }

        const idle = new Set<string>();
        let local: string | undefined;

        for (const [sessionId, link] of this.sessions) {
            if (link.isClosed) {
                continue;
            }

            if (typeof link.threadId === "string") {
                idle.add(sessionId);
            } else if (link.threadId === null) {
                local = sessionId;
            }
        }

        for (const channel of this.channels.values()) {
            idle.delete(channel.sessionId);
        }

        const asking = local !== undefined && idle.size === 0 ? [local] : [...idle];

        await Promise.all(
            asking.map(async (sessionId) => {
                await this.endIfOver(sessionId, deviceId, idle.has(sessionId));
            }),
        );
    }

    // ─── From the sessions ──────────────────────────────────────────────────

    /**
     * Asks the backend whether a fork of this session's chat is still being copied (`POST /hosts/fork-hold`), before a prompt typed on this
     * computer reaches the agent: a turn taken now would be in the source's agent session before the fork is decided, and the fork would miss
     * it. Signed like a turn post and answered with one boolean. A session that is not on this computer, or stays local (not paired), has
     * nothing to fork, so it is `clear`; a session whose open is not answered yet is asked about too. Anything but a 200 that says `pending: false` (a refusal, a timeout, a redirect, a body that is
     * not the answer) is not an answer, and the prompt is held back. Its own request, not {@link request}: a 401 here must not count towards
     * the revoked-device streak, and a person is waiting, so the deadline is short.
     */
    public async forkHold(sessionId: string): Promise<ForkHold | ForkHoldReserved> {
        const deviceId = this.options.deviceId();
        const link = this.sessions.get(sessionId);

        // The question names the session, not a thread: the backend resolves the chat from the device and session, and answers "not pending" for a
        // session it does not know. A session whose open has not been answered here may still have a chat there (the answer can be lost after the
        // backend committed it), so only a session that is not on this computer, or stays local, is clear without asking.
        if (deviceId === undefined || link === undefined || link.threadId === null) {
            return "clear";
        }

        try {
            const payload = JSON.stringify({ check: "fork_hold", deviceId, issuedAt: this.now(), kind: "turn", sessionId, v: 1 });
            const response = await postSigned(this.options, new URL("fork-hold", this.options.endpoint), payload, FORK_HOLD_TIMEOUT_MS);
            let body: unknown = null;

            if (response.status === 200) {
                body = await response.json();
            } else {
                // Not an answer, and its body is not read: a body left alone keeps its connection until it is collected.
                await response.body?.cancel();
            }

            if (isRecord(body) && typeof body.pending === "boolean") {
                if (body.pending) {
                    return "held";
                }

                // A clear answer is a snapshot: the backend also holds the chat against a fork until the prompt is handed over and released.
                const { pendingHandoff, reservationId } = body;
                const handoff = handoffOf(pendingHandoff);

                // A handoff that is present but not text, or that comes with no reservation, is not an answer to act on: the prompt would reach the agent without it.
                if (pendingHandoff !== undefined && (handoff === undefined || typeof reservationId !== "string" || reservationId === "")) {
                    return "unreachable";
                }

                return typeof reservationId === "string" && reservationId !== ""
                    ? {
                          hold: "clear",
                          ...(handoff !== undefined && { pendingHandoff: handoff }),
                          release: async () => await this.forkRelease(sessionId, deviceId, reservationId),
                          renew: async () => await this.forkRenew(sessionId, deviceId, reservationId),
                      }
                    : "clear";
            }
        } catch {
            // Not reachable, not signed, not JSON: not an answer.
        }

        return "unreachable";
    }

    /**
     * Tells the backend that the worktree a start asked for could not be made, so no agent was started: its session ends now with `reason`, one of
     * the fixed phrases (`WORKTREE_PHRASES`, the core's own), never a path or a line of git's output. A turn-less post of its own, signed like any
     * other. Tried a few times and then left: the backend ends a start that never opens by itself, only without the phrase. Never throws.
     */
    public async worktreeFailed(sessionId: string, reason: string): Promise<void> {
        await this.reportStart(sessionId, { kind: "worktree_failed", reason: reason.slice(0, 200) });
    }

    /**
     * Tells the backend the agent could not start because it is signed out on this computer, so the chat says that instead of "this session has ended".
     * Only the fixed code leaves: never the agent's own words. A turn-less post like {@link worktreeFailed}, tried again after a failed post and then left (a backend
     * that does not know the event refuses it whole, and the start already ends there by itself). Never throws.
     */
    public async agentSignedOut(sessionId: string): Promise<void> {
        await this.reportStart(sessionId, { code: "agent_signed_out", kind: "start_failed" });
    }

    /** Tells the backend the agent did not take the model the chat was started for, so nothing was sent to it. Posted like {@link agentSignedOut}. Never throws. */
    public async modelNotTaken(sessionId: string, problem: StartModelError["problem"]): Promise<void> {
        await this.reportStart(sessionId, { code: `model_${problem}`, kind: "start_failed" });
    }

    /**
     * Tells the backend the agent was not started because the project's own agent settings are not trusted on this computer, so the chat says that and
     * where to trust it. Only the fixed code leaves: never a file's name. Posted like {@link agentSignedOut}. Never throws.
     */
    public async projectUntrusted(sessionId: string): Promise<void> {
        await this.reportStart(sessionId, { code: "project_untrusted", kind: "start_failed" });
    }

    /**
     * Asks about a session whose agent loads its saved one, as {@link checkSessions} does about an idle one: the question keeps it from being ended as one
     * that never opened, and a clear yes means that the person stopped it or that its chat is gone, so its agent is ended here.
     */
    public sessionLoading(sessionId: string): void {
        const deviceId = this.options.deviceId();

        if (deviceId !== undefined && !this.stopped && !this.isRemoved()) {
            void this.endIfOver(sessionId, deviceId);
        }
    }

    public sessionOpened(sessionId: string, info: HostSessionInfo, threadId?: string): void {
        this.infos.set(sessionId, info);
        this.owed.opened(sessionId);
        // One of the same id ended in its start, and a second start opened it: what waits for that end must not close this one (`requested-start.ts`).
        this.closing.delete(sessionId);
        this.endedSessions.delete(sessionId);

        const link = new SessionLink(sessionId, sessionOpenInfo(info), {
            bound: (id, thread) => this.bindThread(id, thread),
            deviceId: () => this.options.deviceId(),
            forgotten: (id) => this.owed.forget(id),
            known: (id, deviceId) => this.owed.known(id, deviceId),
            now: () => this.now(),
            random: () => this.random(),
            released: (id) => this.releaseSession(id),
            request: async (payload) => await this.request(payload),
        });

        this.sessions.set(sessionId, link);
        this.startChecking();

        if (this.pendingState.has(sessionId)) {
            this.scheduleState(STATE_DEBOUNCE_MS);
        }

        if (this.options.deviceId() === undefined) {
            // Not paired: the session stays on this computer.
            link.threadId = null;

            return;
        }

        // A session the backend started already has its thread; the open still goes out, to turn it from starting to idle.
        link.threadId = threadId;
        void link.open();
    }

    /**
     * What the agent reported about itself. The newest value of each field is kept until the next post, so a burst of
     * usage updates (one per model step) costs one post, not one each.
     */
    public sessionState(sessionId: string, patch: SessionStatePatch): void {
        const pending = this.pendingState.get(sessionId);
        // A usage report inside the same window that leaves the cost out keeps the cost before it: the agent's cost is cumulative.
        const usage = mergeUsage(pending?.usage, patch.usage);
        // Options held by a dropped report go out with this one; a newer options report in the patch replaces them.
        const held = this.heldOptions.get(sessionId);

        this.heldOptions.delete(sessionId);
        this.pendingState.set(sessionId, { ...held, ...pending, ...patch, ...usage !== undefined && { usage }, at: this.now(), seq: this.nextStateSeq(sessionId) });
        // A fresh report is the newest value, so it does not wait out its own session's backoff: the next flush sends it.
        this.stateRetryAt.delete(sessionId);
        this.stateAttempts.delete(sessionId);
        this.scheduleState(STATE_DEBOUNCE_MS);
    }

    /** This computer was paired: the sessions that stayed local while it was not now open on the backend. */
    public paired(): void {
        for (const link of this.sessions.values()) {
            link.paired();
        }

        // Reports held for sessions that were opened while unpaired go out once their threads are bound.
        if (this.pendingState.size > 0) {
            this.scheduleState(STATE_DEBOUNCE_MS);
        }
    }

    /** A start of this session was accepted: one that an earlier run left is alive again, unless the start fails. */
    public startBegins(sessionId: string): void {
        this.owed.startBegins(sessionId);
    }

    /**
     * A start was called off before its agent: its session is closed, once what was posted for it has gone out. The backend takes a close of a
     * session that never opened for a start that failed, and leaves its worktree as one that can be cleaned up.
     */
    public startCalledOff(sessionId: string): void {
        const deviceId = this.options.deviceId();

        if (deviceId !== undefined && !this.stopped) {
            this.owed.known(sessionId, deviceId);
            this.closeLeft(sessionId);
        }
    }

    /** The start failed: a session an earlier run left is closed after all. */
    public startFailed(sessionId: string): void {
        if (this.owed.startFailed(sessionId)) {
            this.closeLeft(sessionId);
        }
    }

    public sessionEnded(sessionId: string, end: SessionEnd): void {
        this.owed.ended(sessionId, end);
        this.endedSessions.add(sessionId);
        this.sessions.get(sessionId)?.close();
        this.closing.add(sessionId);
        this.closeWhenDrained(sessionId);

        // A report still waiting for its thread is dropped by the next flush: run that now, not with the next report.
        if (this.pendingState.has(sessionId)) {
            this.scheduleState(STATE_DEBOUNCE_MS);
        }
    }

    public turnReceived(sessionId: string, turnId: string, user: string): void {
        this.turnStarted(sessionId, turnId, user);
    }

    /**
     * A message for a session that is not open yet (`early-sends.ts`): the thread comes with the command, so the turn
     * is posted now. It reaches the backend as `received` and keeps its reaper window moving while it waits.
     */
    public turnHeld(sessionId: string, turnId: string, user: string, threadId: string): void {
        if (this.stopped || this.options.deviceId() === undefined || this.channels.has(turnId)) {
            return;
        }

        const channel = new TurnChannel(this.channelHost, sessionId, turnId, threadId, false);

        this.channels.set(turnId, channel);
        channel.enqueue({ kind: "turn_start", text: capPrompt(user) });
        this.persist();
    }

    /** Ends a turn whose message was held while the app went down: a stream waiting for it ends with the reason instead of reaping as silent. */
    public endLapsedTurn(sessionId: string, turnId: string, threadId: string, end: Pick<TurnEndEvent, "error" | "stop"> & { reason: "failed" | "interrupted" }): void {
        if (this.stopped || this.channels.has(turnId)) {
            return;
        }

        const channel = new TurnChannel(this.channelHost, sessionId, turnId, threadId, true);

        this.channels.set(turnId, channel);
        channel.end(end.reason, end.error, { stop: end.stop });
    }

    /** The first call for a turn opens its channel with the user's prompt; a later one (the turn it was queued for now running) finds it open. */
    public turnStarted(sessionId: string, turnId: string, user: string, marks: TurnMarks = {}): void {
        this.openChannel(sessionId, turnId, { ...marks, kind: "turn_start", text: capPrompt(user) });
    }

    /** A turn the agent began itself: nobody typed anything, and the backend marks where it began. */
    public ownTurnStarted(sessionId: string, turnId: string): void {
        this.openChannel(sessionId, turnId, { kind: "turn_start", own: true, text: "" });
    }

    /** Resolves once the backend recorded this turn's start, or when it never will be (no channel: not posted, or the turn is over). */
    public async turnStartPosted(turnId: string): Promise<void> {
        await this.channels.get(turnId)?.whenStartPosted();
    }

    /** A recorded state of the turn's folder: queued by itself, after the turn's start and before its end (`TurnChannel`). Nothing when posting is switched off. */
    public checkpoint(_sessionId: string, turnId: string, event: CheckpointEvent): void {
        if (CHECKPOINT_POSTING) {
            this.channels.get(turnId)?.enqueue(event);
        }
    }

    /** The turn runs on the linked server, and whether it waits for it now. Queued by itself, like a checkpoint. */
    public linkedServer(_sessionId: string, turnId: string, waiting: boolean): void {
        this.channels.get(turnId)?.enqueue({ kind: "linked_server", waiting });
    }

    /** The person's words the agent took at a safe point: queued by itself in the turn, where they stand, like a checkpoint. */
    public steerApplied(_sessionId: string, turnId: string, callId: string, words: string): void {
        this.channels.get(turnId)?.enqueue({ callId, kind: "steer", text: words });
    }

    /**
     * What became of words added to a turn that did not go into it (they start as the next message, or were dropped): a turn-less post by the signed call's id,
     * tried a few times and then left. Never throws; a backend that does not know the event is never asked (the call carries the report only when it does).
     */
    public steerOutcome(sessionId: string, callId: string, outcome: SteerOutcomeEvent["outcome"]): void {
        void this.postStartReport(sessionId, { callId, kind: "steer_outcome", outcome });
    }

    public text(_sessionId: string, turnId: string, delta: string): void {
        const channel = this.channels.get(turnId);

        if (channel === undefined) {
            return;
        }

        channel.append("text", delta);

        if (this.options.media !== undefined) {
            const kept = this.texts.get(turnId) ?? "";

            // Past the cap nothing more is kept, so a long turn costs nothing more per delta.
            if (kept.length < MAX_TURN_TEXT_CHARS) {
                // repo-rule-disable-next-line slice-splits-surrogate-pair -- kept only to read image references from at the turn's end; it is never shown
                this.texts.set(turnId, (kept + delta).slice(0, MAX_TURN_TEXT_CHARS));
            }
        }
    }

    public thought(_sessionId: string, turnId: string, delta: string): void {
        this.channels.get(turnId)?.append("reasoning", delta);
    }

    /**
     * A call's state, and, in a `tool_output` event of its own, what it printed and how its terminal ended, posted only
     * when that changed: a status update does not resend the output, and the `tool` event keeps its stored shape.
     */
    public tool(_sessionId: string, turnId: string, tool: ToolReport): void {
        const channel = this.channels.get(turnId);

        if (channel === undefined) {
            return;
        }

        const id = boundedCallId(tool.id);

        const key = `${turnId}\u{0}${id}`;
        const state = { id, kind: "tool" as const, status: tool.status, title: tool.title.slice(0, 500), toolKind: tool.kind.slice(0, 64) };
        const stateSignature = JSON.stringify(state);

        // Every report of a call (each chunk of its output moves it) comes here, and a row is written per event. The state the backend has is not
        // posted again; one that moved away and back is, since it is compared to the last one queued. Only a refused (not queued) event is retried.
        if (this.postedTool.get(key) !== stateSignature && channel.enqueue(state)) {
            this.postedTool.set(key, stateSignature);
        }

        if (tool.output === undefined && tool.exit === undefined) {
            return;
        }

        const printed = {
            id,
            kind: "tool_output" as const,
            output: (tool.output ?? "").slice(-MAX_TOOL_OUTPUT_CHARS),
            ...tool.exit !== undefined && { exit: capExit(tool.exit), exitOfTitle: tool.exitOfTitle === true },
        };
        const signature = JSON.stringify(printed);

        // An empty output with nothing posted before it and no exit has nothing to clear.
        if (printed.output === "" && !this.postedOutput.has(key) && tool.exit === undefined) {
            return;
        }

        // Recorded only once the channel takes it: a dropped output (its queue over the cap) is sent again by the next report.
        if (this.postedOutput.get(key) !== signature && channel.enqueue(printed)) {
            this.postedOutput.set(key, signature);
        }
    }

    public child(_sessionId: string, turnId: string, spawnId: string, event: ChildEvent): void {
        for (const posted of childHostEvents(spawnId, event)) {
            this.channels.get(turnId)?.enqueue(posted);
        }
    }

    public plan(_sessionId: string, turnId: string, entries: PlanEntry[]): void {
        this.channels.get(turnId)?.enqueue({ entries, kind: "plan" });
    }

    public permissionRequested(_sessionId: string, turnId: string, request: PermissionRequestEvent): void {
        this.channels.get(turnId)?.enqueue(capPermissionRequest(request));
    }

    public permissionResolved(_sessionId: string, turnId: string, requestId: string, outcome: PermissionOutcomeKind): void {
        this.channels.get(turnId)?.enqueue({ kind: "permission_resolved", outcome, requestId: capRequestId(requestId) });
    }

    public permissionRuled(_sessionId: string, turnId: string): void {
        this.channels.get(turnId)?.enqueue({ byRule: true, kind: "permission_resolved", outcome: "allowed", requestId: randomUUID() });
    }

    // A form question's events are posted alone, like a checkpoint, in the order they are queued (after `turn_start`, the request before its end, both
    // before `turn_end`): a backend that refuses one costs the question's events and not the turn's output (`turn-channel.ts#dropRefusedApart`).
    public questionRequested(_sessionId: string, turnId: string, event: QuestionRequestEvent): void {
        this.channels.get(turnId)?.enqueue({ ...event, askedAt: this.now() });
    }

    public questionResolved(_sessionId: string, turnId: string, event: QuestionResolvedEvent): void {
        this.channels.get(turnId)?.enqueue(capQuestionResolved(event));
    }

    public questionRefused(_sessionId: string, turnId: string, event: QuestionRefusedEvent): void {
        this.channels.get(turnId)?.enqueue(capQuestionRefused(event));
    }

    public turnEnded(sessionId: string, turnId: string, reason: StopReason | "failed", error?: string, { askingMode, durationMs, missedHelpers, neverSent, originRefusal, resetAt, run, summary }: TurnEndDetails = {}): void {
        const channel = this.channels.get(turnId);

        if (channel === undefined) {
            return;
        }

        const text = this.texts.get(turnId) ?? "";
        const info = this.infos.get(sessionId);

        this.texts.delete(turnId);

        const missed = missedHelpers === true ? { dropped: true } : {};

        // A turn that failed leaves no reply to show files in; one without an image reference has nothing to read.
        if (info === undefined || this.stopped || this.options.media === undefined || endReasonOf(reason) === "failed" || imageReferences(text).length === 0) {
            channel.end(endReasonOf(reason), error, {
                askingMode,
                durationMs,
                run,
                ...missed,
                stop: originRefusal ?? (neverSent === true ? NOT_SENT : reportedStopOf(reason)),
                summary,
                ...(reason === "usage_limit" && { usageLimit: { ...(resetAt !== undefined && { resetAt }) } }),
            });

            return;
        }

        // Never rejects: every failure inside is caught, and the turn ends whatever happens.
        // eslint-disable-next-line unicorn/prefer-await -- turnEnded is synchronous, and the call has no rejection to await
        this.attachMediaThenEnd(channel, info, text, reason, error, { durationMs, missedHelpers, run, summary }).catch(() => {});
    }

    /** What an import needs to post: the same signing, endpoint and clock the turns use. */
    public importIo(): ImportIo {
        return {
            deviceId: () => this.options.deviceId(),
            now: () => this.now(),
            random: () => this.random(),
            request: async (payload) => await this.request(payload),
        };
    }

    // ─── Start and stop ─────────────────────────────────────────────────────

    /**
     * The turns a previous run left running, read from disk. Read BEFORE anything that opens a channel (the replay of held
     * messages does): the file is rewritten by the first one. Until `recover` has ended them they are kept in the file.
     */
    public async readLeftovers(): Promise<RunningTurn[]> {
        const read = this.readState();

        // A write queued from here on lands after the read, so it cannot drop the turns the read is about to find.
        this.writing = settledAfter(this.writing, read);

        const { sessions, turns } = await read;

        // Lost before anything can send to one: a message for them fails at once. An older app's file names a session only by a running turn, and does not say
        // whether the person had closed it; it is taken for one the app's stop left.
        this.owed.adopt([
            ...sessions,
            ...turns.map(({ sessionId }) => {
                return { end: "app_stopped" as const, sessionId };
            }),
        ]);
        this.unrecovered = turns;

        return turns;
    }

    /** Whether an earlier run left this session, and no agent has it or is being started for it: nothing here can take a message for it. */
    public isLost(sessionId: string): boolean {
        return this.owed.isLost(sessionId);
    }

    /**
     * Ends, as `interrupted`, every turn a previous run left behind, except the ones that have a channel since (a held
     * message the replay took up again), and closes the sessions it left, each once its turns are delivered. Call once after the core
     * is up and the commands were replayed, with what `readLeftovers` returned. The closes are not waited for.
     */
    public async recover(leftovers?: RunningTurn[]): Promise<void> {
        const left = leftovers ?? await this.readLeftovers();

        for (const turn of left) {
            if (this.channels.has(turn.turnId)) {
                continue;
            }

            const channel = new TurnChannel(this.channelHost, turn.sessionId, turn.turnId, turn.threadId, true);

            this.channels.set(turn.turnId, channel);
            channel.end("interrupted");
        }

        this.unrecovered = [];

        for (const sessionId of this.owed.left()) {
            this.closeLeft(sessionId);
        }
    }

    /** Stops every timer. Output not yet sent is lost, as the process is going away; the next start ends those turns as interrupted. */
    public stop(): void {
        clearInterval(this.checkTimer);
        this.checkTimer = undefined;
        clearTimeout(this.stateTimer);
        this.stateTimer = undefined;
        this.stopped = true;
        this.owed.stop();

        for (const channel of this.channels.values()) {
            channel.stop();
        }

        for (const link of this.sessions.values()) {
            link.stop();
        }
    }

    /** The computer woke from sleep: every turn still posting speaks to the backend now (`TurnChannel.wake`). */
    public wake(): void {
        for (const channel of this.channels.values()) {
            channel.wake();
        }
    }

    /** Resolves once the running-turns file is up to date. */
    public async persisted(): Promise<void> {
        await this.writing;
    }

    /** Whether any turn still has output to deliver. */
    public get busy(): boolean {
        for (const channel of this.channels.values()) {
            if (channel.busy) {
                return true;
            }
        }

        return false;
    }

    // ─── Posting ────────────────────────────────────────────────────────────

    private openChannel(sessionId: string, turnId: string, start: HostEvent & { kind: "turn_start" }): void {
        const link = this.sessions.get(sessionId);

        if (link === undefined || link.threadId === null || this.stopped || this.channels.has(turnId)) {
            return;
        }

        const channel = new TurnChannel(this.channelHost, sessionId, turnId, link.threadId, false);

        this.channels.set(turnId, channel);
        channel.enqueue(start);
        this.persist();
    }

    /**
     * Gives back the reservation a clear {@link forkHold} made, once the backend has recorded the prompt's turn start (`turnStartPosted`) or
     * the prompt was refused. Never throws: a release that fails (no answer, a refusal, a restart) leaves the reservation to lapse on the
     * backend, which only holds a fork up for its short lease.
     */
    private async forkRelease(sessionId: string, deviceId: string, reservationId: string): Promise<void> {
        try {
            const response = await this.forkReservationCall("fork_release", sessionId, deviceId, reservationId);

            // The answer is not read: a body left alone keeps its connection until it is collected, and every local prompt that got a clear answer sends one release.
            await response.body?.cancel();
        } catch {
            // Not reachable, not signed: the lease lapses on its own.
        }
    }

    /**
     * Asks the backend to extend a reservation while the prompt's turn start is still being retried (`check: "fork_renew"`). Only a 200 that says
     * `renewed: false` is a refusal, the backend's word that the reservation is gone; any other failure is not a word and is tried again at the next
     * renewal. Never throws.
     */
    private async forkRenew(sessionId: string, deviceId: string, reservationId: string): Promise<ForkRenewal> {
        try {
            const response = await this.forkReservationCall("fork_renew", sessionId, deviceId, reservationId);

            if (response.status !== 200) {
                await response.body?.cancel();

                return "unreachable";
            }

            const body: unknown = await response.json();

            if (isRecord(body) && typeof body.renewed === "boolean") {
                return body.renewed ? "renewed" : "refused";
            }
        } catch {
            // Not reachable, not signed, not JSON: no answer.
        }

        return "unreachable";
    }

    /** One signed call about a reservation to the fork-hold route (a release or a renewal), with the question's own short deadline. */
    private async forkReservationCall(check: "fork_release" | "fork_renew", sessionId: string, deviceId: string, reservationId: string): Promise<Response> {
        const payload = JSON.stringify({ check, deviceId, issuedAt: this.now(), kind: "turn", reservationId, sessionId, v: 1 });

        return await postSigned(this.options, new URL("fork-hold", this.options.endpoint), payload, FORK_HOLD_TIMEOUT_MS);
    }

    /**
     * Reads and uploads the files the reply refers to, queues their events and only then the end of the turn: the
     * channel takes nothing after it. The turn stays open meanwhile (its keepalive keeps the backend's reaper off).
     * Whatever goes wrong, the turn still ends.
     */
    private async attachMediaThenEnd(
        channel: TurnChannel,
        info: HostSessionInfo,
        text: string,
        reason: StopReason | "failed",
        error?: string,
        { missedHelpers, ...details }: Pick<TurnEndDetails, "durationMs" | "missedHelpers" | "run" | "summary"> = {},
    ): Promise<void> {
        const { media } = this.options;

        try {
            if (media !== undefined) {
                const events = await collectMedia(
                    {
                        ...media,
                        deviceId: this.options.deviceId,
                        ...this.options.fetch && { fetch: this.options.fetch },
                        ...this.options.log && { log: this.options.log },
                        now: () => this.now(),
                    },
                    info.agentKey,
                    info.folderId,
                    text,
                    info.worktreeId,
                );

                for (const event of events) {
                    channel.enqueue(event);
                }
            }
        } catch (error_) {
            this.options.log?.(`[acp-host] a reply's files could not be attached: ${(error_ as Error).name}`);
        } finally {
            channel.end(endReasonOf(reason), error, { ...details, ...missedHelpers === true && { dropped: true }, stop: reportedStopOf(reason) });
        }
    }

    /** A session that will not be posted: the turns still waiting on its thread end instead of holding output for ever. */
    private releaseChannels(sessionId: string): void {
        for (const channel of this.channels.values()) {
            if (channel.sessionId === sessionId && channel.threadId === undefined) {
                channel.release();
            }
        }
    }

    /** A session that stays local: its waiting turns end, and a report held for it is dropped by the flush this schedules. */
    private releaseSession(sessionId: string): void {
        this.releaseChannels(sessionId);

        if (this.pendingState.has(sessionId)) {
            this.scheduleState(STATE_DEBOUNCE_MS);
        }
    }

    /**
     * Posts the report held for a session now, and resolves once that post has settled. A post already on its way for the
     * session goes first. A single failed attempt is not waited on: the report is kept for its retry and the caller goes on.
     */
    private async flushReport(sessionId: string): Promise<void> {
        for (let sending = this.stateInFlight.get(sessionId); sending !== undefined; sending = this.stateInFlight.get(sessionId)) {
            // eslint-disable-next-line no-await-in-loop -- one session's posts go one after another
            await sending;
        }

        const pending = this.pendingState.get(sessionId);
        const deviceId = this.options.deviceId();
        const threadId = this.sessions.get(sessionId)?.threadId;

        // Not bound to a thread (still opening, or local): nothing is posted here. A local session's report is dropped by the flush.
        if (typeof threadId !== "string" || pending === undefined || deviceId === undefined || this.stopped) {
            return;
        }

        // A failed post waits out its own backoff, as the timed flush does: the close does not repost it at once. The timed flush sends it.
        const retryAt = this.stateRetryAt.get(sessionId);

        if (retryAt !== undefined && retryAt > this.now()) {
            return;
        }

        await this.postReport(sessionId, pending, deviceId);
    }

    /** Takes a session's pending report and posts it, unless it repeats the values already posted. */
    private async postReport(sessionId: string, pending: PendingState, deviceId: string): Promise<void> {
        this.pendingState.delete(sessionId);

        // Posted: an id is kept only while a report of its ended session is held back, and this one is no longer held. A session
        // still closing keeps its id until it drains (`closeWhenDrained`).
        if (!this.closing.has(sessionId)) {
            this.endedSessions.delete(sessionId);
        }

        // A report repeating the values already posted is not sent: the backend would only rewrite the row to record the same.
        if (this.repeatsSent(sessionId, pending)) {
            this.forgetStateOf(sessionId);

            return;
        }

        await this.sendState(sessionId, pending, deviceId);
    }

    /**
     * Tells the backend a local session is over, once its last turn has been delivered: the backend refuses turn
     * posts into an ended session, so closing first would lose the final reply. The turns `recover` has still to end count as well.
     */
    private closeWhenDrained(sessionId: string): void {
        if (!this.closing.has(sessionId) || this.stopped) {
            return;
        }

        for (const channel of this.channels.values()) {
            if (channel.sessionId === sessionId) {
                return;
            }
        }

        if (this.unrecovered.some((turn) => turn.sessionId === sessionId)) {
            return;
        }

        this.closing.delete(sessionId);

        // An ended session's id is needed only while a report of it may still be held back.
        if (!this.pendingState.has(sessionId)) {
            this.endedSessions.delete(sessionId);
        }

        this.owed.close(sessionId);
        this.forgetStateOf(sessionId);
    }

    private closeLeft(sessionId: string): void {
        this.closing.add(sessionId);
        this.closeWhenDrained(sessionId);
    }

    /**
     * The next sequence number of a session's reports, in the order they are observed. The numbers of a process start from the
     * clock, not from 1: a desktop restarted with a session the backend already holds numbers above the reports the earlier
     * process sent, which the backend keeps (it drops a report at or below the newest one it has).
     */
    private nextStateSeq(sessionId: string): number {
        this.stateSeqBase ??= this.now();

        const next = Math.max(this.stateSeq.get(sessionId) ?? 0, this.stateSeqBase) + 1;

        this.stateSeq.set(sessionId, next);

        return next;
    }

    /** Whether every field the report carries is already posted as it is for this session. */
    private repeatsSent(sessionId: string, report: PendingState): boolean {
        const sent = this.sentValues.get(sessionId);
        const values = valuesOf(report);

        return sent !== undefined && values.size > 0 && [...values].every(([key, value]) => sent.get(key) === value);
    }

    /**
     * Records the values a post carried as the ones the backend now holds for this session. Only an accepted post stores them: a
     * refused one leaves them unrecorded, so a later report repeating them is sent.
     */
    private rememberSent(sessionId: string, report: PendingState, result: PostResult): void {
        if (result.kind !== "ok") {
            return;
        }

        const sent = this.sentValues.get(sessionId) ?? new Map<string, string>();

        for (const [key, value] of valuesOf(report)) {
            sent.set(key, value);
        }

        this.sentValues.set(sessionId, sent);
    }

    /**
     * Forgets a session's post bookkeeping once the session has ended and nothing of it is pending or in flight. Without this,
     * the per-session maps keep every session that ever posted a report for the life of the process.
     */
    private forgetStateOf(sessionId: string): void {
        if (this.pendingState.has(sessionId) || this.stateInFlight.has(sessionId) || this.sessions.get(sessionId)?.isClosed !== true) {
            return;
        }

        this.sentValues.delete(sessionId);
        this.stateSentAt.delete(sessionId);
        this.stateAttempts.delete(sessionId);
        this.stateRetryAt.delete(sessionId);
        this.heldOptions.delete(sessionId);
        this.optionsRefused.delete(sessionId);
    }

    /**
     * What an accepted or refused post leaves of its option fields. The agent sends options only on change, so when the backend refuses
     * a post carrying them, the usage that follows would leave it without them: they are kept for the next report. Options refused a
     * second time are not kept again, so a persistent refusal cannot hold back the usage after them.
     */
    private settleOptionsOf(sessionId: string, result: PostResult, sent: PendingState): void {
        const options = changeOnlyFieldsOf(sent);

        if (result.kind !== "refused" || Object.keys(options).length === 0) {
            this.optionsRefused.delete(sessionId);

            return;
        }

        if (this.optionsRefused.has(sessionId)) {
            this.optionsRefused.delete(sessionId);

            return;
        }

        this.optionsRefused.add(sessionId);

        // A newer report already waiting carries the options under its own, which take precedence.
        const waiting = this.pendingState.get(sessionId);

        if (waiting === undefined) {
            this.heldOptions.set(sessionId, options);
        } else {
            this.pendingState.set(sessionId, { ...options, ...waiting });
        }
    }

    private startChecking(): void {
        if (this.checkTimer !== undefined || this.stopped || this.options.sessionOver === undefined) {
            return;
        }

        this.checkTimer = setInterval(
            guarded(async () => {
                await this.checkSessions();
            }),
            SESSION_CHECK_MS,
        );
        this.checkTimer.unref();
    }

    /** Asks whether the session is over, and ends its agent if so (`mayEnd`). Never throws. */
    private async endIfOver(sessionId: string, deviceId: string, mayEnd = true): Promise<void> {
        try {
            const isOver = await this.isOver(sessionId, deviceId);

            if (isOver && mayEnd) {
                await this.options.sessionOver?.(sessionId);
            }
        } catch (error) {
            this.options.log?.(`[acp-host] could not ask whether a session's chat is gone: ${(error as Error).name}`);
        }
    }

    /**
     * Its own request, as the fork-hold question's: a refusal here is no answer, and must not count towards the revoked-device streak. But for an idle session
     * it is the only post there is, so a 401 is read for the notice that this computer was removed.
     */
    private async isOver(sessionId: string, deviceId: string): Promise<boolean> {
        const payload = JSON.stringify({ check: true, deviceId, events: [], issuedAt: this.now(), kind: "turn", sessionId, v: 1 });
        const response = await postSigned(this.options, this.options.endpoint, payload, SESSION_CHECK_TIMEOUT_MS);

        if (response.status === 401) {
            this.noteRemoval(await answerFields(response));

            return false;
        }

        if (response.status !== 200) {
            await response.body?.cancel();

            return false;
        }

        const { ended } = await answerFields(response);

        return ended === true;
    }

    private bindThread(sessionId: string, threadId: string): void {
        for (const channel of this.channels.values()) {
            if (channel.sessionId === sessionId) {
                channel.bindThread(threadId);
            }
        }

        // A state report that waited for the thread goes out now.
        if (this.pendingState.has(sessionId)) {
            this.scheduleState(STATE_DEBOUNCE_MS);
        }

        this.persist();
    }

    /**
     * One timer for both delays: a sooner report moves it earlier, so a retry's long backoff never holds back a fresh
     * report, and a later one never pushes a pending flush out. Nothing is scheduled once the poster is stopped.
     */
    private scheduleState(ms: number): void {
        const dueAt = this.now() + ms;

        if (this.stopped || (this.stateTimer !== undefined && this.stateDueAt !== undefined && this.stateDueAt <= dueAt)) {
            return;
        }

        clearTimeout(this.stateTimer);
        this.stateDueAt = dueAt;
        this.stateTimer = setTimeout(
            guarded(async () => {
                this.stateTimer = undefined;
                this.stateDueAt = undefined;
                await this.runStateFlush();
            }),
            ms,
        );
    }

    /**
     * Runs one pass when the timer comes due. There is no pass lock: each session's post is guarded by `stateInFlight`, so one
     * session's stalled request never holds back another session's report.
     */
    private async runStateFlush(): Promise<void> {
        await this.flushState();
    }

    /**
     * One signed `session_state` post per session with a pending report. The payload is built here, at send time, so a
     * retry carries a fresh `issuedAt` (an old one fails the backend's freshness check after an outage). A session with
     * no thread yet keeps its report; a local-only session drops it.
     */
    private async flushState(): Promise<void> {
        if (this.stopped) {
            return;
        }

        const deviceId = this.options.deviceId();
        // A snapshot: a send below writes its entry back, and this pass must not reach that entry again.
        const snapshot = new Map(this.pendingState);
        const sends: Promise<void>[] = [];
        let nextDueAt: number | undefined;

        for (const sessionId of snapshot.keys()) {
            const pending = this.pendingState.get(sessionId);

            if (pending === undefined || this.stopped || this.stateInFlight.has(sessionId)) {
                continue;
            }

            const link = this.sessions.get(sessionId);

            // Not posted now: a session not yet bound to its thread, or one held while unpaired. The report waits, and pairing
            // or the thread's binding flushes it.
            // A session that ended without ever reaching the backend has nothing to deliver its report to. One whose open is still in
            // flight keeps it: the open answers, the thread binds, and the report goes out before the close.
            // An ended session that never got a link (its start failed before the open) or whose link never bound a thread has no
            // thread to deliver to: its report is dropped here, and its ended mark with it.
            if ((link === undefined || link.threadId === null) && this.endedSessions.has(sessionId)) {
                this.pendingState.delete(sessionId);
                this.endedSessions.delete(sessionId);

                continue;
            }

            if (deviceId === undefined || link?.threadId === undefined || link.threadId === null) {
                continue;
            }

            // A session whose report failed waits out its own backoff, and its posts are two seconds apart, whichever pass runs.
            const heldUntil = this.stateHeldUntil(sessionId);

            if (heldUntil !== undefined) {
                nextDueAt = Math.min(nextDueAt ?? heldUntil, heldUntil);

                continue;
            }

            // Sessions are independent: one slow post does not hold up another session's report. Each is signed when it is sent.
            sends.push(this.postReport(sessionId, pending, deviceId));
        }

        if (nextDueAt !== undefined) {
            this.scheduleState(nextDueAt - this.now());
        }

        await Promise.all(sends);
    }

    /**
     * When a session's next report may go: the end of its failed post's backoff, else two seconds after its last post. Undefined
     * when it may go now. The window counts forward only, so a clock that moved back does not hold the report until it catches up.
     */
    private stateHeldUntil(sessionId: string): number | undefined {
        const retryAt = this.stateRetryAt.get(sessionId);

        if (retryAt !== undefined && retryAt > this.now()) {
            return retryAt;
        }

        const sentAt = this.stateSentAt.get(sessionId);
        const eligibleAt = (sentAt ?? 0) + STATE_DEBOUNCE_MS;

        return sentAt !== undefined && sentAt <= this.now() && eligibleAt > this.now() ? eligibleAt : undefined;
    }

    /** Sends one session's report. It is in flight until it has settled: a held report (`flushReport`) waits for it. */
    private async sendState(sessionId: string, pending: PendingState, deviceId: string): Promise<void> {
        let settled = () => {};

        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the supported Node range starts before it exists
        this.stateInFlight.set(sessionId, new Promise<void>((resolve) => {
            settled = resolve;
        }));

        try {
            await this.postState(sessionId, pending, deviceId);
        } finally {
            this.stateInFlight.delete(sessionId);
            settled();

            // A report that arrived while this post was on its way is sent by the next flush of this session, unless it is backing off.
            if (this.pendingState.has(sessionId) && !this.stateRetryAt.has(sessionId)) {
                this.scheduleState(STATE_DEBOUNCE_MS);
            }

            this.forgetStateOf(sessionId);
        }
    }

    /** Posts one session's report. A failed post keeps what is newer than this send, and waits out its own backoff. */
    private async postState(sessionId: string, pending: PendingState, deviceId: string): Promise<void> {
        this.stateSentAt.set(sessionId, this.now());

        const now = this.now();
        const { at, seq, ...fields } = pending;
        const payload = JSON.stringify({ deviceId, events: [{ ...fields, at, kind: "session_state", seq }], issuedAt: now, kind: "turn", sessionId, v: 1 });
        let result: PostResult;

        try {
            result = await this.request(payload);
        } catch {
            result = { kind: "retry" };
        }

        if (result.kind === "retry") {
            const waiting = this.pendingState.get(sessionId);
            const attempts = (this.stateAttempts.get(sessionId) ?? 0) + 1;

            if (waiting === undefined && attempts >= MAX_STATE_ATTEMPTS) {
                // Nothing newer replaces it, and it has failed this many times: its usage is dropped, not written back (the agent's
                // next report carries the usage again). The options and the command list are sent only on change, so they are held
                // for the next report.
                this.pendingState.delete(sessionId);
                this.stateAttempts.delete(sessionId);
                this.stateRetryAt.delete(sessionId);

                const changeOnly = changeOnlyFieldsOf(pending);

                if (Object.keys(changeOnly).length > 0) {
                    this.heldOptions.set(sessionId, changeOnly);
                }
            } else {
                this.pendingState.set(sessionId, newerPending(pending, waiting));
                this.stateAttempts.set(sessionId, attempts);

                // A fresh report that arrived meanwhile is not held behind this failure: the finally block sends it at its
                // debounce. Only a failed report with nothing newer waiting backs off.
                if (waiting === undefined) {
                    this.stateRetryAt.set(sessionId, this.now() + STATE_RETRY_MS);
                    this.scheduleState(STATE_RETRY_MS);
                }
            }
        } else {
            this.stateRetryAt.delete(sessionId);
            this.stateAttempts.delete(sessionId);

            this.rememberSent(sessionId, pending, result);
            this.settleOptionsOf(sessionId, result, pending);
        }
    }

    private async sendTurn(channel: TurnChannel, firstSeq: number, events: HostEvent[]): Promise<PostResult> {
        const deviceId = this.options.deviceId();

        // Not paired yet, or the session's thread not known yet: the turn waits, it is not refused (a recovered
        // turn must survive a start that comes before pairing).
        if (deviceId === undefined || channel.threadId === undefined) {
            return { kind: "retry" };
        }

        const payload = JSON.stringify({
            deviceId,
            ...wirePost(events, this.now()),
            firstSeq,
            issuedAt: this.now(),
            kind: "turn",
            sessionId: channel.sessionId,
            threadId: channel.threadId,
            turnId: channel.turnId,
            v: 1,
        });

        return await this.request(payload);
    }

    /** Whether the account this computer is paired with has removed it (`noteRemoval`). */
    private isRemoved(): boolean {
        const deviceId = this.options.deviceId();

        return deviceId !== undefined && this.options.removal?.removed.has(deviceId) === true;
    }

    /** Whether a 401 brought the signed notice that this computer was removed; the first time, its agents are stopped. */
    private noteRemoval(answer: Record<string, unknown>): boolean {
        const { removal } = this.options;
        const deviceId = this.options.deviceId();

        if (removal === undefined || deviceId === undefined) {
            return false;
        }

        if (!provesRemoval(answer, deviceId, removal.holds)) {
            if (answer.error === "device_removed") {
                this.options.log?.("[acp-host] an answer said that this computer was removed without a signature that holds; it is not believed");
            }

            return false;
        }

        // Two posts can be out at once: the agents are stopped for the first answer.
        if (!removal.removed.has(deviceId)) {
            this.options.log?.("[acp-host] this computer was removed from the account; its coding agents are stopped");
            removal.onRemoved(deviceId);
        }

        return true;
    }

    /** One signed POST, mapped to what the poster does next. */
    private async request(payload: string): Promise<PostResult> {
        if (this.isRemoved()) {
            return { kind: "refused" };
        }

        const response = await postSigned(this.options, this.options.endpoint, payload, REQUEST_TIMEOUT_MS);
        const fields = await answerFields(response);

        if (response.status === 401) {
            return this.noteRemoval(fields) ? { kind: "refused" } : this.unauthorizedResult();
        }

        this.unauthorized = undefined;

        if (response.status === 409 && typeof fields.next === "number") {
            return { kind: "gap", next: fields.next };
        }

        if (response.ok && typeof fields.next === "number") {
            return {
                ended: fields.ended === true,
                kind: "ok",
                next: fields.next,
                ...typeof fields.existing === "boolean" && { existing: fields.existing },
                ...fields.stopped === true && { stopped: true },
                ...typeof fields.threadId === "string" && { threadId: fields.threadId },
            };
        }

        // 403, 400 and 413 are the backend saying it will never take this post (not our turn, a field past its limits,
        // a body past its cap); sending the same batch again would loop for ever. Every other failure is worth another try.
        return REFUSED_STATUSES.has(response.status) ? { kind: "refused" } : { kind: "retry" };
    }

    /** A 401: another try, until the streak is long enough to be a device the backend removed. */
    private unauthorizedResult(): PostResult {
        const now = this.now();
        // Retries come at most ~50 s apart (a request timeout plus the longest backoff), so a longer gap (the computer
        // slept, the network was down, a close gave up) ends the streak: only 401s that keep arriving count.
        const streak
            = this.unauthorized === undefined || now - this.unauthorized.last > REVOKED_AFTER_MS
                ? { count: 1, last: now, reported: false, since: now }
                : { ...this.unauthorized, count: this.unauthorized.count + 1, last: now };

        this.unauthorized = streak;

        if (streak.count < REVOKED_AFTER_ATTEMPTS || now - streak.since < REVOKED_AFTER_MS) {
            return { kind: "retry" };
        }

        if (!streak.reported) {
            streak.reported = true;
            this.options.log?.(
                "[acp-host] the backend no longer accepts this computer (it was removed, or its clock is far off); agent output is no longer posted",
            );
        }

        return { kind: "refused" };
    }

    // ─── The turns that are running, on disk ────────────────────────────────

    private async readState(): Promise<{ sessions: OwedSession[]; turns: RunningTurn[] }> {
        let text: string | undefined;

        try {
            text = await readStateText(this.options.stateFile);
            this.stateUnreadable = false;
        } catch (error) {
            this.stateUnreadable = true;
            this.options.log?.(`[acp-host] the running-turns file could not be read (${(error as NodeJS.ErrnoException).code ?? "unknown"}); it is left as it is until it can be`);

            return { sessions: [], turns: [] };
        }

        try {
            const parsed: unknown = JSON.parse(text ?? "{}");
            const turns = isRecord(parsed) && Array.isArray(parsed.turns) ? parsed.turns : [];

            return {
                sessions: owedSessionsOf(parsed),
                turns: turns.flatMap((entry: unknown) =>
                    isRecord(entry) && typeof entry.sessionId === "string" && typeof entry.threadId === "string" && typeof entry.turnId === "string"
                        ? [{ sessionId: entry.sessionId, threadId: entry.threadId, turnId: entry.turnId }]
                        : [],
                ),
            };
        } catch {
            return { sessions: [], turns: [] };
        }
    }

    private async writeState(): Promise<void> {
        if (this.stateUnreadable) {
            // Read again: what an earlier run left in it is kept (it is ended at the next start), and the file is not written until it can be read.
            const found = await this.readState();

            if (this.stateUnreadable) {
                return;
            }

            const stopped = found.turns.map(({ sessionId }) => {
                return { end: "app_stopped" as const, sessionId };
            });
            const known = new Set(this.unrecovered.map(({ turnId }) => turnId));

            this.owed.adopt([...found.sessions, ...stopped]);
            this.unrecovered = [...this.unrecovered, ...found.turns.filter(({ turnId }) => !known.has(turnId) && !this.channels.has(turnId))];
        }

        const turns: RunningTurn[] = [];

        for (const channel of this.channels.values()) {
            if (channel.threadId !== undefined) {
                turns.push({ sessionId: channel.sessionId, threadId: channel.threadId, turnId: channel.turnId });
            }
        }

        // A turn the last run left is still to be ended: a crash before then must not lose it.
        for (const left of this.unrecovered) {
            if (!this.channels.has(left.turnId)) {
                turns.push(left);
            }
        }

        try {
            await mkdir(path.dirname(this.options.stateFile), { recursive: true });
            await writeFileAtomic(this.options.stateFile, JSON.stringify({ sessions: this.owed.list(), turns }), { mode: 0o600 });
        } catch (error) {
            this.options.log?.(`[acp-host] could not record the running turns: ${(error as Error).message}`);
        }
    }

    /** Rewrites the file after the writes already queued, so an older state never lands over a newer one. */
    private persist(): void {
        this.writing = this.writeAfter(this.writing);
    }

    private async writeAfter(previous: Promise<void>): Promise<void> {
        await previous;
        await this.writeState();
    }

    private now(): number {
        return (this.options.now ?? Date.now)();
    }

    private random(): number {
        return (this.options.random ?? Math.random)();
    }

    private async reportStart(sessionId: string, event: StartReport): Promise<void> {
        const report = this.postStartReport(sessionId, event);

        this.startReports.set(sessionId, report);
        await report;
        this.startReports.delete(sessionId);
    }

    private async postStartReport(sessionId: string, event: StartReport): Promise<void> {
        for (let attempt = 1; attempt <= START_REPORT_ATTEMPTS; attempt += 1) {
            const deviceId = this.options.deviceId();

            if (deviceId === undefined || this.stopped) {
                return;
            }

            const payload = JSON.stringify({ deviceId, events: [event], issuedAt: this.now(), kind: "turn", sessionId, v: 1 });
            let result: PostResult;

            try {
                // eslint-disable-next-line no-await-in-loop -- one post at a time, each after the one before it failed
                result = await this.request(payload);
            } catch {
                result = { kind: "retry" };
            }

            if (result.kind !== "retry") {
                return;
            }

            if (attempt < START_REPORT_ATTEMPTS) {
                // eslint-disable-next-line no-await-in-loop -- the wait between two tries
                await new Promise((resolve) => {
                    setTimeout(resolve, jitteredBackoff(attempt, () => this.random()));
                });
            }
        }
    }
}
