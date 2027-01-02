/** What an agent session reports about its turns, and what the backend is told of them (`ingest.ts`). */
import type { CapabilityReport } from "@neore/ai/capabilities";
import { cutText as cutWhole } from "@neore/ai/utils";

import type { CheckpointEvent } from "./checkpoints/types";
import type { ChildEvent } from "./children";
import type { OriginRefusal, RunCounts } from "./origin-prompts";
import type { PlanEntry } from "./plan";
import type { HostAnswer, HostQuestionField } from "./question";
import { cutText, QUESTION_LIMITS, QUESTION_WAIT_MS } from "./question";
import type { StopReason } from "./types";
import type { UsageLimit } from "./usage-limit";

export interface PermissionOption {
    kind: string;
    name: string;
    optionId: string;
}

export interface PermissionRequestEvent {
    command?: string;
    /** False when anything the person decides on is missing: the details were cut, here or by the core. A remote "allow" is never offered for it. */
    complete?: boolean;
    folder?: string;
    kind: "permission_request";
    options: PermissionOption[];
    /** The plan the agent proposes, for a request to leave its plan mode. */
    plan?: string;
    requestId: string;
    target?: string;
    tool: string;
    /** The kind the agent gave the tool call (`execute`, `edit` ...): the backend never offers Approve on the phone for an `execute` one, whatever its `command` says. */
    toolKind?: string;
}

export type PermissionOutcomeKind = "allowed" | "cancelled" | "declined";

/** A form question the agent asked (`question.ts`): the fields are the host's own (ids `f0`, `f1` ..., choices as labels), never the agent's keys. */
export interface QuestionRequestEvent {
    /** When it was asked, on this computer's clock. Never posted: the post says how long the question still waits (`wirePost`). */
    askedAt?: number;
    fields: HostQuestionField[];
    kind: "question_request";
    message: string;
    requestId: string;
}

export type QuestionOutcomeKind = "answered" | "cancelled" | "declined" | "expired";

/** How a question ended. `answers` only for `answered`: they are the person's words, posted once and written to no log here. */
export interface QuestionResolvedEvent {
    answers?: HostAnswer[];
    kind: "question_resolved";
    outcome: QuestionOutcomeKind;
    requestId: string;
}

/** A form the host answered at once and never showed: it asked for a secret (declined), or could not be posed as it is (cancelled). Opens no pause. */
export interface QuestionRefusedEvent {
    kind: "question_refused";
    /** The labels of the fields that asked for a secret. */
    labels?: string[];
    message: string;
    reason: "secret" | "unsupported";
}

/** A file the reply refers to (`media.ts`): uploaded and named by `uploadId`, or, over the size cap, only named. */
export interface MediaEvent {
    contentType: string;
    kind: "media";
    name: string;
    reference: string;
    size: number;
    uploadId?: string;
}

/** One file a turn wrote: its path inside the approved folder (never absolute) and its line counts. */
export interface ChangedFile {
    added: number;
    path: string;
    /** The file's hunks in the patch are its recorded states', byte for byte (`changes.ts`): what an undo of one may act on. */
    recorded?: true;
    removed: number;
}

/** What a turn changed (plan §4.9). `patch` is the frozen unified diff, or `{ tooLarge: true }` when it did not fit. */
export interface TurnSummary {
    files: ChangedFile[];
    patch?: string | { tooLarge: true };
}

/** The agent's context use (ACP `usage_update`): tokens in context now, of its window, and a cost when it reported one. */
export interface AgentUsage {
    /** `estimated`: worked out here from the maker's list prices, for an agent that names no cost (`cost-estimate.ts`). */
    cost?: { amount: number; currency: string; estimated?: true };
    /** The estimate sent before no longer holds, and there is no new one: it is taken back. An agent's own cost stays. */
    noEstimate?: true;
    size: number;
    used: number;
}

/** One slash command an agent advertised, bounded and scrubbed. */
export interface AgentCommand {
    description: string;
    hint?: string;
    name: string;
}

/**
 * What an agent reports about itself outside a turn. Each field present replaces the stored one; an absent field keeps it
 * (`applySessionState` in the backend). Sent as a turn-less post, not a turn event.
 */
export interface SessionStatePatch {
    /** The slash commands the agent advertised (ACP `available_commands_update`); the newest list replaces the last. */
    availableCommands?: AgentCommand[];
    /** The options the agent offers (model, reasoning effort, mode ...). When present the legacy `modes` and `models` are not sent. */
    configOptions?: AgentOption[];
    /** The legacy model state; shown, never changed. */
    models?: AgentChoiceList;
    /** The legacy mode state, for an agent that sends no options. */
    modes?: AgentChoiceList;
    usage?: AgentUsage;
}

