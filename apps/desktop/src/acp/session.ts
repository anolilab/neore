/**
 * One agent process, one ACP session, and the turns in it.
 *
 * A turn is a `session/prompt` request. **Its response is the only end of a turn.** Updates (text, tool
 * calls) are applied to whichever turn they belong to and never change whether the session is busy, so a
 * status that looks final cannot start the next prompt early, and a late update after the response cannot
 * flip an idle session back to busy.
 *
 * A prompt sent while a turn runs is queued (bounded), never dropped and never sent in parallel. A cancel
 * drops the queue, tells the agent, ends every open tool call as cancelled on our side (ACP has no such
 * status) and, if the agent still has not answered after a grace period, ends the process.
 */
import { randomUUID } from "node:crypto";

import type { CreateElicitationResponse, McpServer } from "@agentclientprotocol/sdk";
import type { CapabilityReport } from "@neore/ai/capabilities";
import { capabilityOf, isAvailable } from "@neore/ai/capabilities";
import { isContinuePrompt } from "@neore/ai/utils";

import type { SessionLink } from "../inference/session-link";
import type { RawOptions } from "./agent-options";
import { configOptionsOf, idOf, isOffered, optionsOf, resolveOptions, withCurrentMode, withOptionValue } from "./agent-options";
import { availableCommandsOf, usageOf } from "./agent-state";
import type { Change } from "./as-written";
import { AsWritten } from "./as-written";
import { modeChoiceOf } from "./asking-mode";
import { reportFromHandshake, withCheckpointCapabilities, withOptionCapabilities } from "./capabilities";
import type { RecordedReader } from "./changes";
import { TurnChanges } from "./changes";
import type { CheckpointEvent } from "./checkpoints/types";
import { childEventOf, childParentOf, completionText, contentText, isRecord, text, toolIdOf } from "./child-updates";
import type { ChildEvent } from "./children";
import { ChildLedger } from "./children";
import type { ConnectedServers, ServerCallAnswer, ServerCallQuestion } from "./connected-servers";
import type { EstimateSource, TurnTokens } from "./cost-estimate";
import { turnTokensOf } from "./cost-estimate";
import type { AgentOption, AgentUsage, QuestionResolvedEvent, SessionEnd, TerminalExit, TurnSummary } from "./host-events";
import { questionFitsOnePost } from "./host-events";
import type { HostSessionInfo, SessionObserver } from "./ingest";
import { JsonRpcConnection } from "./jsonrpc";
import { KnownCalls } from "./known-calls";
import { LoadWatch } from "./load-watch";
import { OriginGuard } from "./origin-guard";
import type { OriginKind, OriginPrompt, RunEvent } from "./origin-prompts";
import type { OwnTurnTimes } from "./own-turn";
import { isAct, isChunk, MAX_HELD_ACTS, MAX_KEPT_OWN_TURNS, MAX_OWN_TURN_MS, OWN_TURN_TIMES, quietMs } from "./own-turn";
import type { PermissionGate, PermissionOutcome } from "./permission";
import { describePermission, offeredOptions, remoteOptions } from "./permission";
import { planOf } from "./plan";
import type { AgentProcess } from "./process";
import type { ProcessRow } from "./processes";
import { isProcessId, readProcessList, readStoppedProcess } from "./processes";
import type { Handshake } from "./protocol";
import { AgentVersionError, forkSession, initialize, loadSession, METHOD, openNewSession, promptParams, resumeSession, setConfigOption, setMode, setSessionTitle } from "./protocol";
import type { QuestionGate } from "./question";
import { cutText, mapForm } from "./question";
import type { QuotaPool } from "./quota";
import { quotaPoolsOf } from "./quota";
import { INTERNAL_ERROR, INVALID_PARAMS, METHOD_NOT_FOUND, REQUEST_CANCELLED, RpcError, sessionGone } from "./rpc-error";
import { RunTurn } from "./run-turn";
import { modelChangeNotice, ModelUnavailableError } from "./saved-model";
import { AgentSignedOutError } from "./signed-out";
import type { StartModel } from "./start-model";
import { StartModelError } from "./start-model";
import { StartModelTaker } from "./start-model-taker";
import type { TerminalExitStatus, TerminalHost } from "./terminals";
import { createRequestOf, MAX_SESSION_TERMINALS, SessionTerminals } from "./terminals";
import { cutTerminal, outputTail, terminalIdOf, toolTextOf } from "./tool-output";
import { Turn } from "./turn";
import type { SessionSnapshot, SessionStatus, SessionSummary, StopReason, ToolState, ToolStatus } from "./types";
import type { UnacceptedStanding } from "./untrusted-project";
import { isUntrustedProject, ProjectNotAcceptedError, UNTRUSTED_FOR_CHAT } from "./untrusted-project";
import { usageLimitOf } from "./usage-limit";
import type { WebSearchOff } from "./web-search-off";
import { isCodex, SESSION_TITLE } from "./web-search-off";
import { withTimeout } from "./with-timeout";
import type { WithoutProject } from "./without-project";
import { WITHOUT_PROJECT_NOTE } from "./without-project";

/** Prompts waiting behind a running turn. A full queue refuses the next one; it never drops one silently. */
const MAX_QUEUED_PROMPTS = 8;
/** What the backend is told of a prompt it queued that the usage limit kept from running. */
const NOT_SENT_AT_LIMIT = "Not sent: the agent reached its usage limit.";
/** What the backend is told of a prompt it queued behind a turn that failed. */
const NOT_SENT_AFTER_FAILURE = "Not sent: the message before it failed.";
const MAX_PROMPT_LENGTH = 100_000;

/** The longest command the core shows whole (`MAX_TEXT * 4` in `device-core/src/acp_permission.rs`). */
const MAX_SHOWN_INPUT_BYTES = 4000;
/** After a cancel, how long the agent has to answer its prompt before the process is ended. */
const DEFAULT_CANCEL_GRACE_MS = 5000;

/**
 * After a cancelled turn, how long the next queued prompt waits. An update carries no turn id, so output an agent
 * flushes after answering the cancelled prompt would otherwise land in the next turn; in this window it stays with
 * the cancelled one.
 */
const DEFAULT_CANCEL_SETTLE_MS = 500;

const sleep = (ms: number): Promise<void> =>
    new Promise((resolve) => {
        setTimeout(resolve, ms);
    });

/** After the agent's output closes, how long to wait for its exit status so the error can say why. */
const EXIT_WAIT_MS = 500;

/** After a cancel answered, how long a turn waits for the commands the cancel killed to report how they ended. */
const KILLED_TERMINAL_WAIT_MS = 2000;

/** How a terminal ended, as the tool event carries it. */
const exitReport = (exit: TerminalExitStatus): TerminalExit => {
    return { ...(exit.exitCode !== null && { code: exit.exitCode }), ...(exit.signal !== null && { signal: exit.signal }) };
};

/** One request the agent sent: the id it gave it, and the signal that it withdrew it (`$/cancel_request`) before it was answered. */
interface AgentRequest {
    agentRequestId: number | string;
    withdrawn: AbortSignal;
}

/** A call this host ended itself; whatever the agent sends later does not change it. */
const isFinal = (tool: ToolState): boolean => tool.status === "cancelled" || tool.status === "declined";

const TOOL_STATUSES = new Set<ToolStatus>(["completed", "failed", "in_progress", "pending"]);
const STOP_REASONS = new Set<StopReason>(["cancelled", "end_turn", "max_tokens", "max_turn_requests", "refusal"]);

/**
 * A prompt answered `end_turn` that says in `_meta` that it did not get its answer (Neore's own agent: the model refused its key, was
 * busy past its retries, ...). An error answer would end the session and the conversation with it, so this keeps the session and ends
 * only the turn, as failed. The reason is a short code, and what the backend is told is the app's own sentence about it, never the agent's.
 */
export const TURN_FAILED_META = "neore/turnFailed";
const FAILURE_CODE = /^[a-z_]{1,32}$/u;

/** How a child the turn spawned and never heard from ends with the turn. */
const childEndOf = (reason: StopReason, cancelRequested: boolean): "cancelled" | "completed" | "failed" => {
    if (reason === "cancelled" || cancelRequested) {
        return "cancelled";
    }

    return reason === "failed" || reason === "usage_limit" ? "failed" : "completed";
};

/** The words of a turn the model could not answer, with the agent's own reason code in brackets: `turnFailureCode` reads the code back out of them. */
const turnFailureSentence = (code: string): string => `the agent's model did not answer (${code})`;

/** The agent's own reason code of a turn it ended without its answer (a failure it names, or its loop guard), `undefined` for a turn it answered. */
const turnFailureReason = (response: unknown): string | undefined => {
    // eslint-disable-next-line no-underscore-dangle -- `_meta` is the protocol's own extension field
    const meta = isRecord(response) && isRecord(response._meta) ? response._meta[TURN_FAILED_META] : undefined;

    if (!isRecord(meta)) {
        return undefined;
    }

    return typeof meta.reason === "string" && FAILURE_CODE.test(meta.reason) ? meta.reason : "failed";
};

export const turnFailureOf = (response: unknown): string | undefined => {
    const reason = turnFailureReason(response);

    return reason === undefined ? undefined : turnFailureSentence(reason);
};

const FAILURE_SENTENCE = /^the agent's model did not answer \(([a-z_]{1,32})\)$/u;

/** The reason code inside a sentence `turnFailureOf` made, or `undefined` for any other text. */
export const turnFailureCode = (sentence: string | undefined): string | undefined => (sentence === undefined ? undefined : FAILURE_SENTENCE.exec(sentence)?.[1]);

/** How the backend is told a request ended: an allow option, a reject option, or neither. */
const resolutionOf = (params: Record<string, unknown>, outcome: PermissionOutcome): "allowed" | "cancelled" | "declined" => {
    if (outcome.outcome === "cancelled") {
        return "cancelled";
    }

    const option = offeredOptions(params).find((candidate) => candidate.optionId === outcome.optionId);

    return option?.kind.startsWith("allow") === true ? "allowed" : "declined";
};

/** What a session that may hold account guidance fails to start with, whatever the agent's own error said. */
const STARTUP_FAILED = "the agent could not start the session";

/** What a prompt fails with once its session has been given account guidance, whatever the agent's own error said. */
const GUIDED_PROMPT_FAILED = "the agent did not take the prompt";

/** How a session ends, and its running turn fails, when the kernel killed its agent for lack of memory (`AgentExit.outOfMemory`). */
export const OUT_OF_MEMORY = "the agent was ended because it ran out of memory";

/** How many stopped turn ids a session remembers, so words added to one of them are still dropped. */
const MAX_STOPPED_TURNS = 16;
/** What a failed message into a running turn says where the agent holds guidance: the agent's own words could quote it. */
const STEER_FAILED = "the agent did not take the message";
const FOLDER_BEING_MOVED = "this thread is being moved, so the message was not sent";

export type SendResult = { position: number; status: "queued" } | { status: "started" };

/** What became of words sent into a running turn ({@link AgentSession.steer}). */
export type SteerResult = SendResult | { status: "applied" } | { status: "dropped" } | { status: "handed_back" } | { status: "lost" };

/** How {@link AgentSession.steer} is told to judge and answer. */
interface SteerOptions {
    /** The turn the words are for (the signed call names it): when another runs now, the words are not steered into it. */
    expectTurnId?: string;
    /** Answer `handed_back` for words that cannot be taken, instead of sending them as a prompt: the caller sends them. */
    handBack?: boolean;

    /**
     * The signed call that carried the words asked for the report (protocol 16): the words the agent takes are told to the backend as a `steer` event of the turn
     * (it draws them as a divider and records on the call that they were applied), and are not written into the turn's text.
     */
    report?: { callId: string };
}

/**
 * What the backend's signed call says of a prompt, and the agent is told beside it. One type for every layer the prompt passes (the command, the hold
 * for a session that is still opening, the manager, the queue), so a flag added here reaches each of them: {@link sendFlagsOf} names every one.
 */
export interface SendFlags {
    /** It holds text the person did not write, beside what `origin` and `handoff` say (`as-written.ts`). */
    asWritten?: boolean;
    /** The account guidance that rides beside `prompt` for the agent only ({@link AgentSession.send}). */
    context?: string;
    /** The person goes on with work nobody typed, as the backend knows it: the agent gets it only in a mode in which it asks (`origin-guard.ts`). */
    holdToAsking?: boolean;
    /** It is the app's own "Continue", which names nothing: it is taken as the prompt before it was. What else is said of the prompt wins (`as-written.ts`). */
    keepStanding?: boolean;
    /** The prompt brings words an API key wrote, as the backend signs it: Codex does not get it (`origin-guard.ts`). */
    keyWords?: boolean;
}

/** Every flag of {@link SendFlags}: the compiler refuses a flag that is not named here. */
const SEND_FLAG_NAMES: { [Name in keyof SendFlags]-?: true } = { asWritten: true, context: true, holdToAsking: true, keepStanding: true, keyWords: true };

/** The flags of `from` that are set, and nothing else it carries. */
export const sendFlagsOf = (from: SendFlags): SendFlags => {
    const flags: Record<string, unknown> = {};

    for (const name of Object.keys(SEND_FLAG_NAMES) as (keyof SendFlags)[]) {
        if (from[name] !== undefined) {
            flags[name] = from[name];
        }
    }

    return flags;
};

/** A prompt as {@link AgentSession.send} takes it, and as it waits behind a running turn. */
interface QueuedPrompt extends SendFlags {
    /** Judges the prompt again right before it runs, once it has waited its turn; throws to refuse it ({@link AgentSession.send}). */
    beforeRun?: () => Promise<void>;
    /** In front of `prompt` for the agent only ({@link AgentSession.send}). */
    handoff?: string;
    /** Called when the queue is dropped (a Stop, or the session failing) while the prompt still waits in it: it never ran, and was not judged. Told why. */
    onDropped?: (reason: StopReason | "failed") => void;
    /** Told which turn the prompt became once it runs, or `undefined` when it was dropped from the queue without running ({@link AgentSession.send}). */
    onTurn?: (turnId: string | undefined) => void;
    /** The API key of the person's that sent it, if one did (`origin-prompts.ts`): said by whoever hands a prompt over, since one without it runs as typed. */
    origin: OriginPrompt | undefined;
    prompt: string;
    /** Set when the backend queued it (`acp_send`). */
    turnId?: string;
    /** The person typed it in the agent's window on this computer. */
    typed?: boolean;
}

/** What {@link AgentSession.send} is told beside the prompt. */
export type SendOptions = Omit<QueuedPrompt, "prompt">;

/** No API key sent the prompt, and there is nothing else to say of it. */
export const NO_ORIGIN: SendOptions = { origin: undefined };

/** An update the agent sent while the session opened, with the session it names. */
interface StartupUpdate {
    sessionId: unknown;
    update: Record<string, unknown>;
}

/**
 * The most agent session ids a fresh session's startup keeps updates for while it waits for its own id. An agent that names more
 * ids than this loses the oldest ones' updates, so a chatty agent cannot grow the desktop's memory without limit.
 */
const MAX_STARTUP_SESSIONS = 4;

/** What startup keeps of an update it can use, already read: its effect is applied in arrival order once the session answers. */
type StartupRead = { configOptions: AgentOption[]; kind: "config" } | { kind: "mode"; modeId: string } | { kind: "usage"; usage: AgentUsage };

/**
 * A usage read that leaves out the cost takes the cost of the usage read it replaces, when that one had a cost; a read with a cost keeps its own.
 */
const withCarriedUsageCost = (previous: StartupRead[], read: Extract<StartupRead, { kind: "usage" }>): StartupRead => {
    const earlier = previous.find((entry): entry is Extract<StartupRead, { kind: "usage" }> => entry.kind === "usage");

    if (read.usage.cost !== undefined || earlier?.usage.cost === undefined) {
        return read;
    }

    return { kind: "usage", usage: { ...read.usage, cost: earlier.usage.cost } };
};

/**
 * Reads an update startup can use. Any other kind, and a malformed update (which changes nothing), reads as `undefined`, so it is
 * never kept. The mode id is read with the same check the mode change applies, so a kept id is one it would apply.
 */
const startupReadOf = (update: Record<string, unknown>, scrub: (text: string) => string): StartupRead | undefined => {
    if (update.sessionUpdate === "config_option_update") {
        const configOptions = configOptionsOf(update.configOptions, scrub);

        return configOptions === undefined ? undefined : { configOptions, kind: "config" };
    }

    if (update.sessionUpdate === "current_mode_update") {
        const modeId = idOf(update.currentModeId, scrub);

        return modeId === undefined ? undefined : { kind: "mode", modeId };
    }

    if (update.sessionUpdate === "usage_update") {
        const usage = usageOf(update, scrub);

        return usage === undefined ? undefined : { kind: "usage", usage };
    }

    return undefined;
};

/** What a session needs of the file checkpoints of its root: a state before the prompt reaches the agent, one when the turn ended, and their files. */
export interface SessionCheckpoints {
    afterTurn: (turnId: string) => Promise<CheckpointEvent | undefined>;
    beforeTurn: (turn: { sessionId: string; turnId: string }) => Promise<CheckpointEvent>;
    /** The turn's files as both states have them, for its change summary (`changes.ts`). */
    turnFiles: (turnId: string, ...asked: Parameters<RecordedReader>) => ReturnType<RecordedReader>;
}

/** A state the toggle or the platform leaves unrecorded has nothing to say: no event is posted for it, and the turn has no `after`. */
const isSilent = (event: CheckpointEvent): boolean => event.reason === "disabled" || event.reason === "unsupported_platform";

export interface SessionOptions {
    agentKey: string;
    agentLabel: string;
    appVersion: string;
    cancelGraceMs?: number;
    cancelSettleMs?: number;

    /** Says what this agent reports it can do. Defaults to the handshake's own (`capabilities.ts`); tests stand in for an agent that reports more. */
    capabilityReport?: (handshake: Handshake) => CapabilityReport;
    /** Records the folder's files around each turn (`checkpoints/`), bound to this session's root. Absent: no turn is recorded. */
    checkpoints?: SessionCheckpoints;
    /** Throws where a start of the agent in its project would be refused now (`manager.ts#checkProject`): asked before the agent starts its own program again. */
    checkProject?: () => Promise<void>;
    /** The person's MCP servers, for an agent on this computer (`connected-servers.ts`). Absent: the agent is given none. */
    connectedServers?: Pick<ConnectedServers, "close" | "open">;
    /** Counts what a prompt of an agent that names no cost took, and answers about what the session cost so far in US dollars (`cost-estimate.ts`). */
    estimateCost?: (session: Pick<EstimateSource, "loaded" | "nativeSessionId">, turns: TurnTokens[] | undefined) => Promise<number | undefined>;
    /** The core's `firstParty` flag of the plan this session runs: Neore's own agent. Only then may the person list and stop its background processes (`processControl`). */
    firstParty?: boolean;

    folder: string;

    /** The folder is on another machine: this computer's own files say nothing about what the agent changed there, so none are read. */
    folderIsRemote?: boolean;

    /**
     * The agent's own id of a session to fork into this one, when the backend started this session as a fork of a
     * thread (`acp_start`). Forked only if the agent advertised it; otherwise, or when the fork fails, a new session opens
     * and the backend is told why (`fork` on the session it hears opened). The source session is never written to.
     */
    forkSessionId?: string;

    /**
     * Whether the agent session being forked is taking a turn on this computer right now (a prompt typed here, or a hook's, that the backend
     * has not heard of when it checked the source). Forking it would carry a turn into the new session that the copied chat does not show,
     * so no fork is asked for and the session opens fresh, handed the copied history.
     */
    forkSourceBusy?: (sourceSessionId: string) => boolean;

    gate: PermissionGate;

    /**
     * The history this session loads or forks may hold account guidance an earlier process of it was sent (the person's switch for
     * guidance is on): what the agent says or prints about it is then never reported as the agent worded it. Meaningless for a new session.
     */
    guidanceMayBeHeld?: boolean;
    /** The session opens in the mode in which its agent asks the person, or not at all, and its agent is stopped when it leaves that mode by itself: an agent started it (`start_worker`), and the person was told that it asks. */
    hasToAsk?: true;
    /** Whether the session is held for a move: the agent begins no turn of its own then, since its session is about to be replaced. */
    heldForMove?: () => boolean;
    /** What the backend shows for this session (labels only). With `observer`, opening the session makes its thread. */
    hostInfo?: HostSessionInfo;

    /**
     * Told that the agent's session opened, by its own id, and what saved session it goes on from. Answers whether an API key began the chat, as this
     * computer noted it: it is then put in the mode in which its agent asks. Absent for an agent on a server.
     */
    isOriginChat?: (nativeSessionId: string, opened: { from: string | undefined; isFork: boolean }) => boolean;

    /**
     * Told, without coalescing, when a turn starts or ends and when the session ends (by any path), for what must not miss one. `isKeptOut`: it ended in its start, over a
     * project that is not what the person accepted, and one of the same id may be started for them.
     */
    lifecycle?: { ended: (isKeptOut: boolean) => void; turnEnded: () => void; turnStarted: () => void };
    /** The person's own model server this agent is linked to (`inference/links.ts`): a turn waits for it, and is never sent anywhere else. */
    link?: SessionLink;

    /** Where the session says what it measured (child buffering). */
    log?: (message: string) => void;

    /**
     * A fixed line the session says once, at the start of its first reply, in the transcript and to the backend (the gateway route was asked for and not given:
     * `gateway-token.ts`). The app's words: it never carries the backend's or the agent's text.
     */
    notice?: string;
    /** Told what the session and its turns do, so they can be saved on the backend (`ingest.ts`). */
    observer?: SessionObserver;
    /** Called when anything the window shows changed. Coalescing is the caller's. */
    onChange: () => void;
    /** Told what the agent says is used of its account's plan (`quota.ts`). */
    onQuota?: (pools: QuotaPool[]) => void;
    /** What became of the run nobody was there for that this chat may have begun with. */
    onRun?: (event: RunEvent) => void;
    /** How long the agent is quiet before a turn it began itself is over (`own-turn.ts`); tests shorten it. */
    ownTurnTimes?: OwnTurnTimes;
    process: AgentProcess;