/** One option of the agent: a list to choose a value from, with the value it has now. At most 100 choices. */
export interface AgentOption {
    category?: string;
    choices: { name: string; value: string }[];
    currentValue: string;
    id: string;
    name: string;
}

/** The agent's legacy mode or model state: what it offers and which is current. */
export interface AgentChoiceList {
    available: { id: string; name: string }[];
    current: string;
}

/** The stop reasons of the protocol that say why there is no whole answer. */
export type ReportedStop = Extract<StopReason, "max_tokens" | "max_turn_requests" | "refusal">;

export interface TurnEndEvent {
    /** Beside the stop `agent_mode`: the name of the mode the person is to choose. */
    askingMode?: string;
    /** Events of the turn were dropped while the backend was out of reach: nothing is to be concluded from what is missing. */
    dropped?: boolean;
    /** How long the agent had the turn (`turn-clock.ts`); absent where that is not known. */
    durationMs?: number;
    error?: string;

    /**
     * Whether all the agent's own children sent is in what was posted (`children.ts`). Absent where nobody can say: the turn
     * was not ended by its session. The counts of a turn's children are kept only for `whole`.
     */
    helperEvents?: "lost" | "whole";
    kind: "turn_end";
    reason: "cancelled" | "failed" | "finished" | "interrupted";
    /** Of a run nobody was there for: what the person's rules let it change, in numbers. */
    run?: RunCounts;

    /**
     * Why the agent stopped without a whole answer, as the protocol names it. A field and not a reason of its own, so a backend that does not know it drops it
     * and records the end as before.
     */
    stop?: OriginRefusal | ReportedStop | typeof NOT_SENT;
    summary?: TurnSummary;

    /**
     * Set beside `reason: "failed"` when the agent's account is out of quota. A field and not a reason of its own, so a backend that
     * does not know it drops it and still records the failure.
     */
    usageLimit?: UsageLimit;
}

/** How a terminal's command ended: its exit code, or the signal that ended it. */
export interface TerminalExit {
    code?: number;
    signal?: string;
}

/** A tool call as the session reports it. */
export interface ToolReport {
    exit?: TerminalExit;
    /** Beside `exit`: the terminal ran what `title` says. */
    exitOfTitle?: boolean;
    id: string;
    kind: string;
    output?: string;
    status: string;
    title: string;
}

/** The turn runs on the person's own model server. Which one stays on this computer: no name, no address. */
export interface LinkedServerEvent {
    kind: "linked_server";
    waiting: boolean;
}

/**
 * The person's words the agent took at a safe point of the turn (protocol 16: only when the signed call asked for the report). `callId` is the signed call that
 * carried them. The backend draws them as a divider where they stand and records on the call that they were applied.
 */
export interface SteerEvent {
    callId: string;
    kind: "steer";
    text: string;
}

/** What became of words added to a turn that did not go into it: they start as the next message, or were dropped. Posted turn-less, by the call's id. */
export interface SteerOutcomeEvent {
    callId: string;
    kind: "steer_outcome";
    outcome: "dropped" | "handed_back";
}

/** The agent's plan for the turn, whole (`plan.ts`): each one replaces the one before. */
export interface PlanEvent {
    entries: PlanEntry[];
    kind: "plan";
}

/**
 * The events of one post, for the wire: a `turn_start` that carries the chat's pending handoff says so once, on the post (`carriesHandoff`), as does one of a
 * turn the agent began itself (`ownTurn`) and one whose prompt was typed in the agent's window (`typed`), and the event itself is what the backend stores. A form question says how long it still waits as of `now`, so one held up by an outage does not promise the whole
 * wait. Never changes the events a channel keeps: the backend drops a repeated slot, whatever it says then.
 */
export const wirePost = (events: HostEvent[], now: number): { carriesHandoff?: true; events: WireEvent[]; ownTurn?: true; typed?: true } => {
    const carriesHandoff = events.some((event) => event.kind === "turn_start" && event.carriesHandoff === true);
    const isOwnTurn = events.some((event) => event.kind === "turn_start" && event.own === true);
    const isTyped = events.some((event) => event.kind === "turn_start" && event.typed === true);

    return {
        ...(carriesHandoff && { carriesHandoff: true }),
        ...(isOwnTurn && { ownTurn: true }),
        ...(isTyped && { typed: true }),
        events: events.map((event): WireEvent => {
            if (event.kind === "turn_start") {
                return { kind: event.kind, text: event.text };
            }

            if (event.kind !== "question_request") {
                return event;
            }

            const { askedAt, ...request } = event;

            return askedAt === undefined ? request : { ...request, waitLeftMs: Math.min(QUESTION_WAIT_MS, Math.max(0, QUESTION_WAIT_MS - (now - askedAt))) };
        }),
    };
};

/**
 * Whether file checkpoints are recorded for coding turns and their states posted (`checkpoint` events). The one switch: turn it off BEFORE any
 * rollback of the backend's ingest receivers, because a receiver that predates the event refuses a whole post that carries one. Off, no turn is
 * recorded and no event is posted, and a restore is refused `not_enabled`: files nothing records around would be put back beside live turns.
 */
export const CHECKPOINT_POSTING = true;

/** What the backend is told about the prompt a turn starts with, beside its words. */
export interface TurnMarks {
    /** The chat's pending handoff went in front of it (`ForkHoldReserved.pendingHandoff`). */
    carriesHandoff?: boolean;
    /** The person typed it in the agent's window on this computer. */
    typed?: boolean;
}

export type HostEvent =
    | CheckpointEvent
    | LinkedServerEvent
    | MediaEvent
    | PlanEvent
    | PermissionRequestEvent
    | QuestionRefusedEvent
    | QuestionRequestEvent
    | QuestionResolvedEvent
    | SteerEvent
    | (HostSessionInfo & { kind: "session_open" })
    | TurnEndEvent
    | { durationMs?: number; kind: "child_end"; spawnId: string; status: "cancelled" | "completed" | "failed"; text?: string }
    | { id: string; kind: "child_tool"; spawnId: string; status: string; title: string; toolKind: string }
    | { field: "reasoning" | "text"; kind: "child_text"; spawnId: string; text: string }
    | { exit?: TerminalExit; exitOfTitle?: boolean; id: string; kind: "tool_output"; output: string }
    | { id: string; kind: "tool"; status: string; title: string; toolKind: string }
    | { byRule?: true; kind: "permission_resolved"; outcome: PermissionOutcomeKind; requestId: string }
    | (TurnMarks & { kind: "turn_start"; own?: boolean; text: string })
    | { kind: "reasoning" | "text"; text: string };

/** An event as it is posted. */
type WireEvent = HostEvent | (QuestionRequestEvent & { waitLeftMs: number });

export interface HostSessionInfo {
    agentKey: string;
    agentLabel: string;
    /** What the agent advertised at the handshake (`capabilities.ts`). */
    capabilities?: CapabilityReport;
    folderId: string;
    folderLabel: string;
    /** For a session the backend started as a fork of another (`forkSessionId`): whether the agent forked it, and why not. */
    fork?: { forked: boolean; reason?: "fork_failed" | "fork_unsupported" };
    /** The agent's own id for the session, so an import finds it and a later reattach can use it. */
    nativeSessionId?: string;
    /** For a session the backend started with a saved session id (harness switch S4): whether the agent loaded it, and why not. */
    reattach?: { loaded: boolean; reason?: "load_failed" | "load_unsupported" };
    /** The agent works without the project's own settings (`without-project.ts`), and the chat says so. */
    withoutProject?: true;
    /** The branch of the worktree this session works in (never a path), posted with `session_open` so the backend can show it. Absent when the session works in the approved folder itself. */
    worktreeBranch?: string;
    /** Set when the session works in a worktree of the folder: the folder's own path is then the worktree's, for what is read from the disk. Stays on this computer: `capSessionInfo` does not post it. */
    worktreeId?: string;
}

/**
 * What the backend answers before a prompt typed on this computer reaches an agent: `held` while a fork of the session's chat is still
 * being copied, `clear` when none is (or there is no backend chat to fork), `unreachable` when it could not be asked. Only `clear` sends.
 */
export type ForkHold = "clear" | "held" | "unreachable";

/**
 * A `clear` answer that reserved the session's chat against a fork (the backend's `reservationId`): the prompt may go, and `release` gives the
 * reservation back once it has been handed to the agent or refused. It never throws and the backend lets a lapsed one go on its own, so a call
 * that is lost only holds a fork up until its lease ends.
 */
export interface ForkHoldReserved {
    hold: "clear";

    /**
     * The handoff the chat's agent has not been sent yet (a fork that fell back to a new chat, a switch): the backend's send path is the only
     * reader of it, so a prompt typed here puts `text` in front of itself and says so in its `turn_start` (`carriesHandoff`), which is what ends
     * the backend's wait. Absent: nothing is owed, send the prompt as it is. `keyWords`: it holds words an API key wrote, which Codex does not get.
     */
    pendingHandoff?: { keyWords?: boolean; text: string };
    release: () => Promise<void>;