    /**
     * Where the agent's form questions (`elicitation/create`) are asked (`question.ts`). Without it the session does not offer the capability,
     * so an agent never sends one.
     */
    questions?: QuestionGate;

    /**
     * The agent's own id of a saved session to load instead of opening a new one (harness switch S4), when the backend
     * asked for a reattach (`acp_start`). Loaded only if the agent advertised it; otherwise, or when the load fails, a
     * new session opens and the backend is told why (`reattach` on the session it hears opened).
     */
    resumeSessionId?: string;
    /** The id this session goes by on the backend, when the backend started it (`acp_start`); otherwise one is minted. */
    sessionId?: string;
    /** The model the session must be on before it is open to a prompt (`start-model.ts`). Unset: the agent's own. */
    startModel?: StartModel;
    startupTimeoutMs?: number;
    /** The core's terminals (`terminals.ts`). Offered to the agent only when set and the folder is on this computer. */
    terminals?: TerminalHost;
    /** The thread the backend made for a session it started. */
    threadId?: string;

    /** Set for a session that was started with web search off (`web-search-off.ts`): it holds once the agent answered as one that takes that. */
    webSearchOff?: Pick<WebSearchOff, "isTakenBy">;

    /**
     * The agent was started without the project's own settings. `otherwise` is asked, before it opens a session, when another agent or an older version answers
     * than that is known of: it throws where the project keeps the start out.
     */
    withoutProject?: Pick<WithoutProject, "isTakenBy" | "sessionMeta"> & { otherwise: () => Promise<void> };
}

/** How long the agent has to list its processes, and to stop one (its own wait for a stopped process to end is five seconds). */
const PROCESS_LIST_TIMEOUT_MS = 5000;
const PROCESS_STOP_TIMEOUT_MS = 10_000;
const MAX_PROCESS_ERROR_CHARS = 200;

/** How many updates may wait for the session's id: enough for an agent's startup burst, bounded against a flood. */
const MAX_EARLY_UPDATES = 32;

/** Replacing updates held while the session opens: one per native session and kind, at most this many, and the bytes of JSON all of them may take. */
const MAX_EARLY_REPLACING = 64;
const MAX_EARLY_REPLACING_BYTES = 512 * 1024;

/** The bytes of JSON the other early updates may take. Their own budget: a replayed history cannot use up the replacing one. */
const MAX_EARLY_BYTES = 512 * 1024;

/** What only a request to the model brings. Not every agent reports the usage of each: Codex leaves the report out when it does not know the size of the context. */
const TAKES_TOKENS: ReadonlySet<string> = new Set(["agent_message_chunk", "agent_thought_chunk", "plan", "tool_call", "tool_call_update", "usage_update"]);

/** The updates startup reads (`startupReadOf`): kept per session as their latest, and applied once the session has its id. */
const STARTUP_READ_UPDATES: ReadonlySet<string> = new Set(["config_option_update", "current_mode_update", "usage_update"]);

/**
 * Updates that replace what came before them. While the session opens, only the latest of each kind per native session is kept, so a
 * replayed history of chunks cannot push out the agent's command list.
 */
const REPLACING_UPDATES: ReadonlySet<string> = new Set(["available_commands_update"]);

/**
 * What an early update keeps: a command list in the agent's own shape with its entries bounded, so the buffer charges what the
 * menu will show, and the replay reads the same commands, hints included. Undefined when there is nothing to keep.
 */
const keptFormOf = (kind: string, params: Record<string, unknown>, scrub: (text: string) => string): Record<string, unknown> | undefined => {
    if (kind !== "available_commands_update" || !isRecord(params.update)) {
        return params;
    }

    const availableCommands = availableCommandsOf(params.update, scrub);

    if (availableCommands === undefined) {
        return undefined;
    }

    const wire = availableCommands.map((command) => {
        return { description: command.description, name: command.name, ...(command.hint !== undefined && { input: { hint: command.hint } }) };
    });

    return { ...params, update: { ...params.update, availableCommands: wire } };
};

/**
 * What `observeDelta` knows of one field of a turn: `from` is the raw position its scrubbing starts at, `base` the characters of scrubbed text
 * handed out before it, `sent` the ones handed out from it on, `seen` the raw length last looked at.
 */
interface DeltaWindow {
    base: number;
    capped: boolean;
    from: number;
    seen: number;
    sent: number;
}

const newDeltaWindow = (): DeltaWindow => {
    return { base: 0, capped: false, from: 0, seen: -1, sent: 0 };
};

/**
 * The window moved up to the end of the text, a little behind it, once it has grown past twice that. A value that starts in the part
 * left behind has been handed out masked already, and one that is still incomplete starts inside the part kept. It moves only when the text left behind
 * scrubs to exactly the start of what was scrubbed, so a value that reaches across the new start keeps the window where it is.
 */
const advancedWindow = (span: DeltaWindow, raw: string, scrubbed: string, scrub: (text: string) => string, secretLength: number): DeltaWindow => {
    const keep = 2 * secretLength;

    if (raw.length - span.from <= 2 * keep) {
        return span;
    }

    const from = raw.length - keep;
    const tail = scrub(raw.slice(from));
    const behind = scrubbed.length - tail.length;

    if (behind < 0 || !scrubbed.endsWith(tail) || tail.length < secretLength - 1) {
        return span;
    }

    return { ...span, base: span.base + behind, from, sent: span.sent - behind };
};

/** Why a prompt failed whose agent could not be told how to take it. */
const NOT_TAKEN_AS_WRITTEN = "the agent did not get ready for the message in time, so it was not sent; send it again";

/** What the agent is given: the notes it has not heard, the chat's pending handoff and the typed text. A command stays first, so it stays one. */
const promptText = (turn: Turn, notes: ReadonlyArray<{ note: string }>): string =>
    [...notes.map(({ note }) => note), ...(turn.handoff === undefined ? [] : [turn.handoff]), turn.user].join("\n\n");

/**
 * Where in the window's masked text the raw position `rawAt` stands: the length of the text before it, once masked. A value that straddles that position makes the
 * masked prefix differ from the start of the whole, so the place moves on to the first position where it does not (the end of that value). `undefined` while the text that
 * would decide it has not arrived, unless the turn is over.
 */
const steerPlace = ({
    final,
    raw,
    rawAt,
    scrub,
    scrubbed,
    secretLength,
    span,
}: {
    final: boolean;
    raw: string;
    rawAt: number;
    scrub: (text: string) => string;
    scrubbed: string;
    secretLength: number;
    span: DeltaWindow;
}): number | undefined => {
    const start = Math.max(0, rawAt - span.from);
    const available = raw.length - span.from;

    for (let at = start; at <= Math.min(available, start + secretLength); at += 1) {
        const prefix = scrub(raw.slice(span.from, span.from + at));

        if (scrubbed.startsWith(prefix)) {
            return prefix.length;
        }
    }

    return final ? scrubbed.length : undefined;
};

/**
 * What a failed start throws. The refusals its callers tell from other failures keep their type. `reason` is the session's `endReason`, which `end` masked: the
 * error's own message is not, and can quote the agent's stderr.
 */
const startErrorOf = (error: unknown, reason: string, hasDied: boolean): Error => {
    if (!hasDied && (error instanceof StartModelError || error instanceof ProjectNotAcceptedError)) {
        return error;
    }

    if (error instanceof AgentSignedOutError) {
        return new AgentSignedOutError(reason);
    }

    return error instanceof ModelUnavailableError ? new ModelUnavailableError(reason) : new Error(reason);
};

export class AgentSession {
    private readonly earlyUpdates: Record<string, unknown>[] = [];

    /** The latest replacing update per native session and kind: a failed load's updates never carry into the session that opened after it. */
    private readonly earlyReplacing = new Map<string, Record<string, unknown>>();

    /** The JSON bytes the other early updates hold, so an agent cannot grow them without limit while the session opens. */
    private earlyBytes = 0;

    /** The JSON bytes the replacing updates hold, on their own budget (see `MAX_EARLY_REPLACING_BYTES`). */
    private earlyReplacingBytes = 0;

    private readonly sessionId: string;

    private agentSessionId = "";

    /** The agent's last usage report: an estimate of the cost goes out beside it. */
    private lastUsage: AgentUsage | undefined;

    /** The agent did something since the last prompt went out (`TAKES_TOKENS`). */
    private hasActedSincePrompt = false;

    /** An estimate went out and was not taken back. */
    private isEstimateShown = false;

    private readonly connection: JsonRpcConnection;

    private cancelTimer: ReturnType<typeof setTimeout> | undefined;

    /** Until when a new prompt waits after a cancelled turn, so output the agent flushes late is not credited to it. */
    private settleUntil = 0;

    /** Until when the agent begins no turn of its own: what it still says or asks after a Stop, or an error, is about the turn that ended. */
    private quietUntil = 0;

    /** Ends a turn the agent began itself once it has been quiet; unset while such a turn waits for the person. */
    private ownTurnTimer: ReturnType<typeof setTimeout> | undefined;

    /** Whether the last thing the agent did in its own turn was to speak. */
    private spokeLast = false;

    /** When the agent's own turn that runs began. */
    private ownTurnAt = 0;

    /** The turns the agent began itself since the last prompt. */
    private ownTurnsInARow = 0;

    /** The agent's own turn that another has just taken over: its calls still open go on in that one. */
    private takenOver: Turn | undefined;

    /** The calls that went on in the turn that took theirs over: a terminal one shows only now goes along too. */
    private readonly adoptedCalls = new Set<string>();

    private readonly runTurn: RunTurn;

    /** What the agent did while one turn was ending and the next had not begun: applied to the next one, or to a turn of its own. */
    private readonly heldActs: Record<string, unknown>[] = [];

    /** Requests that came in that same gap, waiting to know the turn they are asked in. */
    private readonly turnWaiters: (() => void)[] = [];

    private cancelRequested = false;

    /** Counts the messages sent into running turns (`steer`): each carries its own id, which the agent echoes in its answer. */
    private steerCount = 0;

    /** The ids of the last turns a Stop ended, so words sent for one afterwards are dropped and never started as a prompt (`steer`). */
    private readonly stoppedTurns: string[] = [];

    /** The agent turned out not to have `neore/steer` (it answered "method not found"): no later message is sent into a turn. */
    private steerRefused = false;

    /** The agent holds account guidance (a prompt of this session carried it, or the history it loads may): what it says or prints from then on may quote it, so no failure of it is reported as the agent worded it. */
    private guidanceSent: boolean;

    /** Whether the notices have been said (the first turn's reply starts with them). */
    private noticeSaid = false;

    /** The app's own lines ({@link tell}) still to be said: in the reply, and those for the agent in front of its next prompt. */
    private readonly unsaidNotes: { note: string; onSaid: () => void }[] = [];

    private readonly untoldNotes: { note: string; onTold: () => void }[] = [];

    /** What loading the saved session changed, in the app's words (`saved-model.ts`): said once with the options' `notice`. */
    private modelNotice: string | undefined;

    private current: Turn | undefined;

    private endReason: string | undefined;

    private status: SessionStatus = "starting";

    /** A request of the running turn waits for the linked server. */
    private waitsForServer = false;

    /** The process stop that `end` started; `close` and a failed start wait for it. */
    private stopping: Promise<void> = Promise.resolve();

    /** Set once the stop has finished: the process has exited (or could not be signalled). */
    private processGone = false;

    private readonly queue: QueuedPrompt[] = [];

    /** Counts the times the queue was dropped (a stop, a failure, the end): a prompt submitted before a drop is not one the person means to send after it. */
    private queueDrops = 0;

    /** What each turn's tool calls wrote (`changes.ts`); kept only for a session whose turns are saved. */
    private readonly changes = new WeakMap<Turn, TurnChanges>();

    /** The turns whose `before` state was recorded and posted: only these get an `after` (`recordAfter`). */
    private readonly checkpointed = new WeakSet<Turn>();

    /** The turn the agent gave up (a usage limit, a lost link), while the commands it left are ended: still the current one, but it may start nothing more. */
    private closing: Turn | undefined;

    /** Ends the wait of a turn whose linked server is down, when that turn is stopped. */
    private linkWait: AbortController | undefined;

    /** The turn whose linked server is awaited or whose folder is being recorded: the agent has not been given its prompt, so a Stop has nothing to cancel in the agent yet. */
    private unsent: Turn | undefined;

    /** The turn whose prompt the agent answered, while what is left of it is done: a Stop has nothing to cancel in the agent, and no answer to wait for. */
    private answered: Turn | undefined;

    /** The project kept the agent out before its session opened. */
    private isKeptOut = false;

    /** The agent that answered took none of the project's own settings. */
    private isWithoutProject = false;

    /** Web search is off in this process, and no helper of the agent's runs beside it without that. */
    private isSearchOff = false;

    /** The name the agent said the session has, while it opened. */
    private heardTitle: string | undefined;

    /** The mode the agent was in before a change of how it takes prompts that failed, or that left it in another one: the next change asks for it again. */
    private modeToKeep: string | undefined;

    /** How the agent takes the names in a prompt. */
    private readonly asWritten: AsWritten;

    /** Holds what nobody typed to the agent's asking mode. */
    private readonly guard: OriginGuard;

    /** How much of each turn's text has been handed to the observer, and the window of it that is still scrubbed per piece (`observeDelta`). */
    private readonly sent = new WeakMap<Turn, { text: DeltaWindow; thought: DeltaWindow }>();

    /**
     * Words the agent took into a turn whose text is still being masked as it streams: each waits, with the length of the raw text when it was taken, until the text
     * before that place has gone out (`observeDelta`), so the divider stands where the agent took them and not where the held-back tail stopped.
     */
    private readonly pendingSteers = new WeakMap<Turn, { callId: string; rawAt: number; words: string }[]>();

    /** The agent's requests that are being worked on, by the id the agent gave them: aborted when it withdraws one. */
    private readonly openRequests = new Map<number | string, AbortController>();

    /** Permission requests the host was told about and has not yet heard the end of, by the id the backend knows them by. */
    private readonly pendingPermissions = new Map<string, { agentRequestId: number | string; turn: Turn }>();

    /** Questions the host was told about and has not yet heard the end of, by the id the backend knows them by, with the id the agent gave the request. */
    private readonly pendingQuestions = new Map<string, { agentRequestId: number | string; turn: Turn }>();

    private readonly toolOwner = new Map<string, Turn>();

    /** Every call of the session by the id the host shows it under: the agent's own id for its first use, `<id>#<n>` for the n-th (`upsertTool`). */
    private readonly tools = new Map<string, ToolState>();

    /** The newest call each id of the agent's names, and how often the id was used: a permission request or a child names the call by the agent's id. */
    private readonly calls = new Map<string, { id: string; uses: number }>();

    /** What the agent said of each call that has not ended, for a request that names one and says no more. */
    private readonly knownCalls = new KnownCalls();

    /** What each call printed, raw (`tool-output.ts`); masked and cut only when it is posted, and never shown in the window. */
    private readonly toolOutput = new Map<string, string>();

    /** The terminal each call's content refers to, by call id (`terminals.ts`). */
    private readonly toolTerminal = new Map<string, string>();

    /** This session's terminals; unset when it offers none (its folder is not on this computer). */
    private readonly terminals: SessionTerminals | undefined;

    private readonly turns: Turn[] = [];

    /** Who sent this session its messages. Unset until the first. */
    private writtenBy: "run" | "somebody" | undefined;

    /** When the agent was last heard of, or given something to do. */
    private heardAt = Date.now();

    private agent: Handshake | undefined;

    /** The person's MCP servers this session opens, loads or forks with. */
    private mcpServers: McpServer[] = [];

    /** What the agent reported at the handshake. Unset until it has. */
    private report: CapabilityReport | undefined;

    /** What the agent offers (its model, reasoning effort, mode ...), as it last said; unset until the session is open. */
    private offered: RawOptions = {};

    /**
     * The count of observed changes so far, and the count at which each option (or the legacy mode state) last changed. A change
     * request is superseded only by a change of its own option, so an unrelated update does not refuse its answer, and an answer
     * does not put back a value another option has since changed.
     */
    private observed = 0;

    private readonly changedAt = new Map<string, number>();

    /** Counts the changes asked for, by option (the legacy mode state is one): a late answer to an earlier change of an option does not replace a later one of it. */
    private readonly optionRequests = new Map<string, number>();

    /** Whether the startup updates are the saved session's (while it loads) or a fresh session's (once it is opened). */
    private startupPhase: "loaded" | "loading" | "opening" = "opening";

    /** Takes the model the session was started for; unset when it was started for none. */
    private readonly startModel: StartModelTaker | undefined;

    /** Waits for the saved session to load, for as long as the agent sends of it, and says so meanwhile. */
    private readonly loadWatch = new LoadWatch(() => this.observe((observer) => observer.sessionLoading?.(this.id)));

    /** The newest usage report sent before the session answered, reported once it has opened. */
    private startupUsage: StartupUpdate | undefined;

    /**
     * What a fresh session's startup kept of the updates sent before its answer, per agent session id: the latest of each kind, in
     * arrival order. Only the id the answer names counts (`openFresh`); the others are dropped then, and on a failed start.
     */
    private readonly startupReads = new Map<string, StartupRead[]>();

    /** Those of {@link startupReads} that came before the answer that opened their session: the answer is newer than these, and what is still kept there newer than it. */
    private readonly readsBeforeAnswer = new Map<string, StartupRead[]>();

    /** What happened to the saved session the backend asked to load; unset when it asked for none. */
    private reattach: HostSessionInfo["reattach"];

    /** What happened to the session the backend asked to fork; unset when it asked for none. */
    private fork: HostSessionInfo["fork"];

    /** The agent's own children, by the tool call that spawned each (§4.7). */
    private readonly children: ChildLedger;

    public constructor(private readonly options: SessionOptions) {
        this.sessionId = options.sessionId ?? randomUUID();
        // A session that loads or forks saved history may be handed guidance an earlier process sent, and its agent may quote it
        // before anything is sent here: the caller says when that can be (the switch is on).
        this.guidanceSent = options.guidanceMayBeHeld === true && (options.resumeSessionId !== undefined || options.forkSessionId !== undefined);
        this.children = new ChildLedger({
            emit: (spawnId, event) => this.emitChild(spawnId, event),
            isOwnCall: (id) => this.tools.has(id),
            log: options.log,
            scrub: options.process.scrub,
            secretLength: options.process.secretLength,
        });
        // The capability is offered only where the core could start a terminal here (a sandbox, and the folder shared with this
        // computer's tools). Otherwise the agent runs its commands itself rather than being asked to approve a command that cannot
        // start. Windows is out too: a terminal's working folder is a POSIX path here.
        this.terminals =
            options.terminals === undefined || options.folderIsRemote === true || process.platform === "win32" || !options.terminals.available(options.folder)
                ? undefined
                : new SessionTerminals(options.terminals, (terminalId) => this.onTerminalPrinted(terminalId));
        this.runTurn = new RunTurn(options.resumeSessionId === undefined && options.forkSessionId === undefined);
        this.asWritten = new AsWritten(options.withoutProject?.sessionMeta);
        this.guard = new OriginGuard(
            {
                agentKey: options.agentKey,
                agentLabel: options.agentLabel,
                agentName: () => this.agent?.agentId ?? "",
                agentSessionId: () => this.agentSessionId,
                changeOption: async (optionId, valueId) => await this.changeOption(optionId, valueId),
                current: () => this.current,
                failTurn: (turn, reason) => this.finishTurn(turn, "failed", reason),
                folder: options.folder,
                isCodex: () => isCodex(this.agent?.agentId ?? ""),
                isFirst: (turn) => this.runTurn.isFirst(turn),
                isStopping: () => this.cancelRequested,
                isTooOld: () => this.asWritten.isTooOld,
                isWithoutProject: () => this.isWithoutProject,
                lastAtWork: () => this.turns.findLast((turn) => turn.isAtWork),
                log: (message) => options.log?.(message),
                maySearchTheWeb: () => isCodex(this.agent?.agentId ?? "") && !this.isSearchOff,
                offered: () => this.offered,
                stopAgent: () => this.connection.notify(METHOD.cancel, { sessionId: this.agentSessionId }),
                stopTurn: () => this.cancel({ keepQueue: true }),
            },
            { firstParty: options.firstParty === true, hasToAsk: options.hasToAsk === true },
        );
        this.startModel = options.startModel === undefined ? undefined : new StartModelTaker(options.startModel, options.process);
        this.connection = new JsonRpcConnection(options.process.stdout, options.process.stdin, {
            answered: (method, params, result) => this.onOpeningAnswer(method, params, result),
            notification: (method, params) => this.onNotification(method, params),
            request: (method, params, requestId) => this.onRequest(method, params, requestId),
        });
        void this.watchExit();
    }

    public get id(): string {
        return this.sessionId;
    }

    /** What the agent reported at the handshake; unset until it has. */
    public get handshake(): Handshake | undefined {
        return this.agent;
    }

    /**
     * One of the app's own lines about this session, such as how the repository's setup went. With `onSaid` the chat shows it, in the running
     * turn or at the start of the next; with `onTold` the agent reads it in front of its next prompt. Each is called once that one has it: a
     * session that ends before then never says or tells it. The app's words: never the agent's or a file's.
     */
    public tell(note: string, { onSaid, onTold }: { onSaid?: () => void; onTold?: () => void }): void {
        if (this.status === "ended") {
            return;
        }

        if (onTold !== undefined) {
            this.untoldNotes.push({ note, onTold });
        }

        if (onSaid === undefined) {
            return;
        }

        this.unsaidNotes.push({ note, onSaid });

        if (this.current !== undefined) {
            this.sayNotes(this.current);
            this.observeDelta(this.current, "text", false);
            this.options.onChange();
        }
    }