    /**
     * Extends the reservation's lease while the prompt's turn start is still being posted. `refused` is the backend's word that it is no longer live
     * (released, lapsed), which ends the renewals; `unreachable` is no word, and the next tick tries again. Never throws. Absent: nothing to extend.
     */
    renew?: () => Promise<ForkRenewal>;
}

/** What the backend answered to a renewal of a reservation ({@link ForkHoldReserved.renew}). */
export type ForkRenewal = "refused" | "renewed" | "unreachable";

/**
 * How a session ended here. `closed`: the person or the app ended it on purpose, and its chat stays ended. `agent_ended`: the agent exited, or gave its session
 * up, by itself, or the person ended it to free what it used and keeps the chat (`AgentSession.rest`); a system that shuts down stops the agents before the app,
 * so of an exit nobody can say that the person wanted it. `stop_unanswered`: it was ended
 * because it did not answer a Stop.
 */
export type SessionEnd = "agent_ended" | "closed" | "stop_unanswered";

/** What a close post may name (`backend/lunora/acp/validators.ts#vStoppedBy`): the causes the backend lets a chat go on from. */
export type CloseReason = "app_stopped" | "stop_unanswered";

/** What the end of a turn says beside its reason and its error. */
export interface TurnEndDetails {
    /** Beside the refusal `agent_mode`: the name of the mode the person is to choose. */
    askingMode?: string;
    /** How long the agent had the turn (`turn-clock.ts`); absent where that is not known, and of a turn it never got. */
    durationMs?: number;
    /** The agent never got the prompt: it was dropped, stopped or refused while it waited here. Said only when it is certain. */
    neverSent?: boolean;
    /** Why a prompt of an API key's never reached the agent. */
    originRefusal?: OriginRefusal;
    /** For `usage_limit`: when the agent said its account can run again, epoch ms. */
    resetAt?: number;
    /** Of a run nobody was there for: what the person's rules let it change, in numbers. */
    run?: RunCounts;
    summary?: TurnSummary;
}

/** What an `AgentSession` tells whoever persists its turns. Every method returns at once and never throws. */
export interface SessionObserver {
    /** The folder's files were recorded before a turn's prompt went to the agent, or after the turn ended. Posted apart from the turn's output (`turn-channel.ts`). */
    checkpoint?: (sessionId: string, turnId: string, event: CheckpointEvent) => void;
    /** One of the agent's own children said or did something (`children.ts`): `spawnId` is the tool call that started it. */
    child?: (sessionId: string, turnId: string, spawnId: string, event: ChildEvent) => void;
    /** The turn's own children are closed, before its end is told: whether all they sent was handed over. */
    childrenClosed?: (sessionId: string, turnId: string, isWhole: boolean) => void;
    /** Asks whether a prompt typed on this computer may go to the session now (`HostPoster.forkHold`). Absent: nothing to ask, so it may. */
    forkHold?: (sessionId: string) => Promise<ForkHold | ForkHoldReserved>;
    /** The turn runs on a model server the person linked the agent to; `isWaiting` while it waits for that server. Said at least once per such turn. */
    linkedServer?: (sessionId: string, turnId: string, isWaiting: boolean) => void;
    /** The agent began a turn itself, between two prompts (`own-turn.ts`): told in place of `turnStarted`. */
    ownTurnStarted?: (sessionId: string, turnId: string) => void;

    permissionRequested: (sessionId: string, turnId: string, request: PermissionRequestEvent) => void;
    permissionResolved: (sessionId: string, turnId: string, requestId: string, outcome: PermissionOutcomeKind) => void;
    /** A rule of the person's answered a request: nobody was asked, so no `permissionRequested` came before it. Not told what it was about. */
    permissionRuled?: (sessionId: string, turnId: string) => void;
    /** The agent's plan for the turn changed; `entries` is the whole list, already scrubbed and cut (`plan.ts`). */
    plan?: (sessionId: string, turnId: string, entries: PlanEntry[]) => void;
    /** The host answered a form of the agent's itself (it asks for a secret, or cannot be posed): posted once, and it opens no pause. */
    questionRefused?: (sessionId: string, turnId: string, event: QuestionRefusedEvent) => void;
    /** The agent asked the person a form question: it opens a pause on the backend until `questionResolved` closes it. */
    questionRequested?: (sessionId: string, turnId: string, event: QuestionRequestEvent) => void;
    questionResolved?: (sessionId: string, turnId: string, event: QuestionResolvedEvent) => void;
    /** The local session is over. */
    sessionEnded: (sessionId: string, end: SessionEnd) => void;
    /** The agent still loads its saved session, told again and again until it has: a session the backend started is ended there when it hears nothing of it. */
    sessionLoading?: (sessionId: string) => void;
    /** `threadId` is known when the backend started the session (`acp_start`); otherwise opening it makes the thread. */
    sessionOpened: (sessionId: string, info: HostSessionInfo, threadId?: string) => void;
    /** The agent reported something about itself outside a turn (its usage now, or its advertised commands). Coalesced by the poster. */
    sessionState?: (sessionId: string, patch: SessionStatePatch) => void;
    /** The words of a steer the agent took, at this turn's next safe point (`steer`): told only for a call that asked for the report. */
    steerApplied?: (sessionId: string, turnId: string, callId: string, words: string) => void;
    /** Words of a steer that did not go into the turn: they start as the next message (`handed_back`) or were dropped. Turn-less. */
    steerOutcome?: (sessionId: string, callId: string, outcome: SteerOutcomeEvent["outcome"]) => void;
    text: (sessionId: string, turnId: string, delta: string) => void;
    thought: (sessionId: string, turnId: string, delta: string) => void;
    /** `output` is the tail of what the call printed, masked and cut (`tool-output.ts`); `exit` is set once its terminal has exited. */
    tool: (sessionId: string, turnId: string, tool: ToolReport) => void;
    turnEnded: (sessionId: string, turnId: string, reason: StopReason | "failed", error?: string, details?: TurnEndDetails) => void;
    /** A prompt the backend queued (`acp_send`) is in this computer's hands, running or waiting its turn: the turn is `received`. */
    turnReceived?: (sessionId: string, turnId: string, user: string) => void;
    turnStarted: (sessionId: string, turnId: string, user: string, marks?: TurnMarks) => void;

    /**
     * Resolves once the backend has recorded the start of this turn (the post that carries `turn_start` was acknowledged), or once that post
     * will not be made or was given up on (a refused post, a turn already over, a session that is not posted). Never rejects. A prompt typed on
     * this computer keeps its fork reservation until then (`AcpManager.sendLocal`). Absent: nothing is posted, so there is nothing to wait for.
     */
    turnStartPosted?: (turnId: string) => Promise<void>;
}

// The backend's limits on what one event may carry (`backend/lunora/acp/validators.ts`). A post with one field past
// them is refused whole, so the host cuts to them first.
const MAX_PROMPT_CHARS = 100_000;
const MAX_OPTIONS = 16;
const MAX_COMMAND_CHARS = 10_000;
const MAX_PLAN_CHARS = 40_000;
const MAX_TARGET_CHARS = 2000;
const MAX_TOOL_KIND_CHARS = 64;

/** The most UTF-8 bytes of an agent's own session id the core accepts in a start (`acp_call.rs#NATIVE_ID_MAX`); a JS length counts code units. */
const MAX_NATIVE_ID_BYTES = 256;

/** A session's labels, cut to what the backend takes. */
export const capSessionInfo = (info: HostSessionInfo): HostSessionInfo => {
    return {
        agentKey: info.agentKey.slice(0, 128),
        agentLabel: info.agentLabel.slice(0, 200),
        folderId: info.folderId.slice(0, 128),
        folderLabel: info.folderLabel.slice(0, 200),
        ...(info.capabilities !== undefined && { capabilities: info.capabilities }),
        ...(info.nativeSessionId !== undefined &&
            info.nativeSessionId !== "" &&
            Buffer.byteLength(info.nativeSessionId) <= MAX_NATIVE_ID_BYTES && { nativeSessionId: info.nativeSessionId }),
        ...(info.fork !== undefined && { fork: { forked: info.fork.forked, ...(info.fork.reason !== undefined && { reason: info.fork.reason }) } }),
        ...(info.reattach !== undefined && {
            reattach: { loaded: info.reattach.loaded, ...(info.reattach.reason !== undefined && { reason: info.reattach.reason }) },
        }),
        ...(info.withoutProject === true && { withoutProject: true }),
    };
};

/** The longest branch name the backend keeps (`WORKTREE_BRANCH_MAX`); the core accepts no longer one. */
const MAX_BRANCH_BYTES = 100;

/** What `session_open` carries: the session's labels, and the branch of the worktree it works in when it has one. */
export type SessionOpenInfo = HostSessionInfo & { worktree?: { branch: string } };