    /** Handshakes and opens the session; ends the process when either fails. */
    public async start(): Promise<void> {
        try {
            this.agent = await initialize(this.connection, this.options.appVersion, this.options.startupTimeoutMs, {
                elicitationForm: this.options.questions !== undefined,
                terminal: this.terminals !== undefined,
            });
            this.guard.mode.identify(this.agent.agentId ?? "");
            this.asWritten.identify(this.agent);
            this.isWithoutProject = this.options.withoutProject?.isTakenBy(this.agent) === true;

            // Nothing of the project runs in an agent before its session opens.
            if (!this.isWithoutProject) {
                await this.options.withoutProject?.otherwise();
            }

            const reported = this.options.capabilityReport?.(this.agent) ?? reportFromHandshake(this.agent.capabilities, Date.now(), this.steerAdvertised);

            this.report = this.recordsTurns() ? withCheckpointCapabilities(reported) : reported;
            this.mcpServers = (await this.options.connectedServers?.open(this.id, {
                    ask: async (question) => await this.askServerCall(question),
                    isRunning: () => this.status === "busy" && this.current !== undefined && !this.cancelRequested,
                    ownWordsTurnId: (input) => this.ownWordsTurnId(input),
                })) ?? [];

            // The session can have ended while the servers were asked for: `end` ran before there was anything to close.
            if (this.hasEnded()) {
                this.options.connectedServers?.close(this.id);
            }

            const agentSessionId = await this.openAgentSession();

            // Its id is set only then: until the session is on the model, what the agent sends waits as it does while the session opens.
            if (this.startModel !== undefined) {
                await this.takeStartModel(this.startModel, agentSessionId);
            }

            this.agentSessionId = agentSessionId;

            if (this.options.webSearchOff?.isTakenBy(this.agent) === true) {
                this.isSearchOff = await this.nameSession(agentSessionId);
            }

            // A usage report the agent sent before its session answered reaches the meter now. Its session id is checked like any
            // other update's, so a report from a failed load is not carried into this session.
            const early = this.startupUsage;

            this.startupUsage = undefined;

            if (early !== undefined) {
                this.onNotification(METHOD.sessionUpdate, early);
            }

            this.replayEarlyUpdates();

            await this.takeAskingMode(agentSessionId);

            // What the agent offered is known now, so the report says whether it has models, reasoning effort and modes.
            if (this.report !== undefined) {
                this.report = withOptionCapabilities(this.report, resolveOptions(this.offered));
            }

            // The agent can exit while the last answer is on its way; that session is over, not ready.
            if (this.status === "ended") {
                throw new Error(this.endReason ?? "the agent ended during startup");
            }
        } catch (error) {
            // A failed start keeps nothing it read before its answer.
            this.startupReads.clear();
            this.startupUsage = undefined;
            await this.exitStatus();

            // Before it is ended here: an agent that ended by itself did not refuse anything.
            const hasDied = this.hasEnded();
            const message = this.startupFailure(error);

            this.isKeptOut = error instanceof ProjectNotAcceptedError;
            this.end(message, "agent_ended");
            await this.stopping;

            throw startErrorOf(error, this.endReason ?? message, hasDied);
        }

        this.status = "idle";
        this.options.onChange();

        const { hostInfo } = this.options;

        if (hostInfo !== undefined) {
            // What the agent advertised and its own id for the session ride along: the backend keeps both on the session row.
            const opened = {
                ...hostInfo,
                nativeSessionId: this.agentSessionId,
                ...(this.report !== undefined && { capabilities: this.report }),
                ...(this.fork !== undefined && { fork: this.fork }),
                ...(this.reattach !== undefined && { reattach: this.reattach }),
                ...(this.isWithoutProject && { withoutProject: true as const }),
            };

            this.observe((observer) => observer.sessionOpened(this.id, opened, this.options.threadId));
        }

        this.reportOptions();
    }

    /**
     * A change asked for from the web or the phone. A mode can grant standing permissions, so it is changed on the computer only:
     * the legacy mode state (no option id), an id the legacy mode state lists, and an option the agent reports as a mode are refused
     * here, whatever the backend checked. An option filed under no category cannot be shown to be something else, so it is refused too.
     */
    public async setRemoteOption(optionId: string | undefined, valueId: string): Promise<void> {
        const option = this.offered.configOptions?.find((candidate) => candidate.id === optionId);
        const legacyMode = optionId !== undefined && this.offered.modes?.available.some((mode) => mode.id === optionId) === true;
        const mode = option !== undefined && (option.category === undefined || option.category.toLowerCase() === "mode");

        if (optionId === undefined || legacyMode || mode) {
            throw new Error("a mode is changed on the computer, not from here");
        }

        await this.setOption(optionId, valueId);
    }

    /**
     * Changes one of the agent's options for the backend's `acp_set_config`: `optionId` names a list option, and without it
     * `valueId` is a mode of the legacy state. Only a value the agent itself offered is sent. Refuses with a fixed phrase,
     * never with the agent's own words (they can quote its environment); the agent's answer is the confirmation.
     */
    public async setOption(optionId: string | undefined, valueId: string): Promise<void> {
        if (this.status === "ended" || this.status === "starting") {
            throw new Error("this session is not open");
        }

        await this.changeOption(optionId, valueId);
    }

    /** The person chooses the agent's mode in the device window, the one place where it can be changed. */
    public async pickMode(valueId: string): Promise<void> {
        const mode = modeChoiceOf(this.offered);

        if (mode === undefined) {
            throw new Error("the agent offers no modes");
        }

        this.modeToKeep = undefined;

        // Before the agent is asked: what it says of the change by itself can come first.
        const settle = this.guard.mode.pick(valueId);

        try {
            await this.setOption(mode.optionId, valueId);
        } finally {
            settle();
            this.guard.stopIfModeLeft();
        }
    }

    /**
     * `turnId` is the id the backend gave the turn (`acp_send`): the turn keeps it, and the backend hears it was received.
     * `onTurn` is told the id of the turn the prompt becomes, right after the turn's start was handed to the observer (at once when the session
     * is idle, later when the prompt waited in the queue), or `undefined` when the queue dropped it without running it. It is called once at
     * most, and never when `send` throws.
     * `beforeRun` is only for a prompt that has to wait (queued): it is awaited when the prompt's turn comes, and the prompt does not run if it
     * throws (it is logged and `onTurn` hears `undefined`) or if the queue was dropped meanwhile. The session stays busy while it is awaited.
     * `onDropped` is called instead when the queue is dropped while the prompt still waits in it (a Stop): `beforeRun` never ran for it.
     * `handoff` is the chat's pending handoff, put in front of the prompt in what the agent is sent and nowhere else: the window, the length
     * limit and the backend's record of the turn's text stay the typed prompt alone, and the observer is told the turn carried it.
     * `context` is the account guidance the backend sent beside the prompt: a block of its own in front of the prompt for the agent
     * only (`promptParams`). Like the handoff it is kept out of the turn, the observer and everything the window or the backend is told.
     * `typed` says the person typed the prompt in the agent's window on this computer; the observer is told so. Every other prompt goes without it.
     * `origin` says what sent a prompt that nobody typed: it is judged right before the agent gets it, however long it waited here (`OriginGuard.takesPrompt`).
     */
    public send(prompt: string, options: SendOptions = NO_ORIGIN): SendResult {
        const { turnId } = options;

        if (this.status === "ended") {
            throw new Error("this session has ended");
        }

        if (this.status === "starting") {
            throw new Error("this session is still starting");
        }

        if (prompt.trim() === "" || prompt.length > MAX_PROMPT_LENGTH) {
            throw new Error("a prompt is 1 to 100000 characters");
        }

        // A turn the agent began itself does not keep the person waiting: the agent takes the prompt now, as it does between turns.
        if (this.current?.own === true) {
            this.finishOwnTurn(this.current, true);
        }

        if (this.status === "busy" && this.queue.length >= MAX_QUEUED_PROMPTS) {
            throw new Error(`${String(MAX_QUEUED_PROMPTS)} prompts are already waiting; wait for the agent or stop it`);
        }

        this.noteSender(options.origin);

        if (turnId !== undefined) {
            this.observe((observer) => observer.turnReceived?.(this.id, turnId, prompt));
        }

        // Right after a cancelled turn the agent may still flush that turn's output: a prompt waits out the pause.
        if (this.status === "busy" || Date.now() < this.settleUntil) {
            this.queue.push({ ...options, prompt });

            // Busy is set before the window is told, so a sleep lock that reads the status sees the queued turn at once.
            if (this.status !== "busy") {
                this.status = "busy";
                void this.startNextAfter(sleep(this.settleUntil - Date.now()));
            }

            this.options.onChange();

            return { position: this.queue.length, status: "queued" };
        }

        this.run({ ...options, prompt });

        return { status: "started" };
    }

    /**
     * Stops the turn with this id if it is the one running: a stop the backend asked for names the turn it means.
     * What waits behind it is dropped, as a person's Stop does (those are prompts typed in the desktop window), unless
     * the backend signed `keepQueue` (a worker's stop: the prompts behind it are other runs' messages).
     */
    public cancelTurn(turnId: string, options: { keepQueue?: boolean } = {}): boolean {
        if (this.current?.id === turnId) {
            // A stop already under way keeps its choice: the backend's end of the same turn arrives as a second cancel.
            if (!this.cancelRequested) {
                this.cancel(options);
            }

            return true;
        }

        // A turn still waiting behind the running one is withdrawn, and its stream told it ended.
        const waiting = this.queue.findIndex((entry) => entry.turnId === turnId);

        if (waiting === -1) {
            // A Stop for a turn that is over here (it ended before the backend heard) still stops what was sent for it: words added to that turn are dropped.
            this.rememberStopped(turnId);

            return false;
        }

        this.queue.splice(waiting, 1);
        // Words added to this turn are dropped too: it was stopped before it began.
        this.rememberStopped(turnId);
        this.observe((observer) => observer.turnEnded(this.id, turnId, "cancelled", undefined, { neverSent: true }));
        this.options.onChange();

        return true;
    }

    /** The turns of this kind of origin that run or wait in this session: what may run on one computer at once is counted over all of them. */
    public originTurns(kind: OriginKind): string[] {
        return [
            ...(this.current?.origin?.kind === kind ? [this.current.id] : []),
            ...this.queue.flatMap(({ origin, turnId }) => (turnId !== undefined && origin?.kind === kind ? [turnId] : [])),
        ];
    }

    /** The turn of the agent's own that goes on with one, if it runs. */
    public originOwnTurns(kind: OriginKind): string[] {
        return this.current?.own === true && this.current.heldTo === kind ? [this.current.id] : [];
    }

    /** Stops the running turn. Prompts still waiting are dropped, so a stop releases nothing later, unless `keepQueue` keeps them to run after it. */
    public cancel(options: { keepQueue?: boolean } = {}): void {
        if (this.status !== "busy" || this.current === undefined) {
            this.dropQueue();

            // Between two turns there is none to stop, but the agent is to rest all the same: what it did or asked meanwhile begins no turn.
            if (this.status === "busy") {
                if (this.heldActs.length > 0 || this.turnWaiters.length > 0) {
                    this.connection.notify(METHOD.cancel, { sessionId: this.agentSessionId });
                }

                this.quietUntil = Date.now() + this.cancelGraceMs;
                this.resumeHeld();
            }

            this.options.onChange();

            return;
        }

        if (options.keepQueue !== true) {
            this.dropQueue();
        }

        // Before the open calls are marked below, which would read as an agent that does nothing.
        this.stopOwnClock(this.current);
        this.cancelRequested = true;
        this.rememberStopped(this.current.id);

        // A prompt the agent was never given is not cancelled in the agent, and the agent's grace period does not run: the turn ends when its
        // folder has been recorded (`recordBefore`), however long that takes.
        const isAgentBusy = this.unsent !== this.current && this.answered !== this.current;

        this.linkWait?.abort();

        if (isAgentBusy) {
            this.connection.notify(METHOD.cancel, { sessionId: this.agentSessionId });
        }

        // What the turn started in a terminal stops with it, and nothing an earlier turn started.
        const cancelledTurn = this.current?.id;

        if (cancelledTurn !== undefined) {
            this.terminals?.killTurn(cancelledTurn);
        }

        // The spec requires pending permission requests to be answered `cancelled`.
        this.options.gate.cancelSession(this.id);
        this.options.questions?.cancelSession(this.id);

        for (const tool of this.tools.values()) {
            if (!(tool.status === "pending" || tool.status === "in_progress")) {
                continue;
            }

            tool.status = "cancelled";
            this.observeTool(tool);
        }

        this.children.endAll("cancelled");

        if (this.current.own) {
            // No prompt is open, so no answer will tell that the agent stopped: the turn ends here, and the session goes on.
            void this.stopOwnTurn(this.current);
        } else if (isAgentBusy) {
            this.cancelTimer ??= setTimeout(() => {
                if (this.status !== "busy") {
                    return;
                }

                this.end("the agent did not stop after you cancelled, so it was ended", "stop_unanswered");
            }, this.cancelGraceMs);
        }

        this.options.onChange();
    }

    /** Ends the session and its process. */
    public async close(): Promise<void> {
        this.end("closed", "closed");
        await this.stopping;
    }

    /**
     * Ends the agent to free what it holds, and leaves the chat as it is: a running reply ends as at a Stop, and the next message starts the agent
     * again, as after a restart of the app (`agent_ended`; `docs/agents/desktop-owed-closes.md`).
     */
    public async rest(): Promise<void> {
        this.cancel();
        this.end("the agent was stopped to free what it used", "agent_ended");
        await this.stopping;
    }

    /** Whether the agent's process may still run: a session that has `ended` keeps it until the stop has finished (the SIGTERM grace period). The folder it works in is not free before. */
    public holdsProcess(): boolean {
        return !this.processGone;
    }

    /** The agent's pid on this computer while the session is live; undefined for a server's agent or an ended session. */
    public get agentPid(): number | undefined {
        return this.status === "ended" ? undefined : this.options.process.pid;
    }

    /** The processes this session's trees start at while it is live: the agent, and the commands the app runs for it in terminals. */
    public processTrees(): { commandsEnded: number; pids: number[] } {
        const agent = this.agentPid;

        if (agent === undefined) {
            return { commandsEnded: 0, pids: [] };
        }

        const commands = this.terminals?.processTrees() ?? { commandsEnded: 0, pids: [] };

        return { commandsEnded: commands.commandsEnded, pids: [agent, ...commands.pids] };
    }

    /** The turn that runs now. */
    public get runningTurnId(): string | undefined {
        return this.current?.id;
    }

    /** The agent's own id of the session; empty until it has opened. */
    public get nativeSessionId(): string {
        return this.agentSessionId;
    }

    /**
     * Identifies the current run of submissions: a stop (which drops the queue) advances it, so a prompt that was submitted at an earlier value and
     * has not reached {@link send} yet is no longer current (`AcpManager.sendLocal`).
     */
    public get submissionEpoch(): number {
        return this.queueDrops;
    }

    /** Whether the session has ended but its agent's process has not yet exited: the agent can still write to the folder until it does. */
    public isStopping(): boolean {
        return this.status === "ended" && !this.processGone;
    }

    /** Whether a turn runs or waits in this session (a restore of its root is refused meanwhile). */
    public takingTurn(): boolean {
        return this.status === "busy" || this.queue.length > 0;
    }

    /** How many terminals this session has running: they end with its process. */
    public terminalCount(): number {
        return this.terminals?.runningCount ?? 0;
    }

    /** The agent this session runs. */
    public get agentKey(): string {
        return this.options.agentKey;
    }

    /** The thread a session the backend started runs in; `undefined` for one started on this computer. */
    public get threadId(): string | undefined {
        return this.options.threadId;
    }

    /**
     * Since when the agent of a run nobody was there for has nothing to do; `undefined` while it has, or may have (an open request, a command in a terminal, a move), and
     * for every session that somebody wrote in. What it started by itself is not known here (`run-programs.ts`).
     */
    public quietRunSince(): number | undefined {
        const isAtRest = this.status === "idle" && this.openRequests.size === 0 && !this.isWaiting() && !this.working() && this.options.heldForMove?.() !== true;

        return isAtRest && this.writtenBy === "run" ? this.heardAt : undefined;
    }

    /** Whether ending this session now would stop something: a turn (also one waiting for approval), a queued prompt, or a command still running. */
    public working(): boolean {
        return this.status === "busy" || (this.status !== "ended" && this.terminals?.running === true);
    }

    public summary(): SessionSummary {
        return {
            agentKey: this.options.agentKey,
            agentLabel: this.options.agentLabel,
            endReason: this.endReason,
            folder: this.options.folder,
            id: this.sessionId,
            // Said only where it is true, so a session without the arm reads exactly as it did.
            ...this.processControl && { processControl: true as const },
            queued: this.queue.length,
            status: this.status,
            ...this.steerControl && { steerControl: true as const },
            ...this.waitsForServer && this.status === "busy" && { waitsForServer: true as const },
        };
    }

    /**
     * Whether the person may list and stop this session's background processes: Neore's own agent (the core's flag, never its name or its
     * environment), on this computer, which said in its handshake that it keeps some (its `s4b` arm is on), and still running.
     */
    public get processControl(): boolean {
        return this.options.firstParty === true
            && this.options.folderIsRemote !== true
            && this.agent?.processControl === true
            && this.status !== "ended"
            && this.status !== "starting";
    }

    /**
     * Whether the agent takes a message while a turn runs (`neore/steer`): Neore's own agent (the core's flag, never its name or its environment), on
     * this computer, which said so in its handshake (its `s11` arm is on) and has not since refused the method.
     */
    public get steerAdvertised(): boolean {
        return this.options.firstParty === true
            && this.options.folderIsRemote !== true
            && this.agent?.steerControl === true
            && !this.steerRefused;
    }

    /** Whether a message sent now reaches a turn the agent is running: the person's turn, its prompt already given to the agent, and not being stopped. */
    public get steerControl(): boolean {
        const turn = this.current;

        return this.steerAdvertised
            && this.status === "busy"
            && turn !== undefined
            && turn.own !== true
            && this.unsent !== turn
            && this.closing !== turn
            && !this.cancelRequested;
    }

    /**
     * Sends words into the turn that runs. The agent applies them at its next safe point (after every call of its reply has its result), never inside a
     * tool call, and says what became of them:
     * - taken: `applied`;
     * - not taken because the turn could not (it ended, a call limit, too many waiting, nothing ran): they are sent as an ordinary prompt now, so no race loses
     *   them (`queued` or `started`, as {@link send}); a failed turn's queue is dropped as for any prompt typed behind it;
     * - a Stop (or a failed turn) dropped the queue meanwhile: `dropped`, as the rest of the queue is;
     * - the agent ended, or said nothing readable: `lost`.
     * A session that cannot be steered (no turn, the turn is the agent's own, not offered) sends them as an ordinary prompt at once. There is no time limit: a tool
     * can run for minutes, and the answer comes when the agent has decided. `fallback` is what {@link send} is given when the words become a prompt.
     */
    public async steer(words: string, fallback: SendOptions = NO_ORIGIN, options: SteerOptions = {}): Promise<SteerResult> {
        // A Stop ended (or is ending) the turn the words are for: they go with it, as the rest of the queue does.
        if (options.expectTurnId !== undefined && this.stoppedTurns.includes(options.expectTurnId)) {
            return { status: "dropped" };
        }

        // Not a turn of the person's that runs now, or another turn than the one the words are for: they are not put into it.
        if (!this.steerControl || (options.expectTurnId !== undefined && this.current?.id !== options.expectTurnId)) {
            return options.handBack === true ? { status: "handed_back" } : this.send(words, fallback);
        }

        if (words.trim() === "" || words.length > MAX_PROMPT_LENGTH) {
            throw new Error("a prompt is 1 to 100000 characters");
        }

        this.noteSender(undefined);
        this.asWritten.addsWords();
        this.steerCount += 1;
        // The person is there, and what the agent does from here on is their words' doing too.
        this.runTurn.end();

        const steerId = `steer-${String(this.steerCount)}`;
        const dropsBefore = this.queueDrops;
        const turn = this.current;
        let answer: unknown;

        try {
            answer = await this.connection.request(METHOD.steer, { sessionId: this.agentSessionId, steerId, text: words });
        } catch (error) {
            if (error instanceof RpcError && error.code === METHOD_NOT_FOUND) {
                this.steerRefused = true;

                return await this.steerFallback(words, fallback, dropsBefore, options);
            }

            return this.steerFailed(error);
        }

        const verdict = isRecord(answer) && answer.steerId === steerId ? answer.applied : undefined;

        if (verdict === true) {
            this.showTaken(turn, words, options.report);

            return { status: "applied" };
        }

        return verdict === false ? await this.steerFallback(words, fallback, dropsBefore, options) : { status: "lost" };
    }

    /**
     * Words that could not be sent into the turn nor started as a prompt are shown in the turn that runs, quoted, so the person who sent them from the web or
     * the phone sees they were not sent and has them to copy. Nothing when no turn of the person's runs.
     */
    public showUnsent(words: string): void {
        this.showQuoted(this.current?.own === true ? undefined : this.current, "Not sent", words);
    }

    /** Whether a Stop named this turn (it ended, or was ending, by one): the words sent for it are dropped, not started as a prompt. */
    public wasStopped(turnId: string): boolean {
        return this.stoppedTurns.includes(turnId);
    }

    /** The session's background processes, as the agent lists them now. */
    public async backgroundProcesses(): Promise<ProcessRow[]> {
        this.requireProcessControl();

        const answer = await this.askAboutProcesses(METHOD.processes, { sessionId: this.agentSessionId }, PROCESS_LIST_TIMEOUT_MS);

        return readProcessList(answer, this.options.process.scrub);
    }

    /**
     * Ends one of them and says where it stands. The agent signals it at once and answers when it has ended or after five seconds;
     * this waits longer than that. Not a prompt: the model is not asked and learns of it from a note on the process's next result.
     */
    public async stopBackgroundProcess(id: string): Promise<ProcessRow> {
        this.requireProcessControl();

        if (!isProcessId(id)) {
            throw new Error("that is not a process of this agent");
        }

        const answer = await this.askAboutProcesses(METHOD.stopProcess, { id, sessionId: this.agentSessionId }, PROCESS_STOP_TIMEOUT_MS);

        return readStoppedProcess(answer, this.options.process.scrub);
    }