/**
 * `session_open`'s fields: {@link capSessionInfo}, and the worktree's branch only (never its id or path, which stay on this computer). A branch the
 * backend would refuse is left out, so the open is not refused whole; the backend then records a session that did not use a worktree.
 */
export const sessionOpenInfo = (info: HostSessionInfo): SessionOpenInfo => {
    const branch = info.worktreeBranch;

    return {
        ...capSessionInfo(info),
        ...(branch !== undefined && branch !== "" && Buffer.byteLength(branch) <= MAX_BRANCH_BYTES && { worktree: { branch } }),
    };
};

/**
 * A permission request, cut to what the backend takes and, by its plan, to one post. `command` and `target` may carry paths; the user chose to
 * show them (plan §4.4).
 */
export const capPermissionRequest = (request: PermissionRequestEvent): PermissionRequestEvent => {
    const cut = (request.command?.length ?? 0) > MAX_COMMAND_CHARS || (request.target?.length ?? 0) > MAX_TARGET_CHARS;
    const capped: PermissionRequestEvent = {
        complete: request.complete !== false && !cut,
        kind: "permission_request",
        options: request.options.slice(0, MAX_OPTIONS).map((option) => {
            return { kind: option.kind.slice(0, 64), name: cutWhole(option.name, 200), optionId: option.optionId.slice(0, 128) };
        }),
        requestId: capRequestId(request.requestId),
        tool: cutWhole(request.tool, 500),
        ...(request.folder !== undefined && { folder: cutWhole(request.folder, 500) }),
        ...(request.command !== undefined && { command: cutWhole(request.command, MAX_COMMAND_CHARS) }),
        ...(request.target !== undefined && { target: cutWhole(request.target, MAX_TARGET_CHARS) }),
        ...(request.toolKind !== undefined && { toolKind: cutWhole(request.toolKind, MAX_TOOL_KIND_CHARS) }),
    };

    if (request.plan === undefined) {
        return capped;
    }

    const plan = cutToWire(request.plan, MAX_PLAN_CHARS, (text) => {
        return { ...capped, plan: text };
    });

    return { ...capped, complete: capped.complete === true && plan.length === request.plan.length, plan };
};

export const capRequestId = (requestId: string): string => requestId.slice(0, 128);

// The caps of a question's events: the request is made by `mapForm` (`question.ts`), which already cuts every text to the backend's limits (in UTF-16
// units) and keeps the fields and choices within their counts, so only the answers, which the person types, are cut here.

/** Whether the question's event is one post on its own (the first event of a batch is always taken, so it must fit). */
export const questionFitsOnePost = (event: QuestionRequestEvent): boolean => wireBytes(event) <= MAX_EVENT_BYTES;

const resolvedOf = (event: QuestionResolvedEvent, textLimit: number): QuestionResolvedEvent => {
    return {
        kind: "question_resolved",
        outcome: event.outcome,
        requestId: capRequestId(event.requestId),
        ...(event.outcome === "answered" &&
            event.answers !== undefined && {
                answers: event.answers.slice(0, QUESTION_LIMITS.fields).map((answer) => {
                    return { id: answer.id.slice(0, 3), value: typeof answer.value === "string" ? cutText(answer.value, textLimit) : answer.value };
                }),
            }),
    };
};

/**
 * How a question ended, cut to what the backend takes and to one post: ten answers of 4,000 UTF-16 units can come to more bytes than a post holds
 * (a line break is two, and escaped twice four), so the texts are cut together until the event fits. Only the backend's record is cut; the agent
 * was given the whole answer.
 */
export const capQuestionResolved = (event: QuestionResolvedEvent): QuestionResolvedEvent => {
    let limit: number = QUESTION_LIMITS.textAnswer;
    let capped = resolvedOf(event, limit);

    while (wireBytes(capped) > MAX_EVENT_BYTES && limit > 1) {
        limit = Math.floor(limit * 0.8);
        capped = resolvedOf(event, limit);
    }

    return capped;
};

export const capQuestionRefused = (event: QuestionRefusedEvent): QuestionRefusedEvent => {
    return {
        kind: "question_refused",
        message: cutText(event.message, QUESTION_LIMITS.message),
        reason: event.reason,
        ...(event.labels !== undefined &&
            event.labels.length > 0 && { labels: event.labels.slice(0, QUESTION_LIMITS.fields).map((label) => cutText(label, QUESTION_LIMITS.label)) }),
    };
};

/** An exit status the backend takes: a whole exit code, a signal name of at most 32 characters. */
export const capExit = (exit: TerminalExit): TerminalExit => {
    return {
        ...exit.code !== undefined && Number.isSafeInteger(exit.code) && { code: exit.code },
        ...exit.signal !== undefined && { signal: exit.signal.slice(0, 32) },
    };
};

/**
 * What an event adds to the body of a post, in UTF-8 bytes: the payload is JSON inside a JSON string, so quotes
 * and backslashes are escaped twice, and a CJK character is three bytes. The backend caps the body, not the characters.
 */
export const wireBytes = (event: object): number => Buffer.byteLength(JSON.stringify(JSON.stringify(event)));

/** The largest single event a batch may start with; a batch's first event is always taken, so it must fit alone. */
const MAX_EVENT_BYTES = 150_000;

/** `text` cut to `limit` characters and, for any script, until the event `make` builds from it fits in one post. */
const cutToWire = (text: string, limit: number, make: (cut: string) => object): string => {
    let cut = text.slice(0, limit);

    while (cut !== "" && wireBytes(make(cut)) > MAX_EVENT_BYTES) {
        cut = cut.slice(0, Math.floor(cut.length * 0.8));
    }

    return cut;
};

const LIMIT_STOPS: ReadonlySet<StopReason | "failed"> = new Set(["failed", "max_tokens", "max_turn_requests", "usage_limit"]);

/** The user's prompt as the first event of a turn: within the backend's character cap and, for any script, within one post. */
export const capPrompt = (text: string): string =>
    cutToWire(text, MAX_PROMPT_CHARS, (cut) => {
        return { kind: "turn_start", text: cut };
    });

/** What the backend takes of a child's completion text; the child's streamed text is kept whole, in pieces. */
const MAX_CHILD_END_CHARS = 30_000;
/** The longest piece of a child's streamed text in one event, as for the agent's own (`turn-channel.ts`). */
const MAX_CHILD_PIECE = 16_000;

/** A child's event as the events the backend takes: streamed text in pieces, every field cut to its limit. */
export const childHostEvents = (spawnId: string, event: ChildEvent): HostEvent[] => {
    const id = spawnId.slice(0, 128);

    if (event.kind === "text" || event.kind === "reasoning") {
        const pieces: HostEvent[] = [];

        for (let start = 0; start < event.text.length; start += MAX_CHILD_PIECE) {
            pieces.push({ field: event.kind, kind: "child_text", spawnId: id, text: event.text.slice(start, start + MAX_CHILD_PIECE) });
        }

        return pieces;
    }

    // No words, only that the child was heard after its end: an older backend takes it as empty text.
    if (event.kind === "resumed") {
        return [{ field: "text", kind: "child_text", spawnId: id, text: "" }];
    }

    if (event.kind === "tool") {
        return [
            {
                id: event.id.slice(0, 128),
                kind: "child_tool",
                spawnId: id,
                status: event.status,
                title: event.title.slice(0, 500),
                toolKind: event.toolKind.slice(0, 64),
            },
        ];
    }

    const timed = event.durationMs === undefined ? {} : { durationMs: event.durationMs };
    const text =
        event.text === undefined
            ? undefined
            : cutToWire(event.text, MAX_CHILD_END_CHARS, (cut) => {
                  return { kind: "child_end", spawnId: id, status: event.status, text: cut, ...timed };
              });

    return [{ kind: "child_end", spawnId: id, status: event.status, ...timed, ...(text !== undefined && text !== "" && { text }) }];
};

/** The files a turn may list, and the paths in them (`backend/lunora/acp/validators.ts`). */
export const MAX_SUMMARY_FILES = 200;
export const MAX_SUMMARY_PATH_CHARS = 1024;
/** The backend's cap on a patch, in characters; the host keeps a smaller one (`changes.ts`). */
const MAX_BACKEND_PATCH_CHARS = 256 * 1024;

const DRIVE_PATH = /^[A-Za-z]:/u;
const SEPARATOR = /[/\\]/u;

/**
 * A path the backend accepts in a summary: `isFolderRelativePath` and the length bounds of `backend/lunora/acp`. One
 * entry the backend refuses refuses the whole post, so it is checked here, on the text that is actually sent.
 */
export const isSummaryPath = (value: string): boolean =>
    value.length > 0 &&
    value.length <= MAX_SUMMARY_PATH_CHARS &&
    !value.startsWith("/") &&
    !value.startsWith("\\") &&
    !DRIVE_PATH.test(value) &&
    [...value].every((char) => (char.codePointAt(0) ?? 0) > 0x1f) &&
    !value.split(SEPARATOR).includes("..");