    public snapshot(): SessionSnapshot {
        const mode = modeChoiceOf(this.offered);

        return {
            agentKey: this.options.agentKey,
            agentLabel: this.options.agentLabel,
            endReason: this.endReason,
            folder: this.options.folder,
            id: this.sessionId,
            ...(mode !== undefined && { mode: { ...mode, ...(this.guard.mode.needsChoice && { needsChoice: true }) } }),
            queued: this.queue.map((entry) => entry.prompt),
            status: this.status,
            turns: this.turns.map((turn) => turn.toState()),
            ...(this.isWithoutProject && { withoutProject: true }),
        };
    }

    /** How long a stopped agent has to come to rest. */
    private get cancelGraceMs(): number {
        return this.options.cancelGraceMs ?? DEFAULT_CANCEL_GRACE_MS;
    }

    /** Read through a method, because the status can change across an `await` where the compiler still takes it for what it was. */
    private hasEnded(): boolean {
        return this.status === "ended";
    }

    /**
     * The words the agent did not take, or could not be asked, become an ordinary prompt: queued behind the turn, or started now. Judged after the wait:
     * a Stop (or a failed turn) that dropped the queue meanwhile drops the words with it, whatever the agent said, and with `keepQueue` (the queue is kept) so
     * are they; a move that took the folder meanwhile refuses them (they are given back to the caller); and a prompt that starts at once is first
     * judged by the caller's `beforeRun` as one that waits would be.
     */
    private async steerFallback(words: string, fallback: SendOptions, dropsBefore: number, options: SteerOptions): Promise<SteerResult> {
        if (this.queueDrops !== dropsBefore) {
            return { status: "dropped" };
        }

        if (options.handBack === true) {
            return { status: "handed_back" };
        }

        if (this.options.heldForMove?.() === true) {
            throw new Error(FOLDER_BEING_MOVED);
        }

        if (fallback.beforeRun === undefined || !this.startsAtOnce()) {
            return this.send(words, fallback);
        }

        await fallback.beforeRun();

        if (this.queueDrops !== dropsBefore) {
            return { status: "dropped" };
        }

        // The session may have been taken while the caller judged: a move holds it (the words go back to the caller), or another prompt began, so
        // these wait behind it and are judged again when their turn comes.
        if (this.options.heldForMove?.() === true) {
            throw new Error(FOLDER_BEING_MOVED);
        }

        return this.send(words, { ...fallback, beforeRun: this.startsAtOnce() ? undefined : fallback.beforeRun });
    }

    /** Whether a prompt sent now starts a turn at once, which is the one case {@link send} does not run the caller's `beforeRun` for. */
    private startsAtOnce(): boolean {
        return this.status !== "busy" && Date.now() >= this.settleUntil;
    }

    /** A request the agent answered with an error, or none because it ended: the first is thrown in the app's words (the agent's could quote guidance), the second is `lost`. */
    private steerFailed(error: unknown): SteerResult {
        // The pipe closed or the agent ended: nothing says the words were taken, and nothing will answer.
        if (!(error instanceof RpcError) || this.hasEnded()) {
            return { status: "lost" };
        }

        throw new Error(this.guidanceSent ? STEER_FAILED : cutText(this.options.process.scrub(error.message), MAX_PROCESS_ERROR_CHARS));
    }

    /**
     * Shows that the agent took `words` into `turn`. Where a report is asked for: as an event of the turn, never the agent's own text, so nothing the person typed
     * can pass for what the agent said.
     */
    private showTaken(turn: Turn | undefined, words: string, report: SteerOptions["report"]): void {
        if (report !== undefined && turn !== undefined && this.current === turn) {
            this.reportSteered(turn, report.callId, words);
        } else {
            this.showQuoted(turn, "You added", words);
        }
    }

    /**
     * Tells the backend the agent took `words` into `turn` now. Where the text is masked as it streams, its last characters are held back, so the event waits until the
     * text before this place has gone out (`observeDelta`); an unmasked text has all gone out already.
     */
    private reportSteered(turn: Turn, callId: string, words: string): void {
        turn.added.push(words);
        this.options.onChange();

        if (this.options.process.secretLength === 0) {
            this.observeDelta(turn, "text", false);
            this.observe((observer) => observer.steerApplied?.(this.id, turn.id, callId, words));

            return;
        }

        this.pendingSteers.set(turn, [...(this.pendingSteers.get(turn) ?? []), { callId, rawAt: turn.text.length, words }]);

        // Asked again whatever the text did: a place taken after the last piece has not been looked at.
        const spans = this.sent.get(turn);

        if (spans !== undefined) {
            spans.text.seen = -1;
        }

        this.observeDelta(turn, "text", false);
    }

    /**
     * Words quoted in the turn's text under a label, so the thread shows what the agent was told (`You added`) or was not (`Not sent`). They are the person's own
     * words and nothing in them is the agent's; the quote marks say so, and the label could be imitated by an agent's text, so this is no proof.
     */
    private showQuoted(turn: Turn | undefined, label: string, words: string): void {
        if (turn === undefined || this.current !== turn) {
            return;
        }

        // `![` is escaped: the end-of-turn scan for an image the reply names would otherwise read the person's words as the agent's.
        const quoted = words
            .replaceAll("![", String.raw`!\[`)
            .split("\n")
            .map((line) => `> ${line}`)
            .join("\n");

        turn.append("text", `\n\n> **${label}:**\n${quoted}\n\n`);
        this.observeDelta(turn, "text", false);
        this.options.onChange();
    }

    private rememberStopped(turnId: string): void {
        this.stoppedTurns.push(turnId);
        this.stoppedTurns.splice(0, Math.max(0, this.stoppedTurns.length - MAX_STOPPED_TURNS));
    }

    private requireProcessControl(): void {
        if (!this.processControl) {
            throw new Error("this session keeps no background processes you can stop");
        }
    }