const isCount = (value: number): boolean => Number.isSafeInteger(value) && value >= 0;

/** Only what the backend takes: an entry it would refuse is left out, so it cannot cost the turn its end. */
const sendableSummary = (summary: TurnSummary): TurnSummary => {
    const files = summary.files.filter((file) => isSummaryPath(file.path) && isCount(file.added) && isCount(file.removed)).slice(0, MAX_SUMMARY_FILES);
    const { patch } = summary;
    const keep = typeof patch !== "string" || patch.length <= MAX_BACKEND_PATCH_CHARS;

    return { files, ...(patch !== undefined && { patch: keep ? patch : { tooLarge: true as const } }) };
};

/**
 * The end of a turn with its summary, held to what one post can carry. The backend allows a 256 KiB patch, but a post
 * is capped at 256 KiB whole and this event must fit one post alone, escaped twice, so the patch gives way first
 * (`{ tooLarge: true }`, the file list and counts stay) and only then the tail of the file list.
 */
export const turnEndEvent = (
    reason: TurnEndEvent["reason"],
    error?: string,
    { askingMode, dropped, durationMs, helperEvents, stop, summary, usageLimit }: Pick<TurnEndEvent, "askingMode" | "dropped" | "durationMs" | "helperEvents" | "stop" | "summary" | "usageLimit"> = {},
): TurnEndEvent => {
    const base: TurnEndEvent = {
        kind: "turn_end",
        reason,
        ...(error !== undefined && { error: error.slice(0, 1000) }),
        ...(askingMode !== undefined && { askingMode }),
        ...(dropped === true && { dropped }),
        ...(durationMs !== undefined && { durationMs }),
        ...(helperEvents !== undefined && { helperEvents }),
        ...(stop !== undefined && { stop }),
        ...(usageLimit !== undefined && { usageLimit }),
    };

    const sendable = summary === undefined ? undefined : sendableSummary(summary);

    if (sendable === undefined || sendable.files.length === 0) {
        return base;
    }

    let { files, patch } = sendable;
    const fits = (): boolean => wireBytes({ ...base, summary: { files, ...(patch !== undefined && { patch }) } }) <= MAX_EVENT_BYTES;

    if (typeof patch === "string" && !fits()) {
        patch = { tooLarge: true };
    }

    // The mark is of hunks in the patch: none is sent with no patch.
    if (typeof patch !== "string") {
        files = files.map(({ added, path, removed }) => {
            return { added, path, removed };
        });
    }

    while (!fits() && files.length > 1) {
        files = files.slice(0, Math.ceil(files.length / 2));
    }

    return { ...base, summary: { files, ...(patch !== undefined && { patch }) } };
};

/** How a stop reason is told to the backend. */
export const endReasonOf = (reason: StopReason | "failed"): "cancelled" | "failed" | "finished" => {
    if (reason === "cancelled") {
        return "cancelled";
    }

    // An agent that stopped at a limit did not finish the turn: it is told as a failure (a usage limit also carries `usageLimit`).
    return LIMIT_STOPS.has(reason) ? "failed" : "finished";
};

const REPORTED_STOPS: ReadonlyArray<ReportedStop> = ["max_tokens", "max_turn_requests", "refusal"];

/** What the backend is told of a turn whose prompt its agent never got ({@link TurnEndDetails.neverSent}); it matches the word (`NOT_SENT` in `backend/lunora/acp/lib/host-stop.ts`). */
export const NOT_SENT = "not_sent";

/** The stop reason the backend is told beside {@link endReasonOf}, or undefined for an end that needs no reason. */
export const reportedStopOf = (reason: StopReason | "failed"): ReportedStop | undefined => REPORTED_STOPS.find((stop) => stop === reason);

/** What one post came to: the backend's next `seq`, a request to resend from there, a refusal, or a reason to try again. */
export type PostResult =
    | { kind: "gap"; next: number }
    /** `stopped`: a turn's post found it ended by a Stop on the Neore side, not by the reaper. */
    | { ended: boolean; existing?: boolean; kind: "ok"; next: number; stopped?: boolean; threadId?: string }
    | { kind: "refused" }
    | { kind: "retry" };

const BACKOFF_START_MS = 1000;
const BACKOFF_MAX_MS = 30_000;

/** Exponential from one second to thirty, with jitter (half to full), so hosts that failed together do not retry together. */
export const jitteredBackoff = (attempts: number, random: () => number): number =>
    Math.min(BACKOFF_MAX_MS, BACKOFF_START_MS * 2 ** Math.min(attempts, 10)) * (0.5 + random() * 0.5);