    /** One request to the agent; what it says in a failure is shown scrubbed and short, as the agent's words. */
    private async askAboutProcesses(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<unknown> {
        try {
            return await withTimeout(this.connection.request(method, params), timeoutMs, "the agent did not answer in time");
        } catch (error) {
            const said = error instanceof Error ? error.message : String(error);

            // eslint-disable-next-line preserve-caught-error -- the cause is the agent's own error, which can quote its environment
            throw new Error(cutText(this.options.process.scrub(said), MAX_PROCESS_ERROR_CHARS));
        }
    }

    /** Whether the option (`key`) changed after the count `since`, which a change request took when it was asked for. */
    private changedSince(key: string, since: number): boolean {
        return (this.changedAt.get(key) ?? 0) > since;
    }

    /** As {@link setOption}, for a session that may still be opening. */
    private async changeOption(optionId: string | undefined, valueId: string): Promise<void> {
        if (!isOffered(this.offered, optionId, valueId)) {
            throw new Error("the agent does not offer that choice");
        }

        let answer: unknown;
        const since = this.observed;

        const key = optionId === undefined ? "mode" : `option:${optionId}`;
        const request = (this.optionRequests.get(key) ?? 0) + 1;

        this.optionRequests.set(key, request);

        const modeOption = modeChoiceOf(this.offered);
        const isMode = modeOption !== undefined && modeOption.optionId === optionId;
        const { said } = this.guard.mode;
        // Told of every answer, also of one that is not applied: whatever the agent lists last is the mode it is in.
        const hearAnswer = (heard: unknown): void => {
            this.guard.mode.answered(heard, { isNewest: request === this.optionRequests.get(key), since: said, value: isMode ? valueId : undefined });
            this.guard.stopIfModeLeft();
        };

        // The timeout does not cancel the agent's request: an answer that arrives after it is applied here and reported, so what the
        // person sees follows what the agent did.
        const onLate = (late: unknown): void => {
            hearAnswer(late);

            // An answer older than a list the agent has sent since, or than a later change of this option, is not applied: that is what is
            // true now.
            if (this.status === "ended" || this.changedSince(key, since) || request !== this.optionRequests.get(key)) {
                return;
            }

            this.applyOptionAnswer(optionId, valueId, late, since);
            this.reportOptions();
        };

        try {
            answer =
                optionId === undefined
                    ? await setMode(this.connection, this.agentSessionId, valueId, undefined, onLate)
                    : await setConfigOption(this.connection, this.agentSessionId, optionId, valueId, undefined, onLate);
        } catch (error) {
            // The agent's own words can quote its environment: only a fixed phrase leaves, and the cause stays out of it.
            const timedOut = (error as Error).message === "the agent did not answer";

            if (timedOut && isMode) {
                this.guard.mode.unanswered();
                this.guard.stopIfModeLeft();
            }

            // eslint-disable-next-line preserve-caught-error -- the cause is the agent's own error
            throw new Error(timedOut ? "the agent did not answer" : "the agent did not accept the change");
        }

        hearAnswer(answer);

        // A later change of this option was asked for while this one was outstanding: its answer is the newer one, so this answer is not
        // applied, and this change is not reported as made (the same as a late answer to an older change, `onLate`).
        if (request !== this.optionRequests.get(key)) {
            throw new Error("the agent did not apply the change");
        }

        // The agent sent its own value for this option while the change was outstanding, and that value is newer than the answer: it
        // stands. It must show the value asked for, or the change was not made.
        if (this.changedSince(key, since)) {
            this.reportOptions();

            if (!this.showsValue(optionId, valueId)) {
                throw new Error("the agent did not apply the change");
            }

            return;
        }

        // The agent's list is what is true now; if it still shows another value, the change was not made.
        if (!this.applyOptionAnswer(optionId, valueId, answer, since)) {
            this.reportOptions();

            throw new Error("the agent did not apply the change");
        }

        this.reportOptions();
    }

    /** Counts a change of the option (`key`), so a request asked for before it knows it was superseded. */
    private markChanged(key: string): void {
        this.observed += 1;
        this.changedAt.set(key, this.observed);
    }

    /**
     * Counts a change for each option whose entry differs between two lists (its value, choices, name or category), an option added
     * or removed included.
     */
    private markConfigChanges(previous: AgentOption[] | undefined, next: AgentOption[] | undefined): void {
        const before = new Map((previous ?? []).map((option) => [option.id, JSON.stringify(option)]));
        const after = new Map((next ?? []).map((option) => [option.id, JSON.stringify(option)]));

        const ids = new Set([...before.keys(), ...after.keys()]);

        for (const id of ids) {
            if (before.get(id) !== after.get(id)) {
                this.markChanged(`option:${id}`);
            }
        }
    }

    /**
     * Applies the agent's answer to a change to what the session offers. False when the answer still shows another value. The answer
     * lists every option, but a value another option changed after `since` is newer than the answer's copy of it (a late answer can
     * arrive after the agent's own update), so that value stays.
     */
    private applyOptionAnswer(optionId: string | undefined, valueId: string, answer: unknown, since: number): boolean {
        if (optionId === undefined) {
            this.offered = withCurrentMode(this.offered, valueId, this.options.process.scrub);

            return true;
        }

        // The answer lists every option with its new value; one that is not a list means only this value moved. A list that holds
        // no usable option is not that: it confirms nothing, and what is offered stays as it was.
        const sent = isRecord(answer) ? answer.configOptions : undefined;
        const listed = configOptionsOf(sent, this.options.process.scrub);

        if (sent !== undefined && listed === undefined) {
            return false;
        }

        const previous = this.offered.configOptions ?? [];
        const next = listed === undefined ? withOptionValue(this.offered, optionId, valueId).configOptions : this.merged(listed, previous, optionId, since);

        this.markConfigChanges(previous, next);
        this.offered = { ...this.offered, ...(next !== undefined && { configOptions: next }) };

        return listed === undefined || listed.find((option) => option.id === optionId)?.currentValue === valueId;
    }

    /**
     * The answer's full list, corrected by what the agent observed after `since`: the requested option takes the answer, and an
     * option another observation changed keeps that newer entry, or is dropped when that observation removed it. An option that
     * observation added, which the answer does not list, is kept.
     */
    private merged(listed: AgentOption[], previous: AgentOption[], optionId: string, since: number): AgentOption[] {
        const newer = (id: string): boolean => this.changedSince(`option:${id}`, since);
        const kept: AgentOption[] = [];
        const listedIds = new Set<string>();

        for (const option of listed) {
            listedIds.add(option.id);

            if (option.id === optionId || !newer(option.id)) {
                kept.push(option);
            } else {
                const current = previous.find((entry) => entry.id === option.id);

                if (current !== undefined) {
                    kept.push(current);
                }
            }
        }

        for (const option of previous) {
            if (!listedIds.has(option.id) && newer(option.id)) {
                kept.push(option);
            }
        }

        return kept;
    }

    /** Whether what the session offers now shows the value asked for. */
    private showsValue(optionId: string | undefined, valueId: string): boolean {
        if (optionId === undefined) {
            return this.offered.modes?.current === valueId;
        }

        return this.offered.configOptions?.find((option) => option.id === optionId)?.currentValue === valueId;
    }

    /** The agent's session: the saved one when asked for and loadable, else a new one (`reattach` says which, and why not). */
    private async openAgentSession(): Promise<string> {
        const { folder, forkSessionId, resumeSessionId, startupTimeoutMs } = this.options;

        if (forkSessionId !== undefined) {
            return await this.forkAgentSession(forkSessionId);
        }

        if (resumeSessionId === undefined) {
            return await this.openFresh(folder, startupTimeoutMs);
        }

        // No `session/load` frame goes to an agent that did not say it loads them.
        this.startupPhase = "loading";

        if (isAvailable(capabilityOf(this.report, "sessions.load"))) {
            try {
                // The answer is the agent's current state. What it sent while the session loaded is the history it replayed, so it
                // is not carried over: an option the answer does not name is not offered.
                const answer = await loadSession(this.connection, resumeSessionId, folder, this.mcpServers, this.loadWatch, this.options.withoutProject?.sessionMeta);

                this.offered = optionsOf(answer, this.options.process.scrub);
                this.applyStartupReads(resumeSessionId, this.startupReads);
                this.guard.mode.opened(resumeSessionId);
                this.startModel?.hear(resumeSessionId, "answer", isRecord(answer) ? answer : {});
                // The answer's options already show the model the session runs on now (reported to the backend with the rest); the person is told once.
                this.modelNotice = modelChangeNotice(answer, this.options.process.scrub);
                this.reattach = { loaded: true };

                return resumeSessionId;
            } catch (error) {
                // No new session for this one: it would hand the conversation to the first model of another provider. The saved session stays as it is.
                if (error instanceof ModelUnavailableError) {
                    throw error;
                }

                // The agent's own error can quote its environment: the backend is told that it failed (a code), not its text.
                this.reattach = { loaded: false, reason: "load_failed" };
                this.offered = {};
                // What the failed load read is not the fresh session's: its buffered usage is dropped, not carried into it.
                this.startupUsage = undefined;
                this.heardTitle = undefined;
            }
        } else {
            this.reattach = { loaded: false, reason: "load_unsupported" };
        }

        this.startupPhase = "opening";

        return await this.openFresh(folder, startupTimeoutMs);
    }

    private async openFresh(folder: string, timeoutMs?: number): Promise<string> {
        const { response, sessionId } = await openNewSession(this.connection, folder, timeoutMs, this.mcpServers, this.options.withoutProject?.sessionMeta);

        if (this.isWithoutProject) {
            this.tell(WITHOUT_PROJECT_NOTE, { onTold: () => {} });
        }

        return this.adoptOpened(sessionId, response);
    }

    /**
     * Names the session before its first prompt, so the agent asks no model for a name (`SESSION_TITLE`). A name it has is kept. Answers whether the agent took it:
     * where it did not, the session counts as one that may search.
     */
    private async nameSession(sessionId: string): Promise<boolean> {
        try {
            await setSessionTitle(this.connection, sessionId, this.heardTitle ?? SESSION_TITLE);

            return true;
        } catch (error) {
            this.options.log?.(`the agent did not name its session: ${this.options.process.scrub((error as Error).message)}`);

            return false;
        }
    }

    /** Puts a chat that the person did not begin in the mode in which its agent asks them. One an agent asked for does not open in any other. */
    private async takeAskingMode(agentSessionId: string): Promise<void> {
        const { agentLabel, forkSessionId, hasToAsk, resumeSessionId } = this.options;
        const isOriginChat = this.options.isOriginChat?.(agentSessionId, { from: resumeSessionId ?? forkSessionId, isFork: forkSessionId !== undefined }) === true;

        if (isOriginChat || hasToAsk === true) {
            await this.guard.takeMode();
        }

        if (hasToAsk === true && !this.guard.mode.asks) {
            throw new Error(`${agentLabel} could not be put in a mode in which it asks you first, so it was not started`);
        }
    }

    /** Puts the opened session on the model it was started for, or ends the start (`start-model-taker.ts`). */
    private async takeStartModel(startModel: StartModelTaker, sessionId: string): Promise<void> {
        const configOptions = await startModel.take(
            sessionId,
            async ({ optionId, valueId }) => {
                const { said } = this.guard.mode;
                const answer = await setConfigOption(this.connection, sessionId, optionId, valueId);

                // It lists the mode too, and another model can have changed that.
                this.guard.mode.answered(answer, { isNewest: true, since: said, value: undefined });

                return answer;
            },
        );

        // What a new session sent since its answer.
        this.applyStartupReads(sessionId, this.startupReads);

        if (configOptions !== undefined) {
            this.offered = { ...this.offered, configOptions };
        }
    }

    /** A fresh or forked session's answer: its options, between what the agent sent for the session before the answer and what it sent right behind it. */
    private adoptOpened(sessionId: string, answer: Record<string, unknown>): string {
        this.applyStartupReads(sessionId, this.readsBeforeAnswer);
        this.offered = { ...this.offered, ...optionsOf(answer, this.options.process.scrub) };
        this.applyStartupReads(sessionId, this.startupReads);
        this.guard.mode.opened(sessionId);
        this.startModel?.hear(sessionId, "answer", answer);

        return sessionId;
    }

    /** A fork of the agent's session `source` when it said it forks them, else a new session (`fork` says which, and why not). */
    private async forkAgentSession(source: string): Promise<string> {
        const { folder, startupTimeoutMs } = this.options;

        // No `session/fork` frame goes to an agent that did not say it forks them, nor while the source is in the middle of a turn: that turn
        // would be in the fork's agent session and not in the chat copied for it, which the backend could not have seen when it began the fork.
        if (this.options.forkSourceBusy?.(source) === true) {
            this.fork = { forked: false, reason: "fork_failed" };
        } else if (isAvailable(capabilityOf(this.report, "sessions.fork"))) {
            try {
                const forked = await forkSession(this.connection, source, folder, this.mcpServers);

                // An answer naming the source is not a fork: prompting it would write into the session the fork must leave alone.
                if (forked.sessionId === source) {
                    throw new Error("the agent did not fork the session");
                }

                this.fork = { forked: true };

                return this.adoptOpened(forked.sessionId, forked.answer);
            } catch {
                // The agent's own error can quote its environment: the backend is told that it failed (a code), not its text.
                this.fork = { forked: false, reason: "fork_failed" };
            }
        } else {
            this.fork = { forked: false, reason: "fork_unsupported" };
        }

        return await this.openFresh(folder, startupTimeoutMs);
    }

    /** The answer that opens a session, as it arrives: what the agent says of the session behind it is newer, also when it comes in one piece with it. */
    private onOpeningAnswer(method: string, params: unknown, result: unknown): void {
        const isLoaded = method === METHOD.loadSession;
        const names = isLoaded ? params : result;

        if (!(isLoaded || method === METHOD.newSession || method === METHOD.forkSession) || !isRecord(names) || typeof names.sessionId !== "string") {
            return;
        }

        const { sessionId } = names;

        this.guard.mode.openingAnswered(sessionId, result, { isLoaded });

        if (isLoaded) {
            this.startupPhase = "loaded";
        } else {
            this.readsBeforeAnswer.set(sessionId, this.startupReads.get(sessionId) ?? []);
            this.startupReads.delete(sessionId);
        }
    }

    /** Applies what startup kept for the session, in the order it came. What it kept for others is dropped with it. */
    private applyStartupReads(sessionId: string, kept: Map<string, StartupRead[]>): void {
        const reads = kept.get(sessionId) ?? [];

        kept.clear();

        for (const read of reads) {
            this.applyStartupRead(sessionId, read);
        }
    }

    /** Applies one update startup kept: an option list or mode is taken now, and the newest valid usage report is kept for `start` to report. */
    private applyStartupRead(sessionId: string, read: StartupRead): void {
        if (read.kind === "config") {
            this.offered = { ...this.offered, configOptions: read.configOptions };
        } else if (read.kind === "mode") {
            this.offered = withCurrentMode(this.offered, read.modeId, this.options.process.scrub);
        } else {
            // The cost is cumulative: a report that leaves it out keeps the cost the buffered report carried, as `retainStartupRead` does.
            // Only a buffered report of this same session counts: a failed load's cost is not the fresh session's.
            const buffered = this.startupUsage?.sessionId === sessionId ? this.startupUsage.update.cost : undefined;
            const cost: unknown = read.usage.cost ?? buffered;

            this.startupUsage = { sessionId, update: { sessionUpdate: "usage_update", ...read.usage, ...(cost !== undefined && { cost }) } };
        }
    }

    /**
     * Keeps one read for a fresh session, whose id is not known yet. A newer read of the same kind for the same id replaces the older
     * one (only the latest counts), and the ids are capped: the most recently updated ones stay.
     */
    private retainStartupRead(sessionId: string, read: StartupRead): void {
        const previous = this.startupReads.get(sessionId) ?? [];
        // The agent's cost is cumulative: a usage report that leaves it out keeps the cost reported before it, as the live path does.
        const carried = read.kind === "usage" ? withCarriedUsageCost(previous, read) : read;
        const kept = previous.filter((entry) => entry.kind !== read.kind);

        this.startupReads.delete(sessionId);

        if (this.startupReads.size >= MAX_STARTUP_SESSIONS) {
            const [oldest] = this.startupReads.keys();

            if (oldest !== undefined) {
                this.startupReads.delete(oldest);
            }
        }

        this.startupReads.set(sessionId, [...kept, carried]);
    }

    /** Tells the backend what the agent offers now (it keeps the newest of each field and sends them in one post). */
    private reportOptions(): void {
        // The backend hears of the session once it is open, with all of them.
        if (this.status === "starting") {
            return;
        }

        const options = resolveOptions(this.offered);

        if (Object.keys(options).length > 0) {
            this.observe((observer) => observer.sessionState?.(this.id, options));
        }
    }

    /** Drops the prompts still waiting. The ones the backend queued are told their turn was cancelled, so no stream waits on them. */
    private dropQueue(reason: StopReason | "failed" = "cancelled", error?: string, resetAt?: number): void {
        const dropped = [...this.queue];

        this.queue.length = 0;
        this.queueDrops += 1;

        for (const entry of dropped) {
            entry.onDropped?.(reason);
            this.dropEntry(entry, reason, error, resetAt);
        }
    }

    /** A prompt that will not run: its caller is told, and a backend-queued turn's stream ends. */
    private dropEntry(entry: QueuedPrompt, reason: StopReason | "failed", error?: string, resetAt?: number): void {
        entry.onTurn?.(undefined);

        if (entry.turnId === undefined) {
            return;
        }

        const { turnId } = entry;

        this.observe((observer) => observer.turnEnded(this.id, turnId, reason, error, { neverSent: true, ...(resetAt !== undefined && { resetAt }) }));
    }

    /** What {@link send}'s `beforeRun` decides for the prompt at the head of the queue. The session stays busy meanwhile, so nothing starts ahead of it. */
    private async runChecked(next: QueuedPrompt & { beforeRun: () => Promise<void> }): Promise<void> {
        const drops = this.queueDrops;
        let refusal: unknown;

        try {
            await next.beforeRun();
        } catch (error) {
            refusal = error;
        }

        // A stop that came while it was judged drops the queue, which no longer holds this prompt: it is dropped here, and the session is freed.
        const stopped = this.status === "ended" || this.queueDrops !== drops;

        if (refusal !== undefined && !stopped) {
            this.options.log?.(`[acp] a queued prompt was not sent: ${refusal instanceof Error ? refusal.message : "refused"}`);
        }

        if (refusal !== undefined || stopped) {
            this.dropEntry(next, "cancelled");
            this.startNext();

            return;
        }

        this.status = "idle";
        this.run(next);
    }

    /** The session's notice, once, as the first words of the first reply: the same path the agent's own text takes, so the window and the backend show it alike. */
    private sayNotice(turn: Turn): void {
        // The options' notice (the gateway route) first, then what loading the saved session changed: each is the app's own line.
        const lines = [this.options.notice, this.modelNotice].filter((line): line is string => line !== undefined);

        if (lines.length === 0 || this.noticeSaid) {
            return;
        }

        this.noticeSaid = true;
        turn.append("text", `${lines.join("\n\n")}\n\n`);
    }

    private sayNotes(turn: Turn): void {
        if (this.unsaidNotes.length === 0) {
            return;
        }

        // On lines of its own also in the middle of what the agent is saying.
        const lines = `${turn.text === "" ? "" : "\n\n"}${this.unsaidNotes.map(({ note }) => note).join("\n\n")}\n\n`;

        // A reply near its limit would show them cut: a later turn's says them.
        if (!turn.appendWhole(lines)) {
            return;
        }

        for (const { onSaid } of this.unsaidNotes) {
            onSaid();
        }

        this.unsaidNotes.length = 0;
    }

    /** The agent answered a prompt that held these, the oldest untold ones: it has heard them. */
    private settleNotes(notes: ReadonlyArray<{ onTold: () => void }>): void {
        this.untoldNotes.splice(0, notes.length);

        for (const { onTold } of notes) {
            onTold();
        }
    }

    private run({ asWritten, context, handoff, holdToAsking, keepStanding, keyWords, onTurn, origin, prompt, turnId, typed }: QueuedPrompt): void {
        const turn = new Turn(prompt, this.options.process.scrub, turnId, handoff, false, this.options.process.secretLength);

        turn.isAsWritten = asWritten === true || origin !== undefined || handoff !== undefined || (keepStanding === true && this.asWritten.standing);

        turn.origin = origin;
        turn.holdsKeyWords = keyWords === true;
        turn.goesOnWithUntyped = origin === undefined && this.guard.goesOnWithUntyped({ isContinue: keepStanding === true || isContinuePrompt(prompt), isSaid: holdToAsking === true });

        this.ownTurnsInARow = 0;
        this.begin(turn);
        this.observe((observer) => {
            observer.turnStarted(this.id, turn.id, this.options.process.scrub(prompt), { carriesHandoff: handoff !== undefined, typed: typed === true && origin === undefined });
        });
        onTurn?.(turn.id);
        this.adoptOpenCalls(turn);
        this.resumeHeld();
        this.options.onChange();
        this.guidanceSent ||= context !== undefined;
        void this.prompt(turn, context);
    }

    /** A message was taken. One that is no run's makes the chat somebody's, from here on. */
    private noteSender(origin: OriginPrompt | undefined): void {
        if (origin?.kind !== "unattended") {
            this.writtenBy = "somebody";
            this.options.onRun?.("taken");
        } else if (this.writtenBy !== "somebody") {
            this.writtenBy = "run";
        }
    }

    private noteBegins({ origin }: Turn): void {
        if (origin?.kind === "unattended") {
            this.options.onRun?.("begins");
        }
    }

    /** What every turn begins with, whoever began it. The caller tells the observer. */
    private begin(turn: Turn): void {
        if (this.options.observer !== undefined && this.options.folderIsRemote !== true) {
            this.changes.set(turn, new TurnChanges(this.options.folder, this.options.process.scrub));
        }

        this.turns.push(turn);
        this.current = turn;
        this.status = "busy";
        this.sayNotice(turn);
        this.sayNotes(turn);
        this.cancelRequested = false;
        this.options.lifecycle?.turnStarted();
    }

    /** `session/prompt`: its response is the end of the turn. The guidance is only in the request, never in `turn`. */
    private async prompt(turn: Turn, context?: string): Promise<void> {
        if (this.options.link !== undefined && !(await this.awaitLinkedServer(turn, this.options.link))) {
            return;
        }

        // The turn is already started (the backend has its `turn_start`) and the session is busy: the folder is recorded before the agent hears the prompt.
        // A session that records nothing hands the prompt over in the same tick, as it always did.
        if (this.recordsTurns()) {
            this.unsent = turn;

            if (!(await this.recordBefore(turn))) {
                return;
            }
        }

        const looked = turn.origin === undefined ? undefined : await this.lookAtProject(turn, turn.origin);

        if (looked?.isOver === true) {
            return;
        }

        // Settled only once the agent answered: a prompt that failed, or a session that ended under it, leaves them owed.
        const notes = turn.user.startsWith("/") ? [] : [...this.untoldNotes];
        const given = this.textFor(turn, promptText(turn, notes));
        const project = looked?.project;
        const change = this.asWritten.changeFor(turn.isAsWritten);

        if (change !== undefined && !(await this.isReadyAfter(change, turn, { given, project }))) {
            return;
        }

        // The last thing before the agent hears it: nothing may be awaited between this and the request.
        if (!this.mayLeave(turn, { given, project })) {
            return;
        }

        turn.leave();
        this.asWritten.leaves(turn.isAsWritten);
        this.runTurn.begins(turn);

        this.noteBegins(turn);

        try {
            this.hasActedSincePrompt = false;
            turn.startClock();

            const response = await this.askAgent(turn, given, context);

            this.answered = turn;
            this.settleNotes(notes);

            this.countTaken(response);

            const reason = isRecord(response) ? response.stopReason : undefined;

            // The agent answered, so a cancel's grace period is over: its timer must not end a stopped agent while the killed
            // commands' results are awaited below.
            if (this.current === turn) {
                clearTimeout(this.cancelTimer);
                this.cancelTimer = undefined;
            }

            // A command the cancel killed, or the agent released, may report how it ended only after the agent's answer. The turn
            // is sealed once that is recorded, or after a bounded wait, so the command's last output still reaches the turn.
            await this.terminals?.settleKilled(turn.id, KILLED_TERMINAL_WAIT_MS);

            await this.lookAfterOrigin(turn);

            this.finishAnswered(turn, response, reason);
        } catch (error) {
            await this.promptFailed(turn, error);
        }
    }

    /** Hands the agent the prompt and waits for its answer. The person's rules end with that, before the turn is over: its commands and its folder are looked after first. */
    private async askAgent(turn: Turn, given: string, context: string | undefined): Promise<unknown> {
        const guidance = context === undefined ? undefined : this.asWritten.guidanceOf(context);

        try {
            return await this.connection.request(METHOD.prompt, promptParams(this.agentSessionId, given, guidance));
        } finally {
            this.runTurn.end();
            // The agent is done, well or not: what is looked after from here on is not part of its turn's length.
            turn.clock?.stop();
        }
    }

    /**
     * The agent acts although no turn runs: a turn of its own begins, so the thread shows what it does and the person is asked what it asks.
     * Undefined, and nothing begins, while the session is not free, before its first prompt (a greeting, or a loaded session's late history), for a
     * while after a Stop, and while a move holds it. Nothing is recorded of the folder: the agent is already at work, so its state is not "before".
     */
    private startOwnTurn(): Turn | undefined {
        if (this.status !== "idle" || this.turns.length === 0 || Date.now() < this.quietUntil || this.options.heldForMove?.() === true) {
            return undefined;
        }

        const turn = new Turn("", this.options.process.scrub, undefined, undefined, true, this.options.process.secretLength);
        const { link } = this.options;

        this.guard.beginOwnTurn(turn);
        this.runTurn.begins(turn);
        turn.startClock();

        this.spokeLast = false;
        this.ownTurnAt = Date.now();
        this.ownTurnsInARow += 1;
        this.forgetOldOwnTurns();
        this.begin(turn);
        this.observe((observer) => observer.ownTurnStarted?.(this.id, turn.id));

        if (link !== undefined) {
            link.ownTurn();
            this.tellLinkedServer(turn, link);
        }

        this.adoptOpenCalls(turn);
        this.resumeHeld();
        this.options.onChange();
        this.guard.stopIfModeLeft();

        return turn;
    }

    /** Counts the agent's quiet anew: its own turn is over once it has said and done nothing for a while. Not while it waits for the person. */
    private watchOwnTurn(): void {
        const turn = this.current;

        clearTimeout(this.ownTurnTimer);

        if (turn?.own !== true) {
            return;
        }

        turn.clock?.heard();

        if (this.cancelRequested || this.isWaiting()) {
            return;
        }

        const now = { inARow: this.ownTurnsInARow, isWorking: this.worksOn(turn), spokeLast: this.spokeLast };

        this.ownTurnTimer = setTimeout(() => {
            this.finishOwnTurn(turn, false);
        }, quietMs(this.options.ownTurnTimes ?? OWN_TURN_TIMES, now));
    }

    /** Whether the person is being asked something. */
    private isWaiting(): boolean {
        return this.pendingPermissions.size > 0 || this.pendingQuestions.size > 0;
    }

    /** Whether a call of the turn, or a request of the agent (a command it waits for), is still open. */
    private worksOn(turn: Turn): boolean {
        return this.openRequests.size > 0 || turn.tools.some((tool) => tool.status === "pending" || tool.status === "in_progress");
    }

    /** `handOver`: another turn follows at once, and what the agent still asks and runs goes on in it. */
    private finishOwnTurn(turn: Turn, handOver: boolean): void {
        const failure = this.options.link?.failure;

        if (handOver && !this.cancelRequested) {
            turn.handOver();
        }

        turn.clock?.stopAtLastHeard();
        this.finishTurn(turn, failure === undefined ? "end_turn" : "failed", failure);

        // Set last: the end above frees the session, which forgets a turn that nothing came to take over.
        if (turn.isHandedOver) {
            this.takenOver = turn;
        }
    }

    /** No answer follows a Stop of a turn of the agent's own: its length ends at the Stop, or at its last word where it only waits out its quiet. */
    private stopOwnClock(turn: Turn): void {
        if (!turn.own) {
            return;
        }

        if (this.worksOn(turn) || this.isWaiting()) {
            turn.clock?.stop();
        } else {
            turn.clock?.stopAtLastHeard();
        }
    }

    private async stopOwnTurn(turn: Turn): Promise<void> {
        this.closing = turn;
        await this.terminals?.settleKilled(turn.id, KILLED_TERMINAL_WAIT_MS);
        this.finishTurn(turn, "cancelled");
    }

    /** The next turn is known, or the session is free: what waited for that goes on. */
    private resumeHeld(): void {
        const waiters = [...this.turnWaiters];
        const acts = [...this.heldActs];

        this.turnWaiters.length = 0;
        this.heldActs.length = 0;

        for (const resume of waiters) {
            resume();
        }

        for (const update of acts) {
            this.applyUpdate(update);
        }

        // What was applied may have opened a call or ended with words, and that is what the quiet is counted by.
        this.watchOwnTurn();
    }

    /**
     * The calls still open in the turn that `turn` took over are reported here from now on, since the other one takes nothing more, and a Stop of `turn` ends
     * the commands they show.
     */
    private adoptOpenCalls(turn: Turn): void {
        const from = this.takenOver;

        this.takenOver = undefined;

        if (from === undefined) {
            return;
        }

        const open = from.tools.filter(({ status }) => status === "pending" || status === "in_progress");

        for (const tool of open) {
            from.tools.splice(from.tools.indexOf(tool), 1);
            turn.tools.push(tool);
            this.toolOwner.set(tool.id, turn);
            this.adoptedCalls.add(tool.id);
            this.moveAdoptedTerminal(tool.id);
            this.observeTool(tool);
        }
    }

    private moveAdoptedTerminal(toolId: string): void {
        const terminalId = this.toolTerminal.get(toolId);
        const owner = this.toolOwner.get(toolId);

        if (terminalId !== undefined && owner !== undefined && this.adoptedCalls.has(toolId)) {
            this.terminals?.moveToTurn(terminalId, owner.id);
        }
    }

    private forgetOldOwnTurns(): void {
        const own = this.turns.filter((turn) => turn.own);
        const [oldest] = own;

        if (oldest === undefined || own.length < MAX_KEPT_OWN_TURNS) {
            return;
        }

        this.turns.splice(this.turns.indexOf(oldest), 1);

        // Its calls would keep it, and all it said, for the length of the session.
        for (const { id } of oldest.tools) {
            this.tools.delete(id);
            this.toolOwner.delete(id);
            this.adoptedCalls.delete(id);
        }
    }

    /**
     * The turn a request of the agent's is asked in: the one that runs, a turn of the agent's own when none does, or, while one turn ends and the next
     * has not begun, whichever comes. Undefined when nobody is to be asked: the turn was stopped, or the session is over.
     */
    private turnToAskIn(): Promise<Turn | undefined> | Turn | undefined {
        if (this.current !== undefined) {
            return this.cancelRequested || this.status !== "busy" ? undefined : this.current;
        }

        if (this.status !== "busy") {
            return this.startOwnTurn();
        }

        return Date.now() < this.quietUntil ? undefined : this.nextTurnToAskIn();
    }

    private async nextTurnToAskIn(): Promise<Turn | undefined> {
        await new Promise<void>((resolve) => {
            this.turnWaiters.push(resolve);
        });

        return await this.turnToAskIn();
    }

    /** Counts what the answered prompt took, when the agent says it. */
    private countTaken(response: unknown): void {
        const turns = turnTokensOf(response);

        if (turns !== undefined) {
            void this.reportEstimate(turns);
        }
    }

    /**
     * An agent that says what a prompt took and never what it cost: about what the session cost goes out with its last usage report. `turns` is
     * undefined for a prompt that took what nobody can say: the session then has no estimate any more, and one that is shown is taken back.
     */
    private async reportEstimate(turns: TurnTokens[] | undefined): Promise<void> {
        // The agent's own figure stands: an estimate never replaces it.
        if (this.lastUsage?.cost !== undefined) {
            return;
        }

        let amount: number | undefined;

        try {
            amount = await this.options.estimateCost?.({ loaded: this.reattach?.loaded === true, nativeSessionId: this.agentSessionId }, turns);
        } catch (error) {
            // Nobody waits for it. Without an amount one that is shown is taken back: the sum it stood for is not whole any more.
            this.options.log?.(`[acp] a cost was not estimated: ${error instanceof Error ? error.message : "unknown"}`);
        }

        const { lastUsage } = this;

        if (lastUsage === undefined || lastUsage.cost !== undefined || (amount === undefined && !this.isEstimateShown)) {
            return;
        }

        this.isEstimateShown = amount !== undefined;

        const usage: AgentUsage
            = amount === undefined ? { ...lastUsage, noEstimate: true } : { ...lastUsage, cost: { amount, currency: "USD", estimated: true } };

        this.observe((observer) => observer.sessionState?.(this.id, { usage }));
    }

    /** The agent answered `session/prompt`: the turn ends with its stop reason, or as failed when the answer says the model gave none. */
    private finishAnswered(turn: Turn, response: unknown, reason: unknown): void {
        const linkFailure = this.cancelRequested ? undefined : this.options.link?.failure;

        // An agent may end its turn as if all was well once its server is gone.
        if (linkFailure !== undefined) {
            this.finishTurn(turn, "failed", linkFailure);

            return;
        }

        const failureReason = turnFailureReason(response);

        if (failureReason === undefined) {
            this.finishTurn(turn, STOP_REASONS.has(reason as StopReason) ? (reason as StopReason) : "end_turn");

            return;
        }

        // The agent's loop guard (an arm of the eval) names itself in the reason: the run records that apart from the words.
        if (failureReason === "loop") {
            turn.stopBy("loop");
        }

        this.finishTurn(turn, "failed", turnFailureSentence(failureReason));
    }

    /** The agent answered `session/prompt` with an error, or its output closed. */
    private async promptFailed(turn: Turn, error: unknown): Promise<void> {
        // It says nothing of what it took. One that took nothing changes no sum.
        if (this.hasActedSincePrompt) {
            void this.reportEstimate(undefined);
        }

        // Two failures are not the agent's: its account is out of quota, or its linked server is gone. The turn ends and the session goes on.
        if ((await this.endOnUsageLimit(turn, error)) || (await this.endOnLinkFailure(turn, error))) {
            return;
        }

        // The agent answered this one prompt with an error and is still there (a tool or a request it could not finish): the turn failed, the
        // session did not, as for the usage limit. A closed output or an error that says the session itself is gone ends it, below.
        if (this.status !== "ended" && error instanceof RpcError && !sessionGone(error)) {
            await this.settleRefused(turn);
            // An agent may echo part of what it was sent in its error, and the guidance is not the person's to have saved or shown.
            this.finishTurn(turn, "failed", this.guidanceSent ? GUIDED_PROMPT_FAILED : this.options.process.scrub(error.message), true);

            return;
        }

        // A closed output from an agent with an out-of-memory kill in its scope: whether that kill was the agent is told by its exit, and
        // `watchExit` then ends the session, this turn included, with that reason.
        if (this.status !== "ended" && this.options.process.hadOomKill?.() === true) {
            await this.exitStatus();
        }

        // An ended session has already said why. Otherwise the output closed or the agent said its session is gone: this
        // turn failed, and the session with it. Wait for the exit, which knows the reason.
        if (this.status !== "ended") {
            turn.end("failed");
            this.current = undefined;
            // An agent may echo part of what it was sent in its error, and the guidance is not the person's to have saved or shown.
            const failure = this.guidanceSent ? GUIDED_PROMPT_FAILED : (error as Error).message;

            this.closeChildren(turn, "failed");
            void this.observeEnd(turn, this.options.process.scrub(failure));
            await this.exitStatus();
            this.end(failure, "agent_ended");
        }
    }

    /** The account is out of quota, not the agent broken: the turn ends as that and the session stays open. False for any other failure. */
    private async endOnUsageLimit(turn: Turn, error: unknown): Promise<boolean> {
        const limit = usageLimitOf(error);

        if (limit === undefined || this.status === "ended") {
            return false;
        }

        await this.settleRefused(turn);
        turn.reachLimit(limit.resetAt);
        // As for any failure: an agent's error may quote guidance it was sent.
        this.finishTurn(turn, "usage_limit", this.guidanceSent ? undefined : this.options.process.scrub((error as Error).message));

        return true;
    }

    /**
     * The linked server broke off or did not come back: the agent answered with its own error for that, and is not broken. The turn ends with the
     * reason and what it wrote so far, and the session stays open for the next message. False for any other failure, and for an agent that is gone.
     */
    private async endOnLinkFailure(turn: Turn, error: unknown): Promise<boolean> {
        const failure = this.options.link?.failure;

        if (failure === undefined || this.status === "ended" || !(error instanceof RpcError)) {
            return false;
        }

        await this.settleRefused(turn);
        this.finishTurn(turn, "failed", failure);

        return true;
    }

    /** What a turn the agent gave up leaves behind, as a Stop does: a command it started must not run on behind a turn that is over. */
    private async settleRefused(turn: Turn): Promise<void> {
        if (this.current === turn) {
            clearTimeout(this.cancelTimer);
            this.cancelTimer = undefined;
        }

        // As a Stop does: a command the turn started must not run on behind a turn that is over, nor one start while the killed ones report.
        this.closing = turn;
        this.options.gate.cancelSession(this.id);
        this.options.questions?.cancelSession(this.id);
        this.terminals?.killTurn(turn.id);
        await this.terminals?.settleKilled(turn.id, KILLED_TERMINAL_WAIT_MS);
        // The agent reports nothing more for this turn.
        this.settleOpenTools();
    }

    /**
     * Holds the prompt until the linked server can be asked. Resolves false when the turn is over before that: stopped, the session ended, or
     * the server did not come back in time. The agent then never hears the prompt.
     */
    private async awaitLinkedServer(turn: Turn, link: SessionLink): Promise<boolean> {
        this.unsent = turn;

        const wait = new AbortController();

        this.linkWait = wait;
        this.tellLinkedServer(turn, link);

        const failure = await link.ready(wait.signal);

        this.linkWait = undefined;

        if (this.status === "ended" || this.current !== turn) {
            return false;
        }

        this.unsent = undefined;

        if (failure !== undefined || this.cancelRequested) {
            this.finishTurn(turn, this.cancelRequested ? "cancelled" : "failed", failure);

            return false;
        }

        return true;
    }

    private tellLinkedServer(turn: Turn, link: SessionLink): void {
        const tell = (isWaiting: boolean): void => {
            // A request the agent gave up on can end after its turn.
            if (this.current !== turn) {
                return;
            }

            this.waitsForServer = isWaiting;
            this.observe((observer) => observer.linkedServer?.(this.id, turn.id, isWaiting));
            this.options.onChange();
        };

        // Said once for every turn, so its reply is known to come from the person's own server.
        tell(false);
        link.listen(tell);
    }

    /** Whether `turn` no longer runs, so an answer that arrives for it authorizes nothing. */
    private isOver(turn: Turn): boolean {
        return this.current !== turn || this.cancelRequested || this.closing === turn || this.status !== "busy";
    }

    /** Whether this session's turns are recorded: it has a recorder, the backend hears about it, and its folder is on this computer. */
    private recordsTurns(): boolean {
        return this.options.checkpoints !== undefined && this.options.observer !== undefined && this.options.folderIsRemote !== true;
    }

    /**
     * The state of the folder just before the prompt goes to the agent, posted right after the turn's start. Resolves false when the turn is over
     * before the prompt may go (a Stop or the end of the session during the capture): the prompt is then never sent. Never throws.
     */
    private async recordBefore(turn: Turn): Promise<boolean> {
        let event: CheckpointEvent | undefined;

        try {
            event = await this.options.checkpoints?.beforeTurn({ sessionId: this.id, turnId: turn.id });
        } catch {
            // A state that cannot be recorded is not a reason to hold the prompt back.
            event = undefined;
        }

        if (event !== undefined && !isSilent(event)) {
            this.checkpointed.add(turn);
            this.observe((observer) => observer.checkpoint?.(this.id, turn.id, event));
        }

        return this.isStillToSend(turn);
    }

    /** What the agent is given of `given`, a part of this turn's prompt. One that nobody typed stays as it came: it is refused when it names a command. */
    private textFor(turn: Turn, given: string): string {
        return turn.isAsWritten && turn.origin === undefined ? this.asWritten.textOf(given) : given;
    }

    /** What the guard says of the prompt as it is about to go out: of one nobody typed, of one that goes on with the work of such a prompt, and of any other. */
    private mayLeave(turn: Turn, prompt: { given: string; project: UnacceptedStanding | undefined }): boolean {
        // First: no mode and no trust lets a key's words through to Codex.
        if (this.guard.keepsKeyWordsBack(turn)) {
            return false;
        }

        if (turn.origin !== undefined) {
            return this.guard.takesPrompt(turn, turn.origin, prompt);
        }

        return turn.goesOnWithUntyped ? this.guard.takesContinued(turn) : this.guard.takesTyped(turn);
    }

    private async lookAfterOrigin(turn: Turn): Promise<void> {
        if (turn.origin !== undefined && !this.cancelRequested) {
            await this.guard.lookAfter(turn, turn.origin);
        }
    }

    /** Whether the prompt can go once the agent made the change it needs. One the agent does not get anyway is refused before that. */
    private async isReadyAfter(change: Change, turn: Turn, prompt: { given: string; project: UnacceptedStanding | undefined }): Promise<boolean> {
        const isKeptBack =
            this.guard.keepsKeyWordsBack(turn) ||
            (turn.origin === undefined ? turn.goesOnWithUntyped && this.guard.keepsContinuedBack(turn) : this.guard.keepsBack(turn, turn.origin, prompt));

        return !isKeptBack && (await this.isProjectTrusted(turn)) && (await this.takeAsWritten(turn, change));
    }

    /**
     * Whether the agent may start its own program again in this project, which the change makes it do. That reads the project's servers and runs its start hooks, as a start
     * does, so it is held to what a start is: files that came since and that the person did not trust keep the prompt here, the person's own too.
     */
    private async isProjectTrusted(turn: Turn): Promise<boolean> {
        if (this.isWithoutProject) {
            return true;
        }

        this.unsent = turn;

        try {
            await this.options.checkProject?.();
        } catch (error) {
            this.options.log?.(`the agent may not start again in its project: ${this.options.process.scrub((error as Error).message)}`);

            if (this.isStillToSend(turn)) {
                this.finishTurn(turn, "failed", isUntrustedProject(error) ? UNTRUSTED_FOR_CHAT : NOT_TAKEN_AS_WRITTEN);
            }

            return false;
        }

        return this.isStillToSend(turn);
    }

    /**
     * Has the agent take prompts as they are written, or as the person's own again (`as-written.ts`): it goes on in the same session, with its choices as they are. What it
     * left running in the background ends with that. A prompt is not sent to an agent that did not make the change: it could take somebody else's words for the person's.
     */
    private async takeAsWritten(turn: Turn, change: Change): Promise<boolean> {
        this.unsent = turn;

        const { said } = this.guard.mode;
        const choice = modeChoiceOf(this.offered);
        const mode = this.modeToKeep ?? choice?.current;
        // It judges each choice by those before it, and a model decides which efforts there are.
        const kept = [...(this.offered.configOptions ?? [])].toSorted((a, b) => Number(b.category === "model") - Number(a.category === "model"));

        // Said as well: an agent whose program did not start once has forgotten the session, and takes the mode from its history, which can be an older and wider one.
        this.modeToKeep = mode;

        try {
            const answer = await resumeSession(this.connection, {
                configOptions: kept.map(({ currentValue, id }) => {
                    return { configId: id, value: mode !== undefined && id === choice?.optionId ? mode : currentValue };
                }),
                cwd: this.options.folder,
                mcpServers: this.mcpServers,
                sessionId: this.agentSessionId,
                ...(change.meta !== undefined && { _meta: change.meta }),
            });

            this.guard.mode.answered(answer, { isNewest: true, since: said, value: undefined });

            const { configOptions } = optionsOf(answer, this.options.process.scrub);

            if (configOptions !== undefined) {
                this.markConfigChanges(this.offered.configOptions, configOptions);
                this.offered = { ...this.offered, configOptions };
                this.reportOptions();
            }

            // The person can pick one meanwhile (`pickMode`): which of the two the agent took last is not known then.
            if (this.modeToKeep !== mode || modeChoiceOf(this.offered)?.current !== mode) {
                throw new Error("it came back in another mode");
            }

            this.modeToKeep = undefined;
            change.ended(true);
        } catch (error) {
            change.ended(false);
            this.options.log?.(`the agent did not change how it takes a prompt: ${this.options.process.scrub((error as Error).message)}`);

            if (this.isStillToSend(turn)) {
                this.finishTurn(turn, "failed", NOT_TAKEN_AS_WRITTEN);
            }

            return false;
        }

        return this.isStillToSend(turn);
    }

    /** What the guard says of the project before a prompt nobody typed, or that the turn is over: a Stop came meanwhile, or the session ended. */
    private async lookAtProject(turn: Turn, origin: OriginPrompt): Promise<{ isOver: boolean; project?: UnacceptedStanding }> {
        this.unsent = turn;

        if (this.runTurn.isFirst(turn)) {
            await origin.rules?.prepare(this.options.folder);
        }

        const project = await this.guard.lookAtProject(origin);

        return { isOver: !this.isStillToSend(turn), project };
    }

    /** After a wait before the agent hears the prompt: whether it still is to. */
    private isStillToSend(turn: Turn): boolean {
        this.unsent = undefined;

        if (this.status === "ended" || this.current !== turn) {
            return false;
        }

        if (this.cancelRequested) {
            // A Stop came meanwhile: the agent was never given the prompt, so the turn ends here.
            this.finishTurn(turn, "cancelled");

            return false;
        }

        return true;
    }

    /** The state of the folder when the turn ended, posted before the turn's own end. Never throws. */
    private async recordAfter(turn: Turn): Promise<void> {
        if (!this.checkpointed.has(turn)) {
            return;
        }

        let event: CheckpointEvent | undefined;

        try {
            event = await this.options.checkpoints?.afterTurn(turn.id);
        } catch {
            event = undefined;
        }

        if (event !== undefined) {
            this.observe((observer) => observer.checkpoint?.(this.id, turn.id, event));
        }
    }

    /**
     * Why a start failed. An agent that exited has already said why (`end` ran from its exit). The agent's own error (also that of the
     * session it opens after a failed load or fork) and its stderr can quote guidance it holds: the sign-out answer and the version
     * refusal are the app's own text, and any other failure is then told in the app's words.
     */
    private startupFailure(error: unknown): string {
        // The refusal of a saved session's model, of the one a chat was started for or of the project is the app's own sentence: no stderr is added to it.
        const isRefusal = error instanceof ModelUnavailableError || error instanceof StartModelError || error instanceof ProjectNotAcceptedError;
        const stderr = isRefusal || this.guidanceSent ? "" : this.options.process.stderrTail().trim();
        const own = error instanceof AgentSignedOutError || error instanceof AgentVersionError || isRefusal;
        const reported = !own && this.guidanceSent ? STARTUP_FAILED : (error as Error).message;

        return this.endReason ?? `${reported}${stderr === "" ? "" : `: ${stderr}`}`;
    }

    private async stopProcess(): Promise<void> {
        try {
            await this.options.process.stop();
        } catch {
            // A group that cannot be signalled is not this session's to fix; it is already over.
        }

        this.processGone = true;
        // The folder it worked in may be free to clean now: the change callback is how the cleanup hears of it.
        this.options.onChange();
    }

    /** Resolves when the process exits, or shortly after the call if it has not. */
    private async exitStatus(): Promise<void> {
        let timer: ReturnType<typeof setTimeout> | undefined;

        await Promise.race([
            this.options.process.gone,
            new Promise((resolve) => {
                timer = setTimeout(resolve, EXIT_WAIT_MS);
            }),
        ]);
        clearTimeout(timer);
    }

    /** `agentError`: the agent answered the prompt with an error. Like a cancel, it may still flush that turn's output, and what waits would meet the same state. */
    private finishTurn(turn: Turn, reason: StopReason, error?: string, agentError = false): void {
        if (turn.stopReason !== undefined) {
            return;
        }

        const cancelled = this.cancelRequested || reason === "cancelled" || agentError;

        turn.end(this.endOf(turn, reason));
        this.observeUnanswered(turn);

        this.closeChildren(turn, reason);

        // A turn that changed files ends once the reads for them have; the next queued prompt waits for that, so its
        // turn does not start before this one's end is queued.
        const delivered = this.observeEnd(turn, this.guard.cutReasonOf(turn) ?? error, true);

        // A request the agent made during this turn and left unanswered must not stay answerable: an Allow now
        // would authorize something for a turn that is over. A queued turn asks for its own once it starts.
        this.options.gate.cancelSession(this.id);
        this.options.questions?.cancelSession(this.id);
        clearTimeout(this.cancelTimer);
        clearTimeout(this.ownTurnTimer);
        this.cancelTimer = undefined;
        this.current = undefined;
        this.options.lifecycle?.turnEnded();
        this.forgetToolOutput(turn);

        const settleMs = this.options.cancelSettleMs ?? DEFAULT_CANCEL_SETTLE_MS;

        // Also covers a prompt that arrives after this one ended, when the queue was still empty (`send`).
        this.settleUntil = cancelled ? Date.now() + settleMs : 0;
        // A stopped agent gets the time a Stop allows it to come to rest; one that goes on after that is shown again.
        this.quietUntil = reason === "cancelled" || this.cancelRequested ? Date.now() + this.cancelGraceMs : this.settleUntil;

        const settled = cancelled && this.queue.length > 0 ? sleep(settleMs) : undefined;

        // What waits would fail on the same spent account. It is held, not sent: a typed prompt goes back to the window's box.
        // Judged by what the agent said, not by how the turn is recorded: a Stop that keeps the queue must not start it on the spent account.
        if (reason === "usage_limit") {
            this.dropQueue("usage_limit", NOT_SENT_AT_LIMIT, turn.resetAt);
        } else if (agentError && !this.cancelRequested) {
            // Typed to follow a message that failed: not sent behind it. A Stop that kept the queue keeps it.
            this.dropQueue("failed", NOT_SENT_AFTER_FAILURE);
        }

        if (delivered === undefined && settled === undefined) {
            this.startNext();
        } else {
            void this.startNextAfter(delivered, settled);
        }
    }

    /**
     * Closes the agent's own children at a turn's end, and says whether all they sent was posted. Before that end is queued:
     * the turn's channel takes nothing after it. A child whose spawn call never reported its end is over with the turn: it
     * must not take output from a later one.
     */
    private closeChildren(turn: Turn, reason: StopReason): void {
        this.children.endAll(childEndOf(reason, this.cancelRequested));
        this.children.discardUnclaimed();

        const isWhole = !this.children.takeLost();

        this.observe((observer) => observer.childrenClosed?.(this.id, turn.id, isWhole));
    }

    /** How a turn that ends for `reason` is told: a Stop is the person's wish, one because the agent left its mode is a failure with that reason. */
    private endOf(turn: Turn, reason: StopReason | "failed"): StopReason | "failed" {
        if (this.guard.cutReasonOf(turn) !== undefined) {
            return "failed";
        }

        return this.cancelRequested ? "cancelled" : reason;
    }

    /** The session is free: the next queued prompt runs, or the window is told it is idle. */
    private startNext(): void {
        if (this.status === "ended") {
            return;
        }

        const next = this.queue.shift();

        if (next?.beforeRun !== undefined) {
            // Judged again first (a fork-hold answer that came while the turn ran may have lapsed): still busy until it is.
            this.options.onChange();
            void this.runChecked({ ...next, beforeRun: next.beforeRun });

            return;
        }

        this.status = "idle";
        this.heardAt = Date.now();

        if (next === undefined) {
            this.resumeHeld();
            this.takenOver = undefined;
            this.options.onChange();

            if (this.turns.at(-1)?.heldTo === "unattended") {
                this.options.onRun?.("rests");
            }
        } else {
            this.run(next);
        }
    }

    private async startNextAfter(...waits: (Promise<void> | undefined)[]): Promise<void> {
        await Promise.all(waits);
        this.startNext();
    }

    /** A turn cut off leaves no call running: the ones still open are told as stopped or failed. */
    private settleOpenTools(): void {
        for (const tool of this.tools.values()) {
            if (!(tool.status === "pending" || tool.status === "in_progress")) {
                continue;
            }

            tool.status = this.cancelRequested ? "cancelled" : "failed";
            this.observeTool(tool);
        }
    }

    private end(reason: string, end: SessionEnd): void {
        if (this.status === "ended") {
            return;
        }

        this.linkWait?.abort();

        const wasRunning = this.current;
        const said = this.options.process.scrub(reason);

        this.status = "ended";
        this.endReason = said;
        // An ended session replays nothing: what it buffered while it opened is dropped now, not kept with the session.
        this.earlyUpdates.length = 0;
        this.earlyReplacing.clear();
        this.earlyBytes = 0;
        this.earlyReplacingBytes = 0;
        this.heldActs.length = 0;
        clearTimeout(this.cancelTimer);
        clearTimeout(this.ownTurnTimer);
        this.connection.close(new Error(said));
        this.options.gate.cancelSession(this.id);
        this.options.questions?.cancelSession(this.id);
        this.options.connectedServers?.close(this.id);
        // An ended session never leaves its process behind, whatever ended it (an error answer, a closed
        // output, a cancel that went unanswered).
        this.stopping = this.stopProcess();

        // A turn the agent began itself has no answer to miss: one that was only waiting out the quiet is whole.
        if (wasRunning?.own === true && !this.cancelRequested && !this.worksOn(wasRunning) && !this.isWaiting()) {
            wasRunning.clock?.stopAtLastHeard();
            wasRunning.end("end_turn");
        }

        this.settleOpenTools();

        // The rows above read the terminals' results, so those go only now: no terminal outlives its session, and no printed
        // output stays in memory with the session object the manager keeps until it is removed.
        this.terminals?.releaseAll();
        this.toolOutput.clear();
        this.knownCalls.clear();
        this.toolTerminal.clear();

        if (wasRunning !== undefined) {
            this.closeChildren(wasRunning, "failed");
        }

        this.finishChildren();

        wasRunning?.end(this.endOf(wasRunning, "failed"));

        if (wasRunning !== undefined) {
            this.observeUnanswered(wasRunning);
            void this.observeEnd(wasRunning, this.guard.cutReasonOf(wasRunning) ?? said);
        }

        if (wasRunning?.heldTo === "unattended") {
            this.options.onRun?.("rests");
        }

        // Prompts the backend queued behind it will never run.
        this.dropQueue("failed", said);

        this.current = undefined;
        this.options.lifecycle?.turnEnded();
        this.options.lifecycle?.ended(this.isKeptOut);
        this.observe((observer) => observer.sessionEnded(this.id, end));
        this.resumeHeld();
        this.options.onChange();
    }

    /**
     * Drops what a turn's calls printed: once the turn's end is queued its channel takes nothing more, so a later report
     * of those calls is never posted, and keeping up to 64K characters per call for the whole session would only cost memory.
     */
    private forgetToolOutput(turn: Turn): void {
        for (const [toolId, owner] of this.toolOwner) {
            // One that another took over keeps what its open calls printed: they go on in the other.
            const goesOn = turn.isHandedOver && turn.tools.some(({ id, status }) => id === toolId && (status === "pending" || status === "in_progress"));

            if (owner !== turn || goesOn) {
                continue;
            }

            this.toolOutput.delete(toolId);
            this.toolTerminal.delete(toolId);
        }
    }

    /** What no spawn call claimed is dropped, and the session says what buffering cost it. */
    private finishChildren(): void {
        this.children.discardUnclaimed();

        const { dropped, peakBytes } = this.children.stats();

        if (peakBytes > 0 || dropped > 0) {
            this.options.log?.(`[acp-host] child output buffered before its parent: peak ${String(peakBytes)} bytes, ${String(dropped)} dropped`);
        }
    }

    /** A "no": the agent's reject option, or a cancel that did not come from stopping the turn. */
    private wasDeclined(params: Record<string, unknown>, outcome: PermissionOutcome): boolean {
        if (outcome.outcome === "cancelled") {
            return !this.cancelRequested;
        }

        return offeredOptions(params).some((option) => option.optionId === outcome.optionId && option.kind.startsWith("reject"));
    }

    /** The call the user said no to ends as declined here, whether or not the agent reports it afterwards. */
    private markDeclined(params: Record<string, unknown>): void {
        const toolCall = isRecord(params.toolCall) ? params.toolCall : {};
        const tool = this.callNamed(toolIdOf(toolCall.toolCallId));

        if (tool === undefined || tool.status === "completed" || tool.status === "failed") {
            return;
        }

        tool.status = "declined";
        this.observeTool(tool);
        this.options.onChange();
    }

    // ─── To the observer ───────────────────────────────────────────────────

    /** Persistence never changes what the session does: an observer that throws is ignored. */
    private observe(call: (observer: SessionObserver) => void): void {
        const { observer } = this.options;

        if (observer === undefined) {
            return;
        }

        try {
            call(observer);
        } catch {
            // The session carries on; the poster logs its own failures.
        }
    }

    /**
     * Hands the observer the text added since the last call. Text that would be scrubbed is held back by the
     * longest value's length until the turn ends, since a value split across two chunks is only recognised once
     * both have arrived; nothing the user asked to mask is posted.
     *
     * Only the end of the text is scrubbed per piece: everything before `span.from` was handed out masked and no value can reach across
     * it, so a long reply costs the length of the pieces, not their count times the reply.
     */
    private observeDelta(turn: Turn | undefined, field: "text" | "thought", final: boolean): void {
        if (turn === undefined || this.options.observer === undefined) {
            return;
        }

        const { scrub, secretLength } = this.options.process;
        const spans = this.sent.get(turn) ?? { text: newDeltaWindow(), thought: newDeltaWindow() };
        const span = spans[field];
        const raw = turn[field];

        this.sent.set(turn, spans);

        // The cap rewrote the text once, already masked and cut (`Turn.append`): what was handed out is counted in it from its start.
        if (turn.isCapped(field) && !span.capped) {
            span.capped = true;
            // The cut keeps the last `secretLength - 1` units back, so it can end before what was handed out: never count past the text.
            span.sent = Math.min(span.sent + span.base, raw.length);
            span.base = 0;
            span.from = 0;
        }

        if (secretLength === 0) {
            if (raw.length > span.sent) {
                const delta = raw.slice(span.sent);

                span.sent = raw.length;
                this.observe((observer) => (field === "text" ? observer.text(this.id, turn.id, delta) : observer.thought(this.id, turn.id, delta)));
            }

            return;
        }

        // Past the cap nothing is added, so there is nothing new to hand out and nothing to scan again.
        if (!final && raw.length === span.seen) {
            return;
        }

        span.seen = raw.length;

        const scrubbed = scrub(raw.slice(span.from));
        const end = final ? scrubbed.length : Math.max(0, scrubbed.length - (secretLength - 1));
        const steers = field === "text" ? (this.pendingSteers.get(turn) ?? []) : [];

        if (end > span.sent || steers.length > 0) {
            this.handOut(turn, field, { end, final, raw, scrubbed, span, steers });
        }

        if (!final) {
            spans[field] = advancedWindow(span, raw, scrubbed, scrub, secretLength);
        }
    }

    /**
     * Hands out the masked text from `span.sent` to `end`, cut at the places the agent took the person's words, each followed by its event. A place is where its raw
     * position stands in the masked text; a value that straddles it moves it to the end of that value, since a divider never stands inside one. A place that
     * cannot be placed yet (its text, with the part held back, has not gone out) waits for the next piece; at the end of the turn every one is placed.
     */
    private handOut(
        turn: Turn,
        field: "text" | "thought",
        { end, final, raw, scrubbed, span, steers }: { end: number; final: boolean; raw: string; scrubbed: string; span: DeltaWindow; steers: { callId: string; rawAt: number; words: string }[] },
    ): void {
        const { scrub, secretLength } = this.options.process;
        const give = (delta: string) => {
            if (delta !== "") {
                this.observe((observer) => (field === "text" ? observer.text(this.id, turn.id, delta) : observer.thought(this.id, turn.id, delta)));
            }
        };
        let cut = span.sent;

        while (steers.length > 0) {
            const [steer] = steers as [(typeof steers)[number]];
            const target = steerPlace({ final, raw, rawAt: steer.rawAt, scrub, scrubbed, secretLength, span });

            if (target === undefined || (!final && target > end)) {
                break;
            }

            const stop = Math.min(Math.max(target, cut), end);

            give(scrubbed.slice(cut, stop));
            cut = stop;
            steers.shift();
            this.observe((observer) => observer.steerApplied?.(this.id, turn.id, steer.callId, steer.words));
        }

        give(scrubbed.slice(cut, end));
        // eslint-disable-next-line no-param-reassign -- the span is the caller's running cursor, moved here as in the writes above
        span.sent = Math.max(span.sent, end);
    }

    /** How a call's terminal ended, and whether what it ran is what the call's title says. */
    private terminalExit(terminalId: string, status: TerminalExitStatus, title: string): { exit: TerminalExit; exitOfTitle: boolean } {
        return { exit: exitReport(status), exitOfTitle: this.terminals?.ranTitle(terminalId, title) === true };
    }

    private observeTool(tool: ToolState): void {
        const turn = this.toolOwner.get(tool.id);

        if (turn !== undefined) {
            // Ids and kinds are the agent's own text: what is stored goes through the scrubber like the rest.
            const { scrub } = this.options.process;

            const terminalId = this.toolTerminal.get(tool.id);
            // A call that ran in a terminal shows what the terminal printed and how it ended, once it has.
            const ended = terminalId === undefined ? undefined : this.terminals?.result(terminalId);
            // A running terminal shows what the agent last read of it; one that printed nothing keeps what the call's own content showed.
            const shown = terminalId === undefined ? undefined : this.terminals?.printed(terminalId);
            const fromTerminal = shown === undefined || shown.output === "" ? undefined : cutTerminal(shown, this.options.process.secretLength);
            const printed = fromTerminal ?? this.toolOutput.get(tool.id);
            // While the call runs, its own text may end in the middle of a configured value that the next update completes: that edge
            // is held back, as the reply text is. Once the call is final, or its terminal has ended, the text is final and shown whole.
            // A call marked done while its terminal still runs is running too: its printed tail can still grow.
            const terminalRunning = terminalId !== undefined && ended === undefined;
            const running = (terminalRunning || tool.status === "pending" || tool.status === "in_progress") && (ended === undefined || ended.output === "");
            const holdback = running ? Math.max(0, this.options.process.secretLength - 1) : 0;
            const output = printed === undefined ? undefined : outputTail(printed, scrub, holdback);
            const exit = terminalId === undefined || ended === undefined ? undefined : this.terminalExit(terminalId, ended.exit, tool.title);

            this.observe((observer) =>
                observer.tool(this.id, turn.id, {
                    id: scrub(tool.id),
                    kind: scrub(tool.kind),
                    status: tool.status,
                    title: tool.title,
                    ...(output !== undefined && { output }),
                    ...exit,
                }),
            );
        }
    }

    /**
     * Cancelling a request releases its waiter a tick later, after the turn is sealed on the host, so the ones
     * still open when a turn ends are closed here, in order, before its end.
     */
    private observeUnanswered(turn: Turn): void {
        for (const [requestId, open] of this.pendingPermissions) {
            if (open.turn !== turn) {
                continue;
            }

            this.pendingPermissions.delete(requestId);
            this.observe((observer) => observer.permissionResolved(this.id, turn.id, requestId, "cancelled"));
        }

        // The same for the questions: each is closed as cancelled before the turn's end, and its answer that comes later is dropped.
        for (const [requestId, open] of this.pendingQuestions) {
            if (open.turn !== turn) {
                continue;
            }

            this.pendingQuestions.delete(requestId);
            this.observe((observer) => observer.questionResolved?.(this.id, turn.id, { kind: "question_resolved", outcome: "cancelled", requestId }));
        }
    }

    /**
     * Tells the observer the turn ended. Undefined when that is done; otherwise a promise that never rejects and settles once it is.
     * `recording` is for a turn that ended by its own answer: its `after` state is recorded and posted first. A session that is ending
     * records none (a turn it cut short keeps its `before` alone).
     */
    private observeEnd(turn: Turn, error?: string, recording = false): Promise<void> | undefined {
        this.observeDelta(turn, "text", true);
        this.observeDelta(turn, "thought", true);

        const reason = turn.stopReason ?? "failed";
        const said = reason === "failed" || reason === "usage_limit" ? error : undefined;
        const changes = this.changes.get(turn);

        // The turn stays in `turns` for the transcript; what its calls wrote is not kept with it.
        this.changes.delete(turn);

        const recorded = recording && this.checkpointed.has(turn);

        if (!recorded && changes?.active !== true) {
            this.observe((observer) => this.tellEnd(observer, turn, reason, said));

            return undefined;
        }

        // Reads for the files the turn named may still be running, and the folder's state is still being recorded; the turn ends once they have.
        return this.observeEndLater(turn, changes?.active === true ? changes : undefined, recorded, reason, said);
    }

    private async observeEndLater(turn: Turn, changes: TurnChanges | undefined, recorded: boolean, reason: StopReason | "failed", error: string | undefined): Promise<void> {
        if (recorded) {
            await this.recordAfter(turn);
        }

        let summary: Awaited<ReturnType<TurnChanges["summary"]>> | undefined;

        try {
            const { checkpoints } = this.options;

            summary = await changes?.summary(
                recorded && checkpoints !== undefined ? async (paths, limits) => await checkpoints.turnFiles(turn.id, paths, limits) : undefined,
            );
        } catch {
            // What the turn changed is a courtesy; the turn's end is not.
            summary = undefined;
        }

        this.observe((observer) => this.tellEnd(observer, turn, reason, error, summary));
    }

    private tellEnd(observer: SessionObserver, turn: Turn, reason: StopReason | "failed", error: string | undefined, summary?: TurnSummary): void {
        const { askingMode, originRefusal, resetAt } = turn;
        const neverSent = !turn.own && !turn.hasLeft;
        const run = turn.origin?.rules?.counts();
        const durationMs = turn.clock?.lengthMs();

        if (originRefusal === undefined && !neverSent && resetAt === undefined && run === undefined && summary === undefined && durationMs === undefined) {
            observer.turnEnded(this.id, turn.id, reason, error);
        } else {
            observer.turnEnded(this.id, turn.id, reason, error, { askingMode, durationMs, originRefusal, ...(neverSent && { neverSent }), resetAt, run, summary });
        }
    }

    /** What the backend is told of a request: the tool, target and command as the user sees them, and the options the agent offered, never an "always" one. */
    private observePermission(turn: Turn, requestId: string, request: Parameters<typeof describePermission>[0]): void {
        const described = describePermission(request);

        this.observe((observer) =>
            observer.permissionRequested(this.id, turn.id, {
                // Whole when the agent's details are. A local-only request is offered its decline alone, a terminal's its allow once
                // too: that is what the options say, not whether the request is whole.
                complete: described.detailsComplete,
                kind: "permission_request",
                options: remoteOptions(described).map((option) => {
                    return { ...option, kind: this.options.process.scrub(option.kind), optionId: this.options.process.scrub(option.optionId) };
                }),
                requestId,
                tool: described.tool,
                toolKind: described.toolKind,
                // The label the user chose for the folder, never its path.
                ...(this.options.hostInfo !== undefined && { folder: this.options.hostInfo.folderLabel }),
                ...(described.command !== undefined && { command: described.command }),
                ...(described.plan !== undefined && { plan: described.plan }),
                ...(described.target !== undefined && { target: described.target }),
            }),
        );
    }

    // ─── From the agent ────────────────────────────────────────────────────

    /** Updates that arrive while the session is still opening (before its id is known) are kept and replayed once it is. */
    private replayEarlyUpdates(): void {
        // Only the updates of the session that opened are replayed; a failed load's are not its.
        const replacing: Record<string, unknown>[] = [];

        for (const params of this.earlyReplacing.values()) {
            if (params.sessionId === this.agentSessionId) {
                replacing.push(params);
            }
        }

        const early = [...this.earlyUpdates.filter((params) => params.sessionId === this.agentSessionId), ...replacing];

        this.earlyUpdates.length = 0;
        this.earlyReplacing.clear();
        this.earlyBytes = 0;
        this.earlyReplacingBytes = 0;

        for (const params of early) {
            this.onNotification(METHOD.sessionUpdate, params);
        }
    }

    /** Keeps an update that arrives before the session's id. False when it has no room, and it is dropped. */
    private keepEarly(params: Record<string, unknown>): boolean {
        const kind = isRecord(params.update) ? params.update.sessionUpdate : undefined;

        if (typeof kind === "string" && REPLACING_UPDATES.has(kind)) {
            const key = JSON.stringify([params.sessionId, kind]);
            const previous = this.earlyReplacing.get(key);

            if (previous === undefined && this.earlyReplacing.size >= MAX_EARLY_REPLACING) {
                return false;
            }

            const kept = keptFormOf(kind, params, this.options.process.scrub);

            if (kept === undefined) {
                return true;
            }

            const keptBytes = Buffer.byteLength(JSON.stringify(kept));
            const freed = previous === undefined ? 0 : Buffer.byteLength(JSON.stringify(previous));

            if (this.earlyReplacingBytes - freed + keptBytes > MAX_EARLY_REPLACING_BYTES) {
                return false;
            }

            this.earlyReplacingBytes += keptBytes - freed;
            this.earlyReplacing.set(key, kept);

            return true;
        }

        // The count is checked first: a full buffer drops the update without serialising it.
        if (this.earlyUpdates.length >= MAX_EARLY_UPDATES) {
            return false;
        }

        const bytes = Buffer.byteLength(JSON.stringify(params));

        if (this.earlyBytes + bytes > MAX_EARLY_BYTES) {
            return false;
        }

        this.earlyBytes += bytes;
        this.earlyUpdates.push(params);

        return true;
    }

    /**
     * An update that arrives while the session opens, before its id is known. While the saved session loads, only its updates count.
     * Once a fresh session is opened, the saved id's late updates are the failed load's. The options, mode and usage that startup can
     * read are kept per session (`takeStartupUpdate`); every other update waits in the buffer until the session has its id.
     */
    private keepStartupUpdate(params: Record<string, unknown>): void {
        const { resumeSessionId } = this.options;
        const counts =
            resumeSessionId === undefined || (this.startupPhase === "opening" ? params.sessionId !== resumeSessionId : params.sessionId === resumeSessionId);

        if (!counts) {
            return;
        }

        this.loadWatch.alive();

        if (STARTUP_READ_UPDATES.has(String((params.update as Record<string, unknown>).sessionUpdate))) {
            this.takeStartupUpdate(params);
        } else {
            this.keepEarly(params);
        }
    }

    /** The plan rides the turn to the backend, which shows it live in the thread; the window does not show it. */
    private observePlan(turn: Turn | undefined, update: Parameters<typeof planOf>[0]): void {
        const entries = planOf(update, this.options.process.scrub);

        if (turn !== undefined && entries !== undefined) {
            this.observe((observer) => observer.plan?.(this.id, turn.id, entries));
        }
    }

    /**
     * An update that arrives while the session opens, before its id is known. While the saved session loads, its id is known and only
     * its updates count. A fresh session's id is known only once it answers, so its updates wait for that (`openFresh`).
     */
    private takeStartupUpdate(params: Record<string, unknown>): void {
        if (!isRecord(params.update) || typeof params.sessionId !== "string") {
            return;
        }

        // Only the kinds startup uses, and only the ones it can read, are kept; anything else is dropped as it arrives.
        const read = startupReadOf(params.update, this.options.process.scrub);

        if (read === undefined) {
            return;
        }

        if (this.startupPhase !== "loading") {
            this.retainStartupRead(params.sessionId, read);

            return;
        }

        if (params.sessionId === this.options.resumeSessionId) {
            this.applyStartupRead(params.sessionId, read);
        }
    }

    /** What an agent says outside its session's updates. True when it was one of those. */
    private onSideNotification(method: string, params: unknown): boolean {
        if (method === METHOD.cancelRequest) {
            this.withdraw(params);

            return true;
        }

        // About the agent's account, not this session: it names none, and may come while the session still opens.
        if (method === METHOD.quotaStatusUpdate) {
            this.reportQuota(params);

            return true;
        }

        return false;
    }

    private reportQuota(params: unknown): void {
        const pools = quotaPoolsOf(params, this.options.process.scrub);

        if (pools !== undefined) {
            this.options.onQuota?.(pools);
        }
    }

    private onNotification(method: string, params: unknown): void {
        this.heardAt = Date.now();

        if (this.onSideNotification(method, params)) {
            return;
        }

        // While the session opens its id is not known yet, and an agent may send its updates before it answers.
        if (method === METHOD.sessionUpdate && this.agentSessionId === "" && this.status === "starting" && isRecord(params) && isRecord(params.update)) {
            if (typeof params.sessionId === "string" && childParentOf(params.update) === undefined) {
                this.guard.mode.hear(params.sessionId, params.update);

                if (params.update.sessionUpdate === "session_info_update" && typeof params.update.title === "string") {
                    this.heardTitle = params.update.title;
                }

                if (params.update.sessionUpdate === "config_option_update") {
                    this.startModel?.hear(params.sessionId, "update", params.update);
                }
            }

            this.keepStartupUpdate(params);

            return;
        }

        if (method !== METHOD.sessionUpdate || !isRecord(params) || params.sessionId !== this.agentSessionId || !isRecord(params.update)) {
            return;
        }

        const { update } = params;
        const parent = childParentOf(update);

        this.knownCalls.note(update);

        // What a child says is not the agent's reply: kept out of the turn's text and tools whether or not it is shown.
        if (parent !== undefined) {
            this.onChildUpdate(this.calls.get(parent)?.id ?? parent, update);
            this.watchOwnTurn();

            return;
        }

        this.applyUpdate(update);
        this.watchOwnTurn();
    }

    /** An act that comes while no turn runs begins one of the agent's own; one that comes while a turn is ending waits for what follows it. */
    private takeAct(update: Record<string, unknown>): "held" | "taken" {
        const isNew = isAct(update, this.calls.has(toolIdOf(update.toolCallId)));

        // One that never comes to rest goes on in another turn, before it is too long to keep or the backend ends it.
        if (isNew && this.current?.own === true && !this.isWaiting() && (this.current.truncated || Date.now() - this.ownTurnAt >= MAX_OWN_TURN_MS)) {
            this.finishOwnTurn(this.current, true);
        }

        if (this.current !== undefined || !(isNew || (this.heldActs.length > 0 && isChunk(update)))) {
            return "taken";
        }

        if (this.status === "busy" && Date.now() >= this.quietUntil && this.heldActs.length < MAX_HELD_ACTS) {
            this.heldActs.push(update);

            return "held";
        }

        this.startOwnTurn();

        return "taken";
    }

    private applyUpdate(update: Record<string, unknown>): void {
        if (this.takeAct(update) === "held") {
            return;
        }

        const turn = this.current ?? this.turns.at(-1);

        this.hasActedSincePrompt ||= TAKES_TOKENS.has(String(update.sessionUpdate));

        switch (update.sessionUpdate) {
            case "agent_message_chunk": {
                this.spokeLast = true;
                turn?.append("text", contentText(update.content));
                this.observeDelta(turn, "text", false);
                break;
            }
            case "agent_thought_chunk": {
                this.spokeLast = false;
                turn?.append("thought", contentText(update.content));
                this.observeDelta(turn, "thought", false);
                break;
            }
            case "available_commands_update": {
                const availableCommands = availableCommandsOf(update, this.options.process.scrub);

                if (availableCommands !== undefined) {
                    this.observe((observer) => observer.sessionState?.(this.id, { availableCommands }));
                }

                return;
            }
            case "config_option_update": {
                const configOptions = configOptionsOf(update.configOptions, this.options.process.scrub);

                if (configOptions !== undefined) {
                    this.markConfigChanges(this.offered.configOptions, configOptions);
                    this.offered = { ...this.offered, configOptions };
                    this.reportOptions();
                }

                this.guard.hearMode(update);

                return;
            }
            case "current_mode_update": {
                const offered = withCurrentMode(this.offered, update.currentModeId, this.options.process.scrub);

                // A mode id the agent did not name validly changes nothing, so it does not supersede a change in flight.
                if (offered !== this.offered) {
                    // A mode option among the agent's options moved too, so an answer that lists it earlier must not put it back.
                    this.markConfigChanges(this.offered.configOptions, offered.configOptions);
                    this.offered = offered;
                    this.markChanged("mode");
                    this.reportOptions();
                }

                this.guard.hearMode(update);

                return;
            }
            case "plan": {
                this.observePlan(turn, update);

                return;
            }
            case "tool_call":
            case "tool_call_update": {
                this.spokeLast = false;
                this.upsertTool(turn, update);
                break;
            }
            case "usage_update": {
                // Not the window's business: the usage goes to the backend, which shows it in the thread's context meter.
                const usage = usageOf(update, this.options.process.scrub);

                if (usage !== undefined) {
                    this.lastUsage = { ...this.lastUsage, ...usage };
                    this.observe((observer) => observer.sessionState?.(this.id, { usage }));
                }

                return;
            }
            default: {
                return;
            }
        }

        this.options.onChange();
    }

    /** A child's update. With no report of children, they stay inside the agent and nothing is shown. */
    private onChildUpdate(spawnId: string, update: Record<string, unknown>): void {
        if (!isAvailable(capabilityOf(this.report, "subagents.ownChildren"))) {
            return;
        }

        const event = childEventOf(update, this.options.process.scrub);

        if (event !== undefined) {
            this.children.receive(spawnId, event);
        }
    }

    private emitChild(spawnId: string, event: ChildEvent): void {
        const turn = this.toolOwner.get(spawnId);

        if (turn !== undefined) {
            this.observe((observer) => observer.child?.(this.id, turn.id, spawnId, event));
        }
    }

    /**
     * The terminal a call shows is the one its content names. A whole content without a terminal block stops showing the terminal it
     * showed before, so that terminal's output (or its exit) does not replace the call's current text. A terminal still running is
     * released by its own owner, not through this association.
     */
    private showTerminalOf(id: string, content: unknown): void {
        const terminalId = terminalIdOf(content);

        if (terminalId !== undefined) {
            this.toolTerminal.set(id, terminalId);
            this.moveAdoptedTerminal(id);
        } else if (content !== undefined) {
            this.toolTerminal.delete(id);
        }
    }

    /** The newest call the agent's id names. */
    private callNamed(agentId: string): ToolState | undefined {
        const call = this.calls.get(agentId);

        return call === undefined ? undefined : this.tools.get(call.id);
    }

    /**
     * A `tool_call` for an id whose call is over, or was made in an earlier turn, is a new call that reuses the id, not an update of the first: it
     * gets a call of its own, so both show, each with its own output, terminal and file changes. An update goes to the newest call of its id.
     */
    private reusesCall(tool: ToolState, update: Record<string, unknown>, turn: Turn | undefined): boolean {
        if (update.sessionUpdate !== "tool_call") {
            return false;
        }

        const owner = this.toolOwner.get(tool.id);

        return (owner !== undefined && owner !== turn) || tool.status === "completed" || tool.status === "failed" || isFinal(tool);
    }

    /** The call an update is about, made here when it is a new one: `undefined` for a new one outside a turn, which has nobody to belong to. */
    private callOf(turn: Turn | undefined, update: Record<string, unknown>, agentId: string): { created: boolean; tool: ToolState } | undefined {
        const known = this.callNamed(agentId);

        if (known !== undefined && !this.reusesCall(known, update, turn)) {
            return { created: false, tool: known };
        }

        // A late report of a call that was forgotten with its turn (`forgetOldOwnTurns`) is not a new one.
        const isForgotten = known === undefined && this.calls.has(agentId) && update.sessionUpdate === "tool_call_update";

        // An update for a call we never saw starts one; it belongs to the turn it arrived in.
        if (turn === undefined || isForgotten) {
            return undefined;
        }

        const uses = (this.calls.get(agentId)?.uses ?? 0) + 1;
        const id = uses === 1 ? agentId : `${agentId}#${String(uses)}`;
        const tool: ToolState = { id, kind: "other", status: "pending", title: this.options.process.scrub(agentId) };

        this.tools.set(id, tool);
        this.calls.set(agentId, { id, uses });
        this.toolOwner.set(id, turn);
        turn.tools.push(tool);

        if (turn.hasLeft) {
            turn.begun.add(id);
        }

        return { created: true, tool };
    }

    private upsertTool(turn: Turn | undefined, update: Record<string, unknown>): void {
        const agentId = toolIdOf(update.toolCallId);
        const call = agentId === "" ? undefined : this.callOf(turn, update, agentId);

        if (call === undefined) {
            return;
        }

        const { created, tool } = call;
        const { id } = tool;

        if (typeof update.title === "string" && update.title !== "") {
            tool.title = this.options.process.scrub(update.title);
        }

        if (typeof update.kind === "string") {
            tool.kind = update.kind;
        }

        // The content is the call's whole content each time: an update that carries it replaces what was printed, one
        // without it leaves it.
        const printed = toolTextOf(update.content, this.options.process.secretLength);

        // An empty text counts only where it clears output the call showed before.
        if (printed !== undefined && (printed !== "" || (this.toolOutput.get(id) ?? "") !== "")) {
            this.toolOutput.set(id, printed);
        }

        this.showTerminalOf(id, update.content);

        // A call we ended as cancelled or declined stays that way: a late `in_progress` must not bring it back.
        if (!isFinal(tool) && TOOL_STATUSES.has(update.status as ToolStatus)) {
            tool.status = update.status as ToolStatus;
        }

        this.observeTool(tool);

        const owner = this.toolOwner.get(id);

        if (owner !== undefined) {
            this.changes.get(owner)?.note({ id, kind: tool.kind, status: tool.status }, update);
        }

        // The card is on the wire now: whatever a child said about this call before it appeared follows it.
        if (created) {
            this.children.spawn(id);
        }

        // A spawn call that finished ends its child's card, and its result is what a child that streamed nothing said.
        if (tool.status === "completed" || tool.status === "failed") {
            this.children.settle(id, tool.status, completionText(update.content));
        }
    }

    private async onRequest(method: string, params: unknown, agentRequestId: number | string): Promise<unknown> {
        this.heardAt = Date.now();

        if (method === METHOD.createElicitation) {
            return await this.untilWithdrawn(agentRequestId, async (withdrawn) => await this.onElicitation(params, { agentRequestId, withdrawn }));
        }

        if (method.startsWith("terminal/") && this.terminals !== undefined) {
            if (!isRecord(params) || params.sessionId !== this.agentSessionId) {
                throw new RpcError(INVALID_PARAMS, "invalid terminal request");
            }

            const { terminals } = this;

            return await this.untilWithdrawn(agentRequestId, async (withdrawn) => await this.onTerminalRequest(terminals, method, params, { agentRequestId, withdrawn }));
        }

        if (method !== METHOD.requestPermission) {
            // fs/*, terminal/* where none is offered, and anything else: this host offers none of it.
            throw new RpcError(METHOD_NOT_FOUND, "method not found");
        }

        if (!isRecord(params) || params.sessionId !== this.agentSessionId || !Array.isArray(params.options)) {
            throw new RpcError(INVALID_PARAMS, "invalid permission request");
        }

        return { outcome: await this.untilWithdrawn(agentRequestId, async (withdrawn) => await this.decide(params, { agentRequestId, withdrawn })) };
    }

    /**
     * The turn that runs, when the person's own words alone began what the agent does in it (`ServerCaller.ownWordsTurnId`). Not before its prompt reached the agent,
     * nor for a turn the agent began itself. A call that holds one of the agent's secrets is not vouched for: asked about, it is refused (`askServerCall`).
     */
    private ownWordsTurnId(input: Record<string, unknown>): string | undefined {
        const turn = this.current;

        return turn?.hasLeft === true && !turn.own && !turn.isAsWritten && this.asWritten.isAllOwn && !this.holdsSecret(input) ? turn.id : undefined;
    }

    /** Whether one of the agent's secrets is in the input, in a text of it or across its JSON. In JSON alone one with a line break in it is written in another way. */
    private holdsSecret(input: Record<string, unknown>): boolean {
        const { scrub } = this.options.process;
        const sent = JSON.stringify(input);

        return scrub(sent) !== sent || JSON.stringify(input, (_key, value: unknown) => typeof value === "string" ? scrub(value) : value) !== sent;
    }

    /**
     * A call to one of the person's MCP servers that needs their word (`connected-servers.ts`): asked like a request of the agent's own, so it is answered in
     * the device window or on another device, once, and only while a turn runs. The server and the tool are named and the whole input is put where a
     * command goes: that is what every place shows in full, what a cut of refuses a yes from another device, and what the phone's alert cannot allow. An
     * input's own `command` or `url` is only a part of it there, never shown in its place.
     */
    private async askServerCall({ arguments: input, server, signal, tool }: ServerCallQuestion): Promise<ServerCallAnswer> {
        const command = JSON.stringify(input, undefined, 2);

        // The question would show it masked, and a yes is for what was shown.
        if (this.holdsSecret(input)) {
            return "secret";
        }

        if (signal.aborted) {
            return "declined";
        }

        const id = `neore-mcp-${randomUUID()}`;
        const params = {
            options: [{ kind: "allow_once", name: "Allow once", optionId: "allow" }, { kind: "reject_once", name: "Reject", optionId: "reject" }],
            sessionId: this.agentSessionId,
            toolCall: { kind: "other", rawInput: { command }, title: `${server}: ${tool}`, toolCallId: id },
        };

        return await this.untilWithdrawn(id, async (withdrawn) => {
            const taken = AbortSignal.any([signal, withdrawn]);

            taken.addEventListener("abort", () => {
                this.withdraw({ requestId: id });
            }, { once: true });

            // The core cuts a longer one, and lets nobody allow a cut command from another device: said from the start, so none is offered there.
            const isLong = Buffer.byteLength(command) > MAX_SHOWN_INPUT_BYTES;
            const outcome = await this.decide(params, { agentRequestId: id, withdrawn: taken }, false, isLong);

            return outcome.outcome === "selected" && outcome.optionId === "allow" ? "allowed" : "declined";
        });
    }

    /** Does the work of one of the agent's requests, with a signal that says the agent withdrew it meanwhile. */
    private async untilWithdrawn<Result>(agentRequestId: number | string, work: (withdrawn: AbortSignal) => Promise<Result>): Promise<Result> {
        // Two open requests with one id could not be told apart when one is withdrawn.
        if (this.openRequests.has(agentRequestId)) {
            throw new RpcError(INVALID_PARAMS, "a request with this id is already open");
        }

        const controller = new AbortController();

        this.openRequests.set(agentRequestId, controller);

        try {
            return await work(controller.signal);
        } finally {
            this.openRequests.delete(agentRequestId);
            this.watchOwnTurn();
        }
    }

    /**
     * `elicitation/create`: a form question for this session, asked of the person in the turn that runs, or in one of the agent's own
     * (`turnToAskIn`). The answer is `accept` with the typed values, `decline`, or `cancel`. What is not a form of this session is `decline` (a
     * link, a request outside a session, a mode this host does not know), a form that comes after a Stop is `cancel`, and so is one this host
     * cannot pose as it is; a form that asks for a secret is `decline`. A refused form is told to the backend (`question_refused`) and never shown. It does not wait for, or hold up, anything else:
     * permission requests and the agent's other traffic go on beside it.
     */
    private async onElicitation(params: unknown, asked: AgentRequest): Promise<CreateElicitationResponse> {
        if (!isRecord(params) || (params.sessionId !== undefined && params.sessionId !== this.agentSessionId)) {
            throw new RpcError(INVALID_PARAMS, "invalid question");
        }

        const gate = this.options.questions;

        if (gate === undefined || params.mode !== "form" || params.sessionId === undefined) {
            return { action: "decline" };
        }

        for (;;) {
            const found = this.turnToAskIn();
            // eslint-disable-next-line no-await-in-loop -- asked again only when a prompt took over the turn it was asked in
            const turn = found instanceof Promise ? await found : found;

            if (turn === undefined || asked.withdrawn.aborted) {
                return { action: "cancel" };
            }

            // It ended in the moment between: judged again.
            if (this.current !== turn) {
                continue;
            }

            // eslint-disable-next-line no-await-in-loop -- as above
            const answer = await this.askForm(turn, gate, params, asked);

            if (answer !== undefined) {
                return answer;
            }
        }
    }

    /** One form asked in one turn. Undefined when a prompt took that turn over before the person answered: it is asked again in the prompt's. */
    private async askForm(turn: Turn, gate: QuestionGate, params: Record<string, unknown>, asked: AgentRequest): Promise<CreateElicitationResponse | undefined> {
        const mapping = mapForm(params, this.options.process.scrub);

        if (mapping.kind === "refused") {
            this.observe((observer) =>
                observer.questionRefused?.(this.id, turn.id, {
                    kind: "question_refused",
                    message: mapping.message,
                    reason: mapping.reason,
                    ...(mapping.reason === "secret" && { labels: mapping.labels }),
                }),
            );

            return { action: mapping.reason === "secret" ? "decline" : "cancel" };
        }

        const requestId = randomUUID();
        const event = { fields: mapping.fields, kind: "question_request" as const, message: mapping.message, requestId };

        // A form too large for one post cannot be told to the backend, so it is not asked here either.
        if (!questionFitsOnePost(event)) {
            this.observe((observer) =>
                observer.questionRefused?.(this.id, turn.id, { kind: "question_refused", message: mapping.message, reason: "unsupported" }),
            );

            return { action: "cancel" };
        }

        const tellEnd = (end: Pick<QuestionResolvedEvent, "answers" | "outcome">): void => {
            this.observe((observer) => observer.questionResolved?.(this.id, turn.id, { ...end, kind: "question_resolved", requestId }));
        };

        this.pendingQuestions.set(requestId, { agentRequestId: asked.agentRequestId, turn });
        this.watchOwnTurn();
        this.observe((observer) => observer.questionRequested?.(this.id, turn.id, event));

        const outcome = await gate.ask({
            agentLabel: this.options.agentLabel,
            fields: mapping.fields,
            message: mapping.message,
            requestId,
            sessionId: this.id,
        });

        // The turn ended while it waited and the host was told so already.
        if (!this.pendingQuestions.delete(requestId)) {
            return turn.isHandedOver ? undefined : { action: "cancel" };
        }

        // A Stop, a new turn or the agent's withdrawal while it waited: the agent is told cancelled and the backend hears how it ended.
        if (this.isOver(turn) || asked.withdrawn.aborted) {
            tellEnd({ outcome: "cancelled" });

            return { action: "cancel" };
        }

        if (outcome.outcome === "answered") {
            // As with words put into the turn: the person is there.
            this.runTurn.end();

            // The record the backend keeps is masked like a typed prompt; the agent gets the answer as it was given.
            const posted = outcome.answers.map((answer) => (typeof answer.value === "string" ? { ...answer, value: this.options.process.scrub(answer.value) } : answer));

            tellEnd({ answers: posted, outcome: "answered" });

            return { action: "accept", content: mapping.toContent(outcome.answers) };
        }

        tellEnd({ outcome: outcome.outcome });

        if (outcome.outcome === "expired") {
            this.guard.stopUnanswered(turn);
        }

        return { action: outcome.outcome === "declined" ? "decline" : "cancel" };
    }

    /**
     * The agent withdrew a request of its own (`$/cancel_request`). A question or a permission request it names is cancelled in the core, which
     * ends its wait and takes it off every screen; it is in the core's queue as soon as `ask` returns its promise, so there is nothing to wait
     * for. The request's own work is told too: an answer already on its way, or a command already starting, must not run what nobody asks for
     * any more. Anything else it names is not ours to stop.
     */
    private withdraw(params: unknown): void {
        const named = isRecord(params) ? params.requestId : undefined;

        if (typeof named !== "number" && typeof named !== "string") {
            return;
        }

        this.openRequests.get(named)?.abort();

        for (const [requestId, open] of this.pendingQuestions) {
            if (open.agentRequestId === named) {
                this.options.questions?.cancel(this.id, requestId);
            }
        }

        for (const [requestId, open] of this.pendingPermissions) {
            if (open.agentRequestId === named) {
                this.options.gate.cancelRequest(this.id, requestId);
            }
        }
    }

    /**
     * Asks the person about one request and says how it ended, to the backend too: in the turn that runs, or in one of the agent's own when none does
     * (`turnToAskIn`). A prompt that takes such a turn over ends it, and what it still asked is asked again in the prompt's turn, never dropped unseen.
     * `terminal`: a command to run here, never approved in a batch, and allowed from another device only once.
     */
    private async decide(params: Record<string, unknown>, asked: AgentRequest, terminal = false, localOnly = terminal): Promise<PermissionOutcome> {
        const { outcome } = await this.decideWithTurn(params, asked, terminal, localOnly);

        return outcome;
    }

    /** What {@link decide} does, with the turn the person answered in: a request can outlive the turn it was first asked in. */
    private async decideWithTurn(
        params: Record<string, unknown>,
        asked: AgentRequest,
        terminal: boolean,
        localOnly: boolean,
    ): Promise<{ outcome: PermissionOutcome; turn?: Turn }> {
        // What is known of the call now: the agent's next update may already be about another one.
        const described = this.knownCalls.complete(params);

        for (;;) {
            const found = this.turnToAskIn();
            // Not awaited when it is known: what is asked must be on the person's screen before the agent's next update is read.
            // eslint-disable-next-line no-await-in-loop -- asked again only when a prompt took over the turn it was asked in
            const turn = found instanceof Promise ? await found : found;

            if (turn === undefined || asked.withdrawn.aborted) {
                return { outcome: { outcome: "cancelled" } };
            }

            // It ended in the moment between: judged again.
            if (this.current !== turn) {
                continue;
            }

            // eslint-disable-next-line no-await-in-loop -- as above
            const outcome = await this.decideIn(turn, params, asked, { described, localOnly, terminal });

            if (outcome !== undefined) {
                return { outcome, turn };
            }
        }
    }

    /** One request asked in one turn. Undefined when a prompt took that turn over before the person answered. */
    private async decideIn(
        turn: Turn,
        params: Record<string, unknown>,
        asked: AgentRequest,
        { described, localOnly, terminal }: { described: Record<string, unknown>; localOnly: boolean; terminal: boolean },
    ): Promise<PermissionOutcome | undefined> {
        const requestId = randomUUID();
        const request = {
            agentLabel: this.options.agentLabel,
            folder: this.options.folder,
            // The backend's next signed call says so too; until then the core knows it only from here.
            isHandedOver: this.reattach?.loaded === false,
            localOnly,
            params: described,
            // The id the backend and the phone know this request by, so a remote answer can find it here.
            requestId,
            scrub: this.options.process.scrub,
            sessionId: this.id,
            terminal,
        };

        // A request that names the file to be written is the last moment its earlier text can be read.
        if (isRecord(params.toolCall)) {
            const named = toolIdOf(params.toolCall.toolCallId);

            this.changes.get(turn)?.note({ id: this.calls.get(named)?.id ?? named, kind: text(params.toolCall.kind), status: "pending" }, params.toolCall);
        }

        // Awaited only where a rule may answer: any other request is on the person's screen before the agent's next update is read.
        if (!terminal && !localOnly && this.runTurn.answersIn(turn) && this.beganIn(turn, params)) {
            const allowed = await this.runTurn.allows(turn, params);

            if (this.isOver(turn) || asked.withdrawn.aborted) {
                return { outcome: "cancelled" };
            }

            if (allowed !== undefined) {
                turn.allowed.push(allowed.change);
                this.observe((observer) => observer.permissionRuled?.(this.id, turn.id));
                this.options.onChange();

                return { optionId: allowed.optionId, outcome: "selected" };
            }
        }

        this.observePermission(turn, requestId, request);
        this.pendingPermissions.set(requestId, { agentRequestId: asked.agentRequestId, turn });
        this.watchOwnTurn();

        const answer = await this.options.gate.ask(request);

        // The turn ended while it waited and the host was told so already.
        if (!this.pendingPermissions.delete(requestId)) {
            return turn.isHandedOver ? undefined : { outcome: "cancelled" };
        }

        // An answer can cross the turn's end, or the agent's withdrawal, on its way here: it authorizes nothing then.
        if (this.isOver(turn) || asked.withdrawn.aborted) {
            // The host still hears how the request ended.
            this.observe((observer) => observer.permissionResolved(this.id, turn.id, requestId, "cancelled"));

            return { outcome: "cancelled" };
        }

        const outcome: PermissionOutcome = answer.outcome === "expired" ? { outcome: "cancelled" } : answer;

        if (this.wasDeclined(params, outcome)) {
            this.markDeclined(params);
        }

        this.observe((observer) => observer.permissionResolved(this.id, turn.id, requestId, resolutionOf(params, outcome)));

        if (answer.outcome === "expired") {
            this.guard.stopUnanswered(turn);
        }

        return outcome;
    }

    /**
     * Whether the call a request is about began in this turn since its prompt went out, by what the agent itself said of it: the second net under `run-turn.ts`. A
     * sub-agent's names the call that started it, which has to have begun here; one that was started by another sub-agent waits.
     */
    private beganIn(turn: Turn, { toolCall }: Record<string, unknown>): boolean {
        if (!isRecord(toolCall)) {
            return false;
        }

        const call = this.callNamed(toolIdOf(childParentOf(toolCall) ?? toolCall.toolCallId));

        return call !== undefined && turn.begun.has(call.id);
    }

    /** `terminal/*` (`terminals.ts`): a create is asked about first, once; the rest act on a terminal this session made. */
    private async onTerminalRequest(terminals: SessionTerminals, method: string, params: Record<string, unknown>, asked: AgentRequest): Promise<unknown> {
        switch (method) {
            case METHOD.terminalCreate: {
                return { terminalId: await this.createTerminal(terminals, params, asked) };
            }
            case METHOD.terminalKill: {
                terminals.kill(params.terminalId as string);

                return {};
            }
            case METHOD.terminalOutput: {
                const before = terminals.printed(params.terminalId as string);
                const { exitStatus, output, truncated } = terminals.output(params.terminalId as string);

                // The row shows the text and the truncation marker, so a change to either is a change to what it shows.
                if (output !== before?.output || truncated !== before?.truncated) {
                    this.onTerminalPrinted(params.terminalId as string);
                }

                return { output, truncated, ...(exitStatus !== null && { exitStatus }) };
            }
            case METHOD.terminalRelease: {
                terminals.release(params.terminalId as string);

                return {};
            }
            case METHOD.terminalWaitForExit: {
                return await terminals.waitForExit(params.terminalId as string);
            }
            default: {
                throw new RpcError(METHOD_NOT_FOUND, "method not found");
            }
        }
    }

    /** Asks the person whether the command may run (allow once or decline), then has the core start it in the sandbox. */
    private async createTerminal(terminals: SessionTerminals, params: Record<string, unknown>, asked: AgentRequest): Promise<string> {
        const { cwd, env, line, outputByteLimit, shown } = createRequestOf(params);

        // The person approves the text the screen shows. A configured secret anywhere in what is shown (the command, its variables
        // or its working folder) is masked there, so the text approved would differ from what runs: such a request is refused.
        const { scrub } = this.options.process;

        if (scrub(shown) !== shown || (cwd !== undefined && scrub(cwd) !== cwd)) {
            throw new RpcError(INVALID_PARAMS, "the command contains a configured secret, so it cannot be shown for approval");
        }

        if (terminals.live >= MAX_SESSION_TERMINALS) {
            throw new RpcError(INVALID_PARAMS, `at most ${String(MAX_SESSION_TERMINALS)} terminals at once; release one first`);
        }

        // The host's own options, never the agent's: only "allow once" and "decline" can be chosen.
        const request = {
            options: [
                { kind: "allow_once", name: "Allow once", optionId: "allow" },
                { kind: "reject_once", name: "Decline", optionId: "decline" },
            ],
            sessionId: this.agentSessionId,
            toolCall: {
                kind: "execute",
                rawInput: { command: shown, ...(cwd !== undefined && { cwd }) },
                title: "Run a command in a terminal",
                toolCallId: `terminal-${randomUUID()}`,
            },
        };
        // `requester`: the turn it was allowed in. A cancel of it must end this command even if a queued turn has since reset `cancelRequested`.
        const { outcome, turn: requester } = await this.decideWithTurn(request, asked, true, true);

        if (asked.withdrawn.aborted) {
            throw new RpcError(REQUEST_CANCELLED, "the request was withdrawn");
        }

        if (outcome.outcome !== "selected" || outcome.optionId !== "allow") {
            throw new RpcError(INVALID_PARAMS, "the command was not allowed");
        }

        try {
            const terminalId = await terminals.create(
                {
                    agentKey: this.options.agentKey,
                    env,
                    folder: this.options.folder,
                    line,
                    ...(cwd !== undefined && { cwd }),
                    ...(outputByteLimit !== undefined && { outputByteLimit }),
                },
                requester?.id,
            );

            // The asking turn was cancelled while the command was starting, and `killTurn` ran before it existed: it ends here.
            // Once the turn has ended, a queued turn is current, and a reset `cancelRequested` no longer says anything about it.
            if (asked.withdrawn.aborted) {
                terminals.release(terminalId);

                throw new RpcError(REQUEST_CANCELLED, "the request was withdrawn");
            }

            if (this.current !== requester || this.cancelRequested || this.closing === requester) {
                terminals.release(terminalId);

                throw new Error("the turn ended before the command started");
            }

            return terminalId;
        } catch (error) {
            throw this.startFailure(error, asked);
        }
    }

    /** What the agent is told when its command did not start. */
    private startFailure(error: unknown, asked: AgentRequest): RpcError {
        if (error instanceof RpcError) {
            return error;
        }

        if (asked.withdrawn.aborted) {
            return new RpcError(REQUEST_CANCELLED, "the request was withdrawn");
        }

        // The core's refusal names no value the agent did not send; it is still masked like the rest.
        return new RpcError(INTERNAL_ERROR, this.options.process.scrub(error instanceof Error ? error.message : "the terminal could not start"));
    }

    /** A terminal printed more or ended: each tool call that shows it is reported again, with its output and, once it ended, how. */
    private onTerminalPrinted(terminalId: string): void {
        for (const [toolId, shown] of this.toolTerminal) {
            const tool = shown === terminalId ? this.tools.get(toolId) : undefined;

            if (tool !== undefined) {
                this.observeTool(tool);
            }
        }
    }

    /** The process exiting ends the session, whatever else was going on. */
    private async watchExit(): Promise<void> {
        const { code, outOfMemory, signal } = await this.options.process.gone;

        if (outOfMemory === true) {
            this.end(OUT_OF_MEMORY, "agent_ended");

            return;
        }

        const how = signal === null ? `with code ${String(code)}` : `on ${signal}`;
        const stderr = this.guidanceSent ? "" : this.options.process.stderrTail().trim();

        this.end(`the agent exited ${how}${stderr === "" ? "" : `: ${stderr}`}`, "agent_ended");
    }
}
