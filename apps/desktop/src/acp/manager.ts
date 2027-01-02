/**
 * The agents running on this computer. It asks the core for a spawn plan (which refuses what the user has not
 * set up), starts the process, and keeps the sessions the local window shows.
 *
 * Only the main process holds this: the window gets snapshots and sends commands through the local channels.
 */
import { rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

import type { CapabilityReport } from "@neore/ai/capabilities";
import { isContinuePrompt } from "@neore/ai/utils";

import type { AgentSessionProcess } from "../device/load-agents";
import type { AgentLinks } from "../inference/links";
import type { SessionLink } from "../inference/session-link";
import type { SleepLock } from "../keep-awake";
import { isFirstPartyAgent, requireSupported } from "./agent-platform";
import { reportFromHandshake, steers } from "./capabilities";
import type { CheckpointRoot, Checkpoints } from "./checkpoints";
import { rootIdOf } from "./checkpoints";
import type { ConnectedServers } from "./connected-servers";
import type { EstimateSource, TurnTokens } from "./cost-estimate";
import { ForkHeldError } from "./fork-held";
import type { GatewayGrant, GatewayStart, GatewayTokens } from "./gateway-token";
import { GATEWAY_NOTICE } from "./gateway-token";
import type { HookApprovals } from "./hooks/approvals";
import type { HookFs } from "./hooks/fs";
import { nodeHookFs } from "./hooks/fs";
import { FORK_HOLD_DEADLINE_MS, HookRunner } from "./hooks/runner";
import type { HooksView } from "./hooks/types";
import type { ForkHoldReserved, ForkRenewal } from "./host-events";
import { CHECKPOINT_POSTING } from "./host-events";
import type { HostSessionInfo, SessionObserver } from "./ingest";
import { JsonRpcConnection } from "./jsonrpc";
import type { MoveRefusal } from "./move/types";
import type { OriginKind, OriginPrompt, RunEvent } from "./origin-prompts";
import type { PermissionGate } from "./permission";
import { declineGate } from "./permission";
import type { StopResult, StopTarget } from "./ports/ports";
import { PortsService } from "./ports/ports";
import { readPortListeners, realPortsSystem } from "./ports/system";
import type { PortRow, PreviewOutcome, PreviewRequest, PreviewWindowHandle } from "./preview/controller";
import { PREVIEW_REASON, PreviewController } from "./preview/controller";
import { listenDirect } from "./preview/direct/listener";
import type { OpenablePreview } from "./preview/eligibility";
import { probeHttp } from "./preview/probe";
import type { ShareDependencies, ShareOutcome } from "./preview/share";
import { SHARE_REASON, ShareController } from "./preview/share";
import type { AgentProcess, Spawner } from "./process";
import type { ProcessRow } from "./processes";
import { PromptNotSentError } from "./prompt-not-sent";
import type { Handshake } from "./protocol";
import { initialize } from "./protocol";
import type { QuestionGate } from "./question";
import type { QuietRun } from "./quiet-runs";
import type { QuotaPool, QuotaSource } from "./quota";
import { NO_SAVED_RECORD } from "./saved-record";
import type { SendResult, SessionCheckpoints, SessionOptions } from "./session";
import { AgentSession, NO_ORIGIN } from "./session";
import { coveredFolders, coveringFor } from "./session-root";
import { AgentSignedOutError } from "./signed-out";
import type { StartModel } from "./start-model";
import type { TerminalHost } from "./terminals";
import type { AcpApprovals, AcpUpdate, ProbeResult, RefusedPrompt, SessionSnapshot, SessionStatus, SessionSummary, SpawnPlan } from "./types";
import type { ProjectStanding } from "./untrusted-project";
import { ProjectNotAcceptedError, unaccepted } from "./untrusted-project";
import { webSearchOff } from "./web-search-off";
import type { ProjectAlone, WithoutProject } from "./without-project";
import { withoutProject } from "./without-project";

/** The window is told about changes at most this often; streamed text would otherwise re-render per chunk. */
const CHANGE_INTERVAL_MS = 50;
const MAX_SESSIONS = 8;
/** How many threads, and lines of each, are kept until a session of the thread has said them. */
const MAX_OWED_THREADS = 100;
const MAX_OWED_NOTES = 4;

/** How long a failed handshake waits for the agent process to settle before its stderr is read. */
const SPAWN_SETTLE_MS = 200;

/**
 * How long a hook's prompt may take to be built (its file read again) after a clear answer. The answer's reservation of the chat lapses on the
 * backend after 30 s (`FORK_RESERVATION_TTL_MS`); a build that outlasts this gives the reservation back and refuses the prompt, so the
 * hand-over never happens after the lease ran out and a fork was queued.
 */
const FORK_PREPARE_DEADLINE_MS = 10_000;

/**
 * How often a prompt typed here renews its reservation of the chat on the backend while the turn's start is still being posted. The backend's
 * lease is 30 s (`FORK_RESERVATION_TTL_MS`), so a renewal every 20 s keeps it live with room for one that is slow. A renewal the backend could not be
 * reached for is tried again after `FORK_RENEW_RETRY_MS`, inside the lease; the backend answers a renewal of a reservation already gone as refused,
 * and the renewals end, so after that only this computer's own wait holds the chat.
 */
const FORK_RENEW_INTERVAL_MS = 20_000;

/**
 * How soon a renewal that could not reach the backend is tried again. The lease is still live for the 10 s after a renewal at 20 s, so a 4 s
 * retry gives two more tries before it lapses at 30 s; one a full interval later would land past the lease, after it had already gone.
 */
const FORK_RENEW_RETRY_MS = 4000;

/**
 * The most a prompt typed here keeps its reservation of the chat, from the moment its turn runs, while the backend has not yet recorded the
 * turn's start: the same 2 minutes as a held hook trigger (`FORK_HOLD_DEADLINE_MS`), so a computer that stays offline cannot block a fork of the
 * chat for longer than a held hook is kept. A start post that is still retrying until then is given up on and the reservation given back.
 */
const FORK_TURN_POST_DEADLINE_MS = FORK_HOLD_DEADLINE_MS;

/** Builds a hook's prompt, or throws {@link ForkHeldError} when that takes longer than `ms`. A build that finishes later is ignored. */
const preparedWithin = async (prepare: () => Promise<string>, ms: number): Promise<string> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const building = prepare();

    try {
        return await Promise.race([
            building,
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => {
                    reject(new ForkHeldError());
                }, ms);
            }),
        ]);
    } finally {
        clearTimeout(timer);
        // The build may still fail after it lost the race: nobody is left to hear it.
        // eslint-disable-next-line unicorn/prefer-await -- the race is over; this only keeps a late rejection from being unhandled
        building.catch(() => undefined);
    }
};

/** A leftover scratch folder is no reason to fail the probe that was already answered. */
const removeQuietly = async (folder: string): Promise<void> => {
    try {
        await rm(folder, { force: true, recursive: true });
    } catch {
        // The OS clears its temp folder eventually.
    }
};

/** Gives the backend's reservation back. Not awaited: the person is not kept waiting on it, and a release that fails only leaves the lease to lapse. */
const giveBack = (release: (() => Promise<void>) | undefined): void => {
    // eslint-disable-next-line unicorn/prefer-await -- not awaited on purpose (see above)
    release?.().catch(() => undefined);
};

/** The backend's reservation of the chat against a fork for one prompt, if its answer made one: a queued prompt's second answer replaces it. */
interface Reservation {
    release?: () => Promise<void>;
    renew?: () => Promise<ForkRenewal>;
    /** When the answer that made it arrived (the manager's clock): its lease runs from there, so the first renewal is timed from it. */
    takenAt?: number;
}

/**
 * Renews the reservation on the backend after `firstMs` and then every `intervalMs`, until the returned function ends it or the backend refuses a
 * renewal (the reservation is gone there). A chain of timeouts, never an interval: the next one is armed once the last answer is in, and nothing is
 * armed after the end. A reservation that cannot be renewed (an older backend's answer) has no chain.
 */
const renewWhile = (reservation: Reservation, intervalMs: number, firstMs: number): (() => void) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let live = reservation.renew !== undefined;

    const renewOnce = async (): Promise<void> => {
        let renewal: ForkRenewal | undefined;

        try {
            renewal = live ? await reservation.renew?.() : undefined;
        } catch {
            // `renew` never throws; one that did is only no answer.
            renewal = "unreachable";
        }

        if (live && renewal !== undefined && renewal !== "refused") {
            arm(renewal === "unreachable" ? Math.min(FORK_RENEW_RETRY_MS, intervalMs) : intervalMs);
        }
    };

    const arm = (waitMs: number): void => {
        timer = setTimeout(() => {
            // eslint-disable-next-line unicorn/prefer-await -- a timer callback; `renewOnce` never rejects
            renewOnce().catch(() => undefined);
        }, waitMs);
    };

    if (live) {
        arm(firstMs);
    }

    return () => {
        live = false;
        clearTimeout(timer);
    };
};

const STOPPED_MESSAGE = "the prompt was stopped before it was sent";

/** How {@link AcpManager.sendLocal} is told to judge a prompt. */
interface LocalPromptOptions {
    onlyIfIdle?: boolean;
    /** Words the person added to this turn from the web or the phone, which the agent handed back. */
    steer?: { onDropped?: () => void; turnId: string };
    /** The person typed all of it in the agent's window. A hook's prompt, and words from the web or the phone, never say so: what does not is taken as written. */
    typed?: boolean;
}

/** How many refused typed prompts a session keeps for the window to pick up. */
const MAX_KEPT_REFUSALS = 5;

/** A prompt that is in the session: what `send` answered, and when its turn is recorded by the backend (the end of its fork reservation). */
interface HandedOver {
    recorded: Promise<void>;
    result: SendResult;
}

export interface ManagerOptions {
    appVersion: string;
    /** Told where the agent of a start nobody typed is about to run, before its process starts (`unattended/grants.rs`). Never rejects. */
    beforeUnwatched?: (sessionId: string, folder: string) => Promise<void>;
    cancelGraceMs?: number;
    /** Records the files of this computer's folders around each coding turn (`checkpoints/`). Absent (a server's manager): no turn is recorded. */
    checkpoints?: Pick<Checkpoints, "afterTurn" | "beforeTurn" | "turnFiles">;

    /**
     * Throws where an agent that runs in the folder may not start its own program again, as a start there would be refused (`session.ts#takeAsWritten`). Absent: the
     * {@link plan} says so, since this computer's core looks at the project each time it makes one.
     */
    checkProject?: (agentKey: string, folder: string) => Promise<void>;
    /** The person's MCP servers for agents on this computer (`connected-servers.ts`). Absent, and for a folder on a server: an agent is given none. */
    connectedServers?: ConnectedServers;
    /** Ends the agent of a run that was quiet for longest (`QuietRuns.makeRoom`): called where {@link ManagerOptions.freePlaces} freed none. */
    endQuietRun?: (isFull: () => boolean) => Promise<void>;
    /** Counts what a prompt took, or that nobody can say, for an agent that names no cost (`cost-estimate.ts`). */
    estimateCost?: (source: EstimateSource, turns: TurnTokens[] | undefined) => Promise<number | undefined>;
    /** The agents run on another machine (a server): their folder is not one of this computer's, so none of its files are read for them. */
    folderIsRemote?: boolean;
    /** How long a hook's prompt may take to build once the backend has answered (default 10 s, well inside the backend's 30 s reservation). */
    forkPrepareMs?: number;
    /** How often a prompt typed here renews its reservation while its turn start is not acknowledged by the backend (default 20 s). */
    forkRenewMs?: number;
    /** The most a prompt typed here keeps its reservation of the chat while its turn start is not acknowledged by the backend (default 2 minutes). */
    forkTurnPostMs?: number;
    /** Asks which idle sessions have lost their chat and ends those (`HostPoster.checkSessions`): called before a start is refused for want of a place. */
    freePlaces?: () => Promise<void>;
    gate?: PermissionGate;

    /** The gateway tokens of the web-started sessions of Neore's own agent (`gateway-token.ts`). Absent: no session asks for one. */
    gateway?: GatewayTokens;

    /** File-event hooks (`hooks/runner.ts`). Without it, a folder's `.neore/hooks.json` is not looked at. */
    hooks?: { approvals: HookApprovals; forkRetryMs?: number; fs?: HookFs };

    /** The label of the folder the user approved for this agent (never its path), for the backend's thread. Undefined: keep the session on this computer. */
    hostInfo?: (agentKey: string, folder: string) => Pick<HostSessionInfo, "folderId" | "folderLabel" | "worktreeBranch" | "worktreeId"> | undefined;

    /** Whether the account removed the computer or the server this manager runs agents for (`RemovedDevices`): none starts there then. */
    isRemoved?: () => boolean | "unknown";

    /**
     * The agents linked to a model server of the person's own (`inference/links.ts`). A start of one gets what it is handed here or does not happen:
     * without it the agent would use its own account. Absent (a server's manager): no agent is linked.
     */
    links?: Pick<AgentLinks, "isLinked" | "start">;
    /** Where sessions say what they measured (child buffering). */
    log?: (message: string) => void;
    /** A monotonic clock in milliseconds, for the build deadline above (default `performance.now`); a test injects its own. */
    now?: () => number;
    /** Saves what the sessions do on the backend (`ingest.ts`). Without it, sessions stay on this computer. */
    observer?: SessionObserver;
    /** A session of an agent that is not Neore's own is open, with the agent's own id of it (`agent-usage/session-ids.ts`). */
    onAgentSession?: (nativeSessionId: string) => void;
    /** Told that the window should read the sessions again. */
    onChange: () => void;
    /** Told what an agent says is used of its account's plan (`quota.ts`). */
    onQuota?: (source: QuotaSource, pools: QuotaPool[]) => void;
    /** What became of the run nobody was there for that the chat of this thread may have begun with. */
    onRun?: (threadId: string, event: RunEvent) => void;
    /** A session of Neore's own agent is open, with the agent's own id of it: the id of the record the agent saves (`device/saved-sessions.ts` lists it). */
    onSavedSession?: (nativeSessionId: string) => void;

    /** Opens the isolated window a port preview shows in (`preview/window.ts`). Without it no preview opens. */
    openPreviewWindow?: (target: OpenablePreview) => PreviewWindowHandle;

    /**
     * The core's list of the sessions open now (`acpSessionOpened` / `acpSessionClosed`). A session the backend started is opened once its
     * agent answered, and closed as soon as it ended or its start failed; the core opens only a session its own check of the start announced.
     */
    openSessions?: { closed: (sessionId: string) => void; opened: (sessionId: string) => boolean };
    /** Notes a session that opened on this computer and answers whether an API key began its chat (`origin_sessions.rs`). Absent on a server, where none can. */
    originSessionOpened?: (nativeSessionId: string, opened: { byOrigin: boolean; from: string | undefined; isFork: boolean }) => boolean;

    /** Whether a prompt nobody typed began the chat of an agent's saved session, as this computer noted it. */
    originSessionStarted?: (nativeSessionId: string) => boolean;

    /**
     * `device-core`'s `acpSpawnPlanAsync`, parsed. Throws when the agent or folder is not allowed. `gateway` is a minted token and the gateway's address,
     * given only for Neore's own agent on the gateway route (the core refuses it anywhere else); a plan made with it holds the token in `secrets`.
     */
    plan: (agentKey: string, folder: string | null, gateway?: GatewayGrant) => Promise<SpawnPlan> | SpawnPlan;

    /** The platform the agents' commands are judged for (default this one); a test injects its own. */
    platform?: NodeJS.Platform;
    /** What sharing an open preview with the person's other devices needs. Absent in a build without a relay: nothing is offered then. */
    previewShare?: Pick<ShareDependencies, "confirm" | "connect" | "domain" | "isDirectOn" | "post">;
    /** What an agent needs to work in a folder without the project's own settings, or undefined where that cannot be said. Absent on a server. */
    projectAlone?: (agentKey: string, folder: string) => Promise<ProjectAlone | undefined>;
    /** Whether the project in a folder is what the person accepted of it (`untrusted-project.ts#projectStanding`). Absent on a server, where nothing unwatched starts. */
    projectStanding?: (agentKey: string, folder: string) => Promise<ProjectStanding>;
    /** Where the agents' form questions are asked (`question.ts`). Without it no session offers the capability. */
    questions?: QuestionGate;
    /** Whether `agentKey` is Neore's own agent, from the core's view as it is now (its `firstParty` flag): judged before anything is planned or closed. */
    registered?: (agentKey: string) => Pick<SpawnPlan, "firstParty"> | undefined;
    /** Held while any of this manager's turns runs, so the computer does not sleep mid-turn (`keep-awake.ts`). */
    sleepLock?: SleepLock;
    spawn: Spawner;
    startupTimeoutMs?: number;
    /** The core's terminals (`terminals.ts`), offered to agents whose folder is on this computer. Without it, none is. */
    terminals?: TerminalHost;
}

interface PlanOptions {
    /** The session goes without the project's own settings, where that is known of the agent (`without-project.ts`). */
    isAlone?: boolean;
    /** Nobody typed what the start is for. */
    isUnwatched?: boolean;
    /** Of a start the backend asked for. */
    sessionId?: string;
    takesPrompts?: boolean;
}

/** What a session has to know when it goes without the project's own settings. */
type ProjectFields = Pick<SessionOptions, "webSearchOff" | "withoutProject">;

/** The agent session a backend start opens from: one to load again (`nativeSessionId`) or one to fork (`forkSessionId`). */
const savedSessionFields = (remote: {
    asks?: boolean;
    forkSessionId?: string;
    guidanceMayBeHeld?: boolean;
    model?: StartModel;
    nativeSessionId?: string;
}): { forkSessionId?: string; guidanceMayBeHeld?: boolean; hasToAsk?: true; resumeSessionId?: string; startModel?: StartModel } => {
    return {
        ...(remote.asks === true && { hasToAsk: true as const }),
        ...(remote.forkSessionId !== undefined && { forkSessionId: remote.forkSessionId }),
        ...(remote.guidanceMayBeHeld !== undefined && { guidanceMayBeHeld: remote.guidanceMayBeHeld }),
        ...(remote.model !== undefined && { startModel: remote.model }),
        ...(remote.nativeSessionId !== undefined && { resumeSessionId: remote.nativeSessionId }),
    };
};

// What the person is told when a prompt typed here is refused for a chat whose fork is still being copied (or that could not be checked).
export { FORK_HELD_MESSAGE } from "./fork-held";

/** What a session of `root` records its turns with: the one `Checkpoints` of the computer, bound to the root. */
const checkpointsOf = (checkpoints: Pick<Checkpoints, "afterTurn" | "beforeTurn" | "turnFiles">, root: CheckpointRoot): SessionCheckpoints => {
    return {
        afterTurn: async (turnId) => await checkpoints.afterTurn(root, turnId),
        beforeTurn: async (turn) => await checkpoints.beforeTurn(root, turn),
        turnFiles: async (turnId, paths, limits) => await checkpoints.turnFiles(root, turnId, paths, limits),
    };
};

/** A plan that is not used, or whose start failed: the scratch folder a probe plan made for itself goes, and so does a link's address. */
const dropPlan = async (plan: SpawnPlan, link: SessionLink | undefined): Promise<void> => {
    link?.close();

    if (plan.scratch) {
        await removeQuietly(plan.cwd);
    }
};

/** A line of the app's still owed to a thread: to its chat, to its agent, or to both, each settled by itself. */
interface OwedNote {
    note: string;
    waiting: Set<"agent" | "chat">;
}

/** Whether the prompt that takes `handoff` brings a key's words with it, as the backend's answer said of what it offered. */
const takesKeyWords = (offered: ForkHoldReserved["pendingHandoff"], handoff: string | undefined): boolean => handoff !== undefined && offered?.keyWords === true;

/** Whether a session still holds its folder: not ended, or ended with the agent's process not yet gone. */
const holdsFolder = (session: AgentSession): boolean => session.summary().status !== "ended" || session.holdsProcess();

export class AcpManager {
    private changeTimer: ReturnType<typeof setTimeout> | undefined;

    /** The id of the record Neore's own agent saves, by the app's session id: the sessions of that agent only. */
    private readonly savedIds = new Map<string, string>();

    /** Agents whose account is changing (`holdingAgent`): none of their sessions may start. */
    private readonly held = new Set<string>();

    /**
     * Imports and installs running now, per agent (`usingAgent`): a sign-out waits for them, so no import stays connected
     * to the account it removes and no install changes the program whose account it checks.
     */
    private readonly inUse = new Map<string, Set<Promise<unknown>>>();

    private readonly processes = new Set<AgentProcess>();

    /** Set when the manager is dropped with its server: no start may spawn on it from then on. */
    private retired = false;

    /** Starts that have asked for a plan and not yet registered a session; they hold a place under `MAX_SESSIONS`. */
    private starting = 0;

    /** What each agent's approval and program looked like at the last `closeUnapproved`, by key. */
    private readonly approvalState = new Map<string, string>();

    /** Bumped for an agent whose approval or installed program may have changed: a plan of it made across a bump is made again. */
    private readonly revocations = new Map<string, number>();

    /** Agents with a plan being made now; an agent not seen before counts as changed for them. */
    private readonly planning = new Map<string, number>();

    /** The hook runner of each session that has one; it lives and dies with the session. */
    private readonly runners = new Map<string, HookRunner>();

    /** What each agent said of itself at its last handshake, by key. Forgotten when the agent's command may have changed. */
    private readonly introductions = new Map<string, { name: string; report: CapabilityReport }>();

    /** Sessions with a prompt typed on this computer that is not yet recorded as a turn by the backend, with how many (the window and a hook can overlap). */
    private readonly sendReservations = new Map<string, number>();

    /** Sessions a move into a worktree holds (`holdForMove`): no turn starts in them meanwhile. */
    private readonly moving = new Map<string, AgentSession>();

    /** The tail of each session's prompts typed here that are being handed over, so a later one waits for the one before it (`sendLocal`). It never rejects. */
    private readonly sendChains = new Map<string, Promise<void>>();

    /** Typed prompts refused after they were queued, by session, oldest first; counted by `refusalCount` so the window can tell which it has seen. */
    private readonly refusals = new Map<string, RefusedPrompt[]>();

    /**
     * The pending handoff a prompt typed here has put in front of itself, by session: taken when the prompt is sent and kept once its turn ran, given
     * back when the prompt is refused or dropped before it did. The backend only learns of it from that prompt's turn start, so an answer asked
     * before that (the next prompt, or a queued one) still offers the same text: it is not put in front of a second prompt.
     */
    private readonly handoffsTaken = new Map<string, string>();

    private refusalCount = 0;

    private readonly sessions = new Map<string, AgentSession>();

    /** Lines of a thread that no session has said yet ({@link AcpManager.tellThread}), by thread id; the longest untouched thread first. */
    private readonly owedNotes = new Map<string, OwedNote[]>();

    /** The root (folder and worktree) each host session works in, for the checkpoints of its turns and for judging whether a restore of a root may start. */
    private readonly roots = new WeakMap<AgentSession, CheckpointRoot>();

    private readonly portsService = new PortsService(realPortsSystem);

    /** The one preview each session may have open (`preview/controller.ts`). */
    private readonly previews: PreviewController;

    /** The shares of the open previews (`preview/share.ts`). */
    private readonly shares: ShareController | undefined;

    public constructor(private readonly options: ManagerOptions) {
        const repeat = (run: () => void, ms: number): (() => void) => {
            const timer = setInterval(run, ms);

            return () => clearInterval(timer);
        };

        this.shares =
            options.previewShare === undefined
                ? undefined
                : new ShareController({
                    ...options.previewShare,
                    listen: (direct) => listenDirect({ ...direct, log: (message) => options.log?.(message) }),
                    log: (message) => options.log?.(message),
                    now: Date.now,
                    onChange: () => this.changed(),
                    repeat,
                });
        this.previews = new PreviewController({
            list: async (agentPid) => await this.portsService.list(agentPid),
            listeners: readPortListeners,
            log: (message) => options.log?.(message),
            now: Date.now,
            onChange: () => this.changed(),
            onEnded: (sessionId) => this.shares?.stop(sessionId, SHARE_REASON.previewEnded),
            openWindow: options.openPreviewWindow,
            probe: probeHttp,
            repeat,
        });
    }

    /**
     * Starts the agent, runs the handshake and stops it. Opens no session, so it creates nothing in the agent's
     * own history and needs no folder.
     */
    public async probe(agentKey: string): Promise<ProbeResult> {
        return await this.withAgent(agentKey, null, {}, async ({ handshake }) => {
            return {
                agentName: handshake.agentName,
                agentVersion: handshake.agentVersion,
                ...(handshake.confinement !== "" && { confinement: handshake.confinement }),
                protocolVersion: handshake.protocolVersion,
            };
        });
    }

    /**
     * Runs one of the agent's own commands (its launch with `args` added) and hands `use` a JSON-RPC connection to it, for a command that
     * speaks it without the `jsonrpc` member; stops it however that ends. Nothing the command asks is answered.
     */
    public async withCommand<Result>(agentKey: string, args: string[], use: (connection: JsonRpcConnection) => Promise<Result>): Promise<Result> {
        return await this.withProcess(agentKey, null, { args, bare: true }, async ({ connection }) => await use(connection));
    }

    /**
     * Starts the agent, runs the handshake, hands `use` the open connection, and stops the agent however that ends. No
     * session is opened unless `use` opens one. `folder` is null for a probe (a scratch folder stands in). Agent output
     * that reaches an error is masked with the values the user set.
     */
    public async withAgent<Result>(
        agentKey: string,
        folder: string | null,
        handlers: {
            /** The agent may list its own login command (`terminal` methods): only a sign-in connection, on a computer with a terminal, sets it. */
            authTerminal?: boolean;
            notification?: (method: string, params: unknown) => void;

            /**
             * Answers the agent's requests. With it the connection also offers URL elicitation, so an agent may ask for a link to be
             * shown: only a connection opened to sign in sets it (`sign-in.ts`). Without it every request is refused.
             */
            request?: (method: string, params: unknown) => Promise<unknown>;
        },
        use: (agent: {
            connection: JsonRpcConnection;
            handshake: Handshake;
            plan: SpawnPlan;
            report: CapabilityReport;
            scrub: (text: string) => string;
            secretLength: number;
        }) => Promise<Result>,
    ): Promise<Result> {
        return await this.withProcess(agentKey, folder, { handlers }, async ({ child, connection, plan }) => {
            let handshake: Handshake;

            try {
                handshake = await initialize(connection, this.options.appVersion, this.options.startupTimeoutMs, { authTerminal: handlers.authTerminal === true, elicitationUrl: handlers.request !== undefined });
            } catch (error) {
                // A stdin write to a missing command fails with EPIPE, and its spawn error can arrive a tick later.
                // Wait briefly for the process to settle (`gone` also resolves on a spawn error), so the stderr
                // tail names the cause rather than only the broken pipe.
                await Promise.race([child.gone, delay(SPAWN_SETTLE_MS)]);
                const stderr = child.stderrTail().trim();

                // eslint-disable-next-line preserve-caught-error -- the cause is the agent's own error, which can quote its environment
                throw new Error(`${(error as Error).message}${stderr === "" ? "" : `: ${stderr}`}`);
            }

            const report = reportFromHandshake(handshake.capabilities, Date.now(), steers(handshake, plan.firstParty, this.options.folderIsRemote === true));

            this.introductions.set(agentKey, { name: handshake.agentId, report });

            return await use({ connection, handshake, plan, report, scrub: child.scrub, secretLength: child.secretLength });
        });
    }

    /** What the agent called itself the last time it was started, since this app began. */
    public nameOf(agentKey: string): string | undefined {
        return this.introductions.get(agentKey)?.name;
    }

    /** What each agent reported the last time it was started; an agent not started since this app began has none. */
    public allReports(): Record<string, CapabilityReport> {
        return Object.fromEntries([...this.introductions].map(([agentKey, { report }]) => [agentKey, report]));
    }

    /** The agent's command may have changed: what it reported no longer says what it can do. */
    public forgetReport(agentKey: string): void {
        this.introductions.delete(agentKey);
        this.changed();
    }

    /** `remote` is set for a session the backend started (`acp_start`): it goes by the id and thread the backend made. */
    public async startSession(
        agentKey: string,
        agentLabel: string,
        folder: string,
        remote?: {
            /** An agent asked for it: the session opens in the mode in which its agent asks, or not at all. */
            asks?: boolean;
            folderId: string;
            forkSessionId?: string;
            guidanceMayBeHeld?: boolean;
            model?: StartModel;
            nativeSessionId?: string;
            sessionId: string;
            /** An API key made the chat with this start. */
            startedByOrigin?: boolean;
            threadId: string;
            /** Nobody typed what this start is for: no process starts in a project that is not what the person accepted ({@link ManagerOptions.projectStanding}). */
            unwatched?: boolean;
        },
        /** Asked in the step that starts the agent's process: throws when the start was called off meanwhile. */
        assertStillWanted?: () => void,
    ): Promise<string> {
        // Before anything is closed: a start refused for a sign-out, or for a platform that cannot run the agent, must not end
        // the thread's session either.
        this.refuseHeld(agentKey);
        this.refuseUnsupported(agentKey);

        // The backend ends a thread's session when it starts the next one in that thread (an agent switch, `/clear`): the
        // one this computer still runs for it is closed, or every switch or clear would leave an agent process behind.
        if (remote !== undefined) {
            await this.closeSuperseded(remote.threadId);
        }

        if (this.isFull()) {
            await this.options.freePlaces?.();
        }

        if (this.isFull()) {
            await this.options.endQuietRun?.(() => this.isFull());
        }

        this.refuseStart(agentKey);

        // The slot is held while the plan is made, so starts that overlap cannot all pass the check in `refuseStart`.
        this.starting += 1;

        let holding = true;
        // Whether the plan is Neore's own agent, which saves a record of each session.
        let firstParty = false;
        // The runner needs the session to prompt and the session needs the runner to say when its turns start and end.
        let runner: HookRunner | undefined;
        let session: AgentSession;

        // The one ask of this start for a gateway token (`gateway-token.ts`); a start that is not web-started, or has no gateway, has none.
        const ask = this.options.gateway?.forStart(remote);

        try {
            // Spawned and registered in the continuation that checked the plan is current: a revocation queued behind
            // the plan finds the session and closes it, instead of missing a process not registered yet.
            session = await this.planCurrent(agentKey, folder, (plan, link, projectFields) => {
                requireSupported(plan, this.options.platform);
                firstParty = plan.firstParty;
                // The session takes over the place the start held.
                this.starting -= 1;
                holding = false;
                // The plan is made off the main thread: a sign-out or the server's removal can have begun meanwhile.
                this.refuseSpawn(agentKey);
                assertStillWanted?.();

                const child = this.spawn(plan, agentKey, ask?.grant);
                const folderInfo = this.options.hostInfo?.(agentKey, plan.cwd);
                const { hooks } = this.options;
                // The fields only a remote, a resumed or a host-run session has.
                const remoteFields = remote === undefined ? {} : { sessionId: remote.sessionId, threadId: remote.threadId };
                const resumeFields = remote === undefined ? {} : savedSessionFields(remote);
                const { observer } = this.options;
                const hostFields = folderInfo === undefined || observer === undefined ? {} : { hostInfo: { agentKey, agentLabel, ...folderInfo }, observer };
                // A session the backend sees, on this computer's own folders has a root: a restore of it waits for the session, whatever records its turns.
                const { checkpoints, folderIsRemote } = this.options;
                const root: CheckpointRoot | undefined =
                    folderIsRemote === true || folderInfo === undefined || observer === undefined
                        ? undefined
                        : { folderId: folderInfo.folderId, path: plan.cwd, ...(folderInfo.worktreeId !== undefined && { worktreeId: folderInfo.worktreeId }) };
                // Its turns are recorded when posting is on, the platform has checkpoints and this manager has a recorder.
                const recorded = root !== undefined && checkpoints !== undefined && CHECKPOINT_POSTING;
                let created: AgentSession;

                try {
                    created = new AgentSession({
                        agentKey,
                        agentLabel,
                        appVersion: this.options.appVersion,
                        cancelGraceMs: this.options.cancelGraceMs,
                        ...(recorded && { checkpoints: checkpointsOf(checkpoints, root) }),
                        // Only for a session the backend sees, on this computer: the servers are reached over its loopback address.
                        ...(root !== undefined && this.options.connectedServers !== undefined && { connectedServers: this.options.connectedServers }),
                        checkProject: async () => {
                            await (this.options.checkProject ?? this.options.plan)(agentKey, plan.cwd);
                        },
                        firstParty: plan.firstParty,
                        folder: plan.cwd,
                        folderIsRemote: this.options.folderIsRemote,
                        forkSourceBusy: (source) => this.sourceTakingTurn(agentKey, source),
                        gate: this.options.gate ?? declineGate,
                        heldForMove: () => this.moving.has(created.id),
                        ...(this.options.originSessionOpened !== undefined && {
                            isOriginChat: (native, opened) =>
                                // A start that asks for a saved session makes no chat, whatever the call says.
                                this.options.originSessionOpened?.(native, { ...opened, byOrigin: remote?.startedByOrigin === true && opened.from === undefined }) === true,
                        }),
                        ...(this.options.questions !== undefined && { questions: this.options.questions }),
                        lifecycle: {
                            ended: (isKeptOut) => {
                                runner?.stop();
                                link?.close();

                                // Once per session object, whatever ended it, a failed start included.
                                if (remote !== undefined) {
                                    this.sessionOver(remote.sessionId, isKeptOut);
                                }
                            },
                            turnEnded: () => runner?.turnEnded(),
                            turnStarted: () => runner?.turnStarted(),
                        },
                        ...link !== undefined && { link },
                        log: this.options.log,
                        // A start that asked for a token and went on without one says so, once, in the session itself.
                        ...ask?.withoutRoute === true && { notice: GATEWAY_NOTICE },
                        estimateCost: async (asked, turns) => await this.options.estimateCost?.({ ...asked, agentKey }, turns),
                        onChange: () => this.sessionChanged(),
                        onQuota: (pools) => this.options.onQuota?.({ agentKey, agentLabel }, pools),
                        onRun: (event) => this.noteRun(remote?.threadId, event),
                        process: child,
                        startupTimeoutMs: this.options.startupTimeoutMs,
                        terminals: this.options.terminals,
                        ...remoteFields,
                        ...resumeFields,
                        ...hostFields,
                        ...projectFields,
                    });
                } catch (error) {
                    // Nothing holds the agent yet: no session was registered, so nothing else would stop it. It is stopped here, and the
                    // refusal is reported as it was.
                    child.killNow();

                    throw error;
                }

                this.sessions.set(created.id, created);

                this.sayOwedTo(created);

                if (root !== undefined) {
                    this.roots.set(created, root);
                }

                if (hooks !== undefined) {
                    runner = new HookRunner({
                        agentKey,
                        approvals: hooks.approvals,
                        folder: plan.cwd,
                        forkRetryMs: hooks.forkRetryMs,
                        fs: hooks.fs ?? nodeHookFs,
                        isIdle: () => created.summary().status === "idle",
                        log: this.options.log,
                        onChange: () => this.changed(),
                        // A hook's prompt is typed here too: held back while a fork of the chat is being copied. The runner hands over how to build the
                        // prompt, not the prompt: it is built (the hooks file read and checked again) only once the backend has answered.
                        send: async (prepare) => {
                            await this.sendLocal(created.id, prepare, { onlyIfIdle: true });
                        },
                    });
                    this.runners.set(created.id, runner);
                }

                return created;
            }, ask, { isAlone: this.isAlone(remote), isUnwatched: remote?.unwatched, sessionId: remote?.sessionId, takesPrompts: true });
        } catch (error) {
            // A start that failed with a token asked for never reaches a session's end: the revoke is owed here.
            if (remote !== undefined) {
                this.options.gateway?.release(remote.sessionId);
            }

            throw error;
        } finally {
            if (holding) {
                this.starting -= 1;
            }
        }

        // The window may ask for the hooks while the session starts: the runner is looking at the folder from here on,
        // and fires nothing until the session is idle.
        void this.watchFolder(runner);

        try {
            await session.start();

            // Synchronous with the check: a session that ended during its start is never reported open.
            if (remote !== undefined && session.summary().status !== "ended" && this.options.openSessions?.opened(session.id) === false) {
                this.options.log?.(`the core did not open session ${session.id}`);
            }

            if (firstParty) {
                this.listSavedSession(session);
            } else if (session.nativeSessionId !== "") {
                this.options.onAgentSession?.(session.nativeSessionId);
            }
        } catch (error) {
            runner?.stop();

            throw error;
        } finally {
            // A start that failed after the handshake still told what the agent can do.
            if (session.handshake !== undefined) {
                const { agentId, capabilities } = session.handshake;

                this.introductions.set(agentKey, {
                    name: agentId,
                    report: reportFromHandshake(capabilities, Date.now(), steers(session.handshake, firstParty, this.options.folderIsRemote === true)),
                });
            }
        }

        return session.id;
    }

    /** What this computer knows of the session; `undefined` when it has none by that id (not started yet, or forgotten). */
    public statusOf(sessionId: string): SessionStatus | undefined {
        return this.sessions.get(sessionId)?.summary().status;
    }

    /**
     * Why a session cannot be moved into a worktree now (`acp/move/`): it is not open, not idle, has a prompt queued or being handed over (a reservation of the
     * chat), is being moved already, or another session of its folder takes a turn or is still stopping. `undefined` when it can.
     */
    public moveBlocker(sessionId: string): MoveRefusal | undefined {
        const session = this.sessions.get(sessionId);

        if (session === undefined || session.summary().status === "ended") {
            return "session_gone";
        }

        if (this.moving.has(sessionId)) {
            return "work_running";
        }

        if (session.summary().status !== "idle" || session.takingTurn() || (this.sendReservations.get(sessionId) ?? 0) > 0) {
            return "not_idle";
        }

        for (const [id, other] of this.sessions) {
            if (id !== sessionId && other.summary().folder === session.summary().folder && (other.takingTurn() || other.isStopping() || (this.sendReservations.get(id) ?? 0) > 0)) {
                return "other_chat_running";
            }
        }

        return undefined;
    }

    /**
     * Keeps a session that may be moved from taking a turn until the returned function is called: a prompt typed here, one the backend sends and a hook are refused
     * meanwhile, and the file-event hooks of its folder are quiet. `undefined` when it cannot be moved ({@link moveBlocker}). Looked at and held in one step.
     */
    public holdForMove(sessionId: string): (() => void) | undefined {
        const session = this.sessions.get(sessionId);

        if (session === undefined || this.moveBlocker(sessionId) !== undefined) {
            return undefined;
        }

        this.moving.set(sessionId, session);

        const root = this.roots.get(session);
        const quiet = root === undefined ? undefined : this.holdHooks(root);
        let released = false;

        return () => {
            if (released) {
                return;
            }

            released = true;
            this.moving.delete(sessionId);
            quiet?.();
        };
    }

    /** Whether the session is open (known here and not ended), and still the one a move holds: a move that ends with it closed or replaced does not answer `ready`. */
    public isOpen(sessionId: string): boolean {
        const session = this.sessions.get(sessionId);

        return session !== undefined && session.summary().status !== "ended" && (this.moving.get(sessionId) ?? session) === session;
    }

    /** How many terminals the session has running; they end with its process. */
    public terminalCount(sessionId: string): number {
        return this.sessions.get(sessionId)?.terminalCount() ?? 0;
    }

    /** The thread a session the backend started belongs to. */
    public threadOf(sessionId: string): string | undefined {
        return this.sessions.get(sessionId)?.threadId;
    }

    /**
     * `context` is the account guidance the backend sent beside the prompt (`acp/context-frame.ts`): the agent's request carries it, nothing else does.
     * `origin` says what sent a prompt that nobody typed (`acp/origin-prompts.ts`).
     */
    public send(sessionId: string, prompt: string, options: { asWritten?: boolean; context?: string; holdToAsking?: boolean; keepStanding?: boolean; keyWords?: boolean; origin: OriginPrompt | undefined; turnId?: string } = NO_ORIGIN): SendResult {
        this.refuseWhileMoving(sessionId);

        return this.require(sessionId).send(prompt, options);
    }

    /** The turns of this kind of origin that run or wait in the sessions here (`AgentSession.originTurns`). */
    public originTurns(kind: OriginKind): { sessionId: string; turnId: string }[] {
        return this.turnsOf((session) => session.originTurns(kind));
    }

    /** The turns the agents here go on with by themselves after one (`AgentSession.originOwnTurns`). */
    public originOwnTurns(kind: OriginKind): { sessionId: string; turnId: string }[] {
        return this.turnsOf((session) => session.originOwnTurns(kind));
    }

    /**
     * A prompt typed on this computer (the local window, a hook): it asks the backend whether a fork of the session's chat is still being
     * copied, and refuses while one is, or when that cannot be told. A turn taken now would be in the source's agent session before the fork
     * is decided, and the fork would miss it. A prompt the backend already accepted (`acp_send`, held for an opening session) goes through
     * {@link send}, never here: refusing it would leave its turn on "Sending".
     */
    public async sendLocal(
        sessionId: string,
        prompt: string | (() => Promise<string>),
        options: LocalPromptOptions = {},
    ): Promise<SendResult> {
        this.refuseWhileMoving(sessionId);

        // A Stop drops what the session has queued, but not a prompt that is still waiting here for its answer: it is current only while the session's
        // submission epoch is still this one (see `handOver`).
        const submittedAt = this.require(sessionId).submissionEpoch;

        // The session is reserved as taking a turn from the submission until the backend has recorded the turn's start (or the prompt is refused),
        // also while it waits for an earlier prompt's hand-over: a fork that starts from this session meanwhile would otherwise see it idle, or
        // busy only until a short turn is over, and copy the chat without this prompt. {@link sourceTakingTurn} reads the reservation.
        this.sendReservations.set(sessionId, (this.sendReservations.get(sessionId) ?? 0) + 1);

        // One hand-over per session at a time, in the order the prompts were submitted: the backend's answers may come back in another order, and a
        // later prompt must not reach the agent before an earlier one. An earlier prompt that failed does not hold the later ones back.
        const previous = this.sendChains.get(sessionId) ?? Promise.resolve();
        const turn = (async (): Promise<HandedOver> => {
            await previous;

            return await this.handOver(sessionId, prompt, options, submittedAt);
        })();
        const tail = (async (): Promise<void> => {
            try {
                await turn;
            } catch {
                // Its caller hears about it; the next prompt only waits for it to be over.
            }
        })();

        this.sendChains.set(sessionId, tail);

        // Set once the prompt is in the session: its reservation then ends with `recorded`, not with the call.
        let recorded: Promise<void> | undefined;

        try {
            const handedOver = await turn;

            ({ recorded } = handedOver);

            return handedOver.result;
        } finally {
            if (this.sendChains.get(sessionId) === tail) {
                this.sendChains.delete(sessionId);
            }

            // Not awaited: the person is not kept waiting on the backend. `recorded` never rejects and is bounded.
            void this.unreserveWhen(sessionId, recorded);
        }
    }

    public cancel(sessionId: string): void {
        this.require(sessionId).cancel();
    }

    /**
     * Whether any session of this root runs a turn, has one waiting, is handing a typed prompt over, or has ended with its agent still stopping (the process can write to the folder until it exits): a restore of the root is refused then.
     * The root's lock (`Checkpoints`) serialises everything else, so a prompt that arrives later waits for the restore to end.
     */
    public rootBusy(root: Pick<CheckpointRoot, "folderId" | "worktreeId">): boolean {
        for (const [id, session] of this.sessions) {
            const mine = this.roots.get(session);

            if (mine === undefined || rootIdOf(mine) !== rootIdOf(root)) {
                continue;
            }

            if (session.takingTurn() || session.isStopping() || (this.sendReservations.get(id) ?? 0) > 0) {
                return true;
            }
        }

        return false;
    }

    /** Keeps the file-event hooks of every session of `root` quiet while a restore puts files back; the returned function ends it. */
    public holdHooks(root: Pick<CheckpointRoot, "folderId" | "worktreeId">): () => void {
        const releases: (() => void)[] = [];

        for (const [id, session] of this.sessions) {
            const mine = this.roots.get(session);

            if (mine !== undefined && rootIdOf(mine) === rootIdOf(root)) {
                const release = this.runners.get(id)?.holdForRestore();

                if (release !== undefined) {
                    releases.push(release);
                }
            }
        }

        return () => {
            for (const release of releases) {
                release();
            }
        };
    }

    /**
     * Says one of the app's own lines about a thread ({@link AgentSession.tell}). It is owed until the chat shows it and, with `isForAgent`,
     * an agent has read it: by the session there is now, else the next (after a start that opened no agent, or between the two of a switch or
     * a `/clear`). Owed while the app runs: nothing is written down.
     */
    public tellThread(threadId: string, note: string, { isForAgent }: { isForAgent: boolean }): void {
        const owed: OwedNote = { note, waiting: new Set(isForAgent ? ["agent", "chat"] : ["chat"]) };
        const notes = [...(this.owedNotes.get(threadId) ?? []), owed].slice(-MAX_OWED_NOTES);

        this.owedNotes.delete(threadId);
        this.owedNotes.set(threadId, notes);

        if (this.owedNotes.size > MAX_OWED_THREADS) {
            this.owedNotes.delete(this.owedNotes.keys().next().value as string);
        }

        for (const session of this.sessions.values()) {
            if (session.threadId === threadId && session.summary().status !== "ended") {
                this.sayOwed(session, threadId, owed);
            }
        }
    }

    /** Stops the turn the backend named, if that session still runs it. A turn that already ended is not an error. */
    public cancelTurn(sessionId: string, turnId: string, options: { keepQueue?: boolean } = {}): boolean {
        return this.sessions.get(sessionId)?.cancelTurn(turnId, options) ?? false;
    }

    /**
     * Words the person sent from the web or the phone into the turn `turnId` (`AgentSession.steer`). The agent applies them, or hands them back, and words it
     * cannot take (the turn is over, the agent has no steering, too many wait) are sent as a prompt typed on this computer: the same path, and the same hold
     * against a fork of the chat, as any prompt that did not come from the backend. With `report` (the signed call asked for it, protocol 16) what became of the
     * words is told to the backend by the call's id: applied (an event of the turn), will start as the next message, or dropped; never when it cannot be told
     * (the agent was lost with them: they may have been applied).
     */
    public async steerRemote(sessionId: string, words: string, turnId: string, report?: { callId: string }): Promise<void> {
        const tell = (outcome: "dropped" | "handed_back"): void => {
            if (report !== undefined) {
                this.options.observer?.steerOutcome?.(sessionId, report.callId, outcome);
            }
        };

        try {
            const session = this.require(sessionId);
            // A Stop after this point drops the words, whether the agent hands them back or no turn is left to steer into.
            const epoch = session.submissionEpoch;
            const result = await session.steer(words, NO_ORIGIN, { expectTurnId: turnId, handBack: true, ...(report !== undefined && { report }) });

            if (result.status === "handed_back" && session.submissionEpoch === epoch) {
                // The turn's own Stop leaves the session's submission epoch alone, so `sendLocal` judges it too, as often as it asks the backend.
                await this.sendLocal(sessionId, words, { steer: { onDropped: () => tell("dropped"), turnId } });
                tell("handed_back");
            } else if (result.status === "lost" || (result.status === "dropped" && !session.wasStopped(turnId))) {
                // The agent ended before it answered, or a failed turn dropped the queue: no Stop of the person's meant these words to go, so they are given back.
                this.keepRefused(sessionId, words);
                session.showUnsent(words);

                if (result.status === "dropped") {
                    tell("dropped");
                }
            } else if (result.status === "dropped" || result.status === "handed_back") {
                // A Stop named the turn, or came after the answer: the words do not go.
                tell("dropped");
            }
        } catch (error) {
            // Not sent, and nothing else will send it: the words are put back where the person can find them, in this window's own box and in the turn the
            // thread shows, and the failure is told to the caller to log. A Stop that named the turn meant them not to go: nothing is kept.
            tell("dropped");

            if (this.sessions.get(sessionId)?.wasStopped(turnId) === true) {
                return;
            }

            this.keepRefused(sessionId, words);
            this.sessions.get(sessionId)?.showUnsent(words);

            throw error;
        }
    }

    /** A change asked for from the web or the phone (`AgentSession.setRemoteOption`). */
    public async setRemoteOption(sessionId: string, optionId: string | undefined, valueId: string): Promise<void> {
        await this.require(sessionId).setRemoteOption(optionId, valueId);
    }

    /** The person chooses the mode of a session's agent in the device window (`AgentSession.pickMode`). Throws the reason it was not changed. */
    public async pickMode(sessionId: string, valueId: string): Promise<void> {
        await this.require(sessionId).pickMode(valueId);
    }

    public async close(sessionId: string): Promise<void> {
        const session = this.require(sessionId);

        this.forgetOwedNotes(session);
        await session.close();
    }

    /** Ends the agent of a live session and keeps its chat (`AgentSession.rest`). False when there is none to end. */
    public async rest(sessionId: string): Promise<boolean> {
        const session = this.sessions.get(sessionId);

        if (session === undefined || session.summary().status === "ended") {
            return false;
        }

        await session.rest();

        return true;
    }

    /** The agents of runs nobody was there for that have nothing to do (`AgentSession.quietRunSince`), and are given nothing. */
    public quietRuns(): QuietRun[] {
        return Array.from(this.sessions.values(), (session) => session).flatMap((session) => {
            const since = this.sendReservations.has(session.id) ? undefined : session.quietRunSince();

            return since === undefined ? [] : [{ pids: session.processTrees().pids, sessionId: session.id, since }];
        });
    }

    /** Ends one of them and keeps its chat, unless it was heard of since. Whether it did. */
    public async restQuiet({ sessionId, since }: QuietRun): Promise<boolean> {
        const isStillQuiet = this.quietRuns().some((run) => run.sessionId === sessionId && run.since === since);

        return isStillQuiet && (await this.rest(sessionId));
    }

    /** Where the processes of a live session start; none for one that is over. */
    public pidsOf(sessionId: string): number[] {
        return this.sessions.get(sessionId)?.processTrees().pids ?? [];
    }

    /** Closes a session whose chat is gone, unless a prompt typed here is running or on its way: it is asked about again. */
    public async closeIdle(sessionId: string): Promise<void> {
        const session = this.sessions.get(sessionId);

        if (session !== undefined && session.summary().status !== "ended" && !session.takingTurn() && !this.sendReservations.has(sessionId)) {
            this.options.log?.("[acp-host] a session's chat was deleted or taken over, so its agent is ended");
            // What the thread is owed stays: taken over, it goes on in another session, which may be one of this computer's.
            await session.close();
        }
    }

    /**
     * Runs `use` while no session of `agentKey` may start, for a change to the agent's account (a sign-out): a session
     * started meanwhile would run on an account that is going away. A second hold of the same agent is refused.
     */
    public async holdingAgent<Result>(agentKey: string, use: () => Promise<Result>): Promise<Result> {
        if (this.held.has(agentKey)) {
            throw new Error("that agent is already being signed out");
        }

        this.held.add(agentKey);

        try {
            await Promise.allSettled(this.inUse.get(agentKey) ?? []);

            return await use();
        } finally {
            this.held.delete(agentKey);
        }
    }

    /**
     * Runs an import of the agent's saved sessions or an install of its program. Refused while the agent's account is
     * being signed out, and a sign-out that begins meanwhile waits for it.
     */
    public async usingAgent<Result>(agentKey: string, use: () => Promise<Result>): Promise<Result> {
        this.refuseHeld(agentKey);

        const run = use();
        const running = this.inUse.get(agentKey) ?? new Set<Promise<unknown>>();

        running.add(run);
        this.inUse.set(agentKey, running);

        try {
            return await run;
        } finally {
            running.delete(run);

            if (running.size === 0) {
                this.inUse.delete(agentKey);
            }
        }
    }

    /**
     * Throws when `update` would change which account an agent being signed out reaches: its command, or a variable it
     * gets (one for all agents, while any is signed out). A folder approval changes no account and is never refused.
     */
    public refuseUpdateWhileSigningOut(update: AcpUpdate): void {
        if (update.op === "grant" || update.op === "revoke") {
            return;
        }

        if (update.op === "saveAgent" || update.op === "removeAgent") {
            this.refuseHeld(update.key);

            return;
        }

        // The window's update is checked only for shape: a `null` key is "all agents" to the core, so anything not a key is too.
        if (typeof update.agentKey === "string") {
            this.refuseHeld(update.agentKey);
        } else if (this.held.size > 0) {
            throw new Error("an agent is being signed out; change the variables for all agents once that ends");
        }
    }

    /**
     * Ends the open sessions of Neore's own agent, whose launch policy (shell settings, folder) is fixed when it starts. Each goes through its own `close`, so the
     * stop is the platform's usual one. A start being planned meanwhile is planned again, so it never spawns with the old policy.
     */
    public async closeFirstParty(view: Pick<AcpApprovals, "agents">): Promise<void> {
        const keys = view.agents.filter((agent) => isFirstPartyAgent(agent)).map((agent) => agent.key);

        for (const key of keys) {
            this.environmentChanged(key);
        }

        await Promise.all(keys.map(async (key) => await this.closeAgent(key)));
    }

    /**
     * Ends the sessions a gateway token was asked for, and gives every token back, while the core can still sign the revoke: the pairing is going (an unpair, or a
     * pairing to another account), and a token cannot be revoked once the computer has no device to sign as. Sessions on the person's own keys, and other agents', keep running.
     */
    public async endGatewaySessions(): Promise<void> {
        const { gateway } = this.options;

        if (gateway === undefined) {
            return;
        }

        await Promise.all(gateway.live().map(async (sessionId) => await this.sessions.get(sessionId)?.close()));
        await gateway.settleAll();
    }

    /** Ends every open session of one agent: its account is about to change (a sign-out). */
    public async closeAgent(agentKey: string): Promise<void> {
        const closing: Promise<void>[] = [];

        for (const session of this.sessions.values()) {
            const summary = session.summary();

            if (summary.agentKey === agentKey && summary.status !== "ended") {
                closing.push(session.close());
            }
        }

        await Promise.all(closing);
    }

    /**
     * Ends the sessions the user's approvals no longer cover: an agent that was removed, or a folder whose
     * approval is gone (revoked, or dropped because the agent's command or `PATH` changed).
     */
    public async closeUnapproved(view: AcpApprovals): Promise<void> {
        this.noteApprovalChanges(view);

        const covered = (agentKey: string, folder: string): boolean => {
            const hasAgent = view.agents.some((agent) => agent.key === agentKey);

            return hasAgent && coveringFor(view, agentKey, folder) !== undefined;
        };

        const closing: Promise<void>[] = [];

        for (const session of this.sessions.values()) {
            const { agentKey, folder, status } = session.summary();

            if (status !== "ended" && !covered(agentKey, folder)) {
                closing.push(session.close());
            }
        }

        await Promise.all(closing);
    }

    /** Ends every session, whatever is approved: the server is being removed here, or the account removed this computer or server. */
    public async closeAll(): Promise<void> {
        this.owedNotes.clear();
        await this.closeUnapproved({ agents: [], consents: [] });
    }

    /** The ports the session's agent processes listen on (`ports/ports.ts`), each marked when a preview is open for it. Empty for a session with no local process. */
    public async ports(sessionId: string): Promise<PortRow[]> {
        const session = this.require(sessionId);
        const { agentPid } = session;
        const ports = await this.portsService.list(agentPid);

        // A pid is reused only after its process ended, which ends the session: an agent that ended while its ports were
        // read may have handed its pid to another process, so its answer is dropped.
        return session.agentPid === agentPid ? this.previews.mark(sessionId, ports, this.shares?.mark(sessionId)) : [];
    }

    /**
     * Opens the listed server `request` names in an isolated window, after fresh checks (`preview/controller.ts`). The
     * request carries a process and a port, never an address: the window's URL is built from the live row.
     */
    public async openPreview(sessionId: string, request: PreviewRequest): Promise<PreviewOutcome> {
        const session = this.require(sessionId);

        return await this.previews.open(sessionId, request, () => session.agentPid);
    }

    /** Whether this build can share a preview with the person's other devices at all. */
    public get canSharePreviews(): boolean {
        return this.shares !== undefined;
    }

    /** Shares the session's open preview with the person's own other devices, once they have said yes here. The request names a session and nothing else. */
    public async sharePreview(sessionId: string): Promise<ShareOutcome> {
        this.require(sessionId);

        const open = this.previews.current(sessionId);

        if (open === undefined || this.shares === undefined) {
            return { reason: open === undefined ? SHARE_REASON.previewEnded : SHARE_REASON.off, shared: false };
        }

        const { hostname, port } = new URL(open.url);

        return await this.shares.start(
            sessionId,
            {
                onShared: (isShared) => open.handle.setShared(isShared),
                stillServes: open.stillServes,
                target: { address: hostname.startsWith("[") ? hostname.slice(1, -1) : hostname, port: Number(port) },
            },
            () => this.previews.current(sessionId)?.handle === open.handle,
        );
    }

    /** The person switched direct connections between their computers on or off. */
    public directPreviewsChanged(): void {
        this.shares?.directChanged();
    }

    public unsharePreview(sessionId: string): void {
        this.shares?.stop(sessionId);
    }

    /** Ends every share: this computer is leaving the account whose devices see them. */
    public unshareAll(): void {
        this.shares?.stopAll(SHARE_REASON.unpaired);
    }

    /** Closes the session's preview window, if one is open. */
    public closePreview(sessionId: string): void {
        this.previews.close(sessionId);
    }

    /**
     * The background processes Neore's own agent keeps for the session, when its `s4b` arm is on; empty for any other session. Read from the
     * agent, never from the page: the page names the session and nothing more.
     */
    public async backgroundProcesses(sessionId: string): Promise<ProcessRow[]> {
        const session = this.require(sessionId);

        return session.processControl ? await session.backgroundProcesses() : [];
    }

    /** Ends one of them (the agent's own `neore/stopProcess`, not a prompt) and says where it stands. */
    public async stopBackgroundProcess(sessionId: string, id: string): Promise<ProcessRow> {
        return await this.require(sessionId).stopBackgroundProcess(id);
    }

    /** Ends one listening server of the session and its own descendants; never the agent (`ports/ports.ts`). */
    public async stopPort(sessionId: string, target: StopTarget): Promise<StopResult> {
        return await this.portsService.stop(this.require(sessionId).agentPid, target);
    }

    /**
     * A number that moves whenever the agent's approval, program or variables may have changed. A caller that made a plan or took a decision on an
     * agent reads it first and compares it again right before it acts, as `planUntilCurrent` does.
     */
    public approvalEpoch(agentKey: string): number {
        return this.revocations.get(agentKey) ?? 0;
    }

    /**
     * The variables of `agentKey` (or of every agent) changed. The view carries their names only, so a replaced
     * value cannot be seen in it: a plan made before the edit holds the old values (a removed credential among
     * them) and is made again.
     */
    public environmentChanged(agentKey?: string): void {
        const keys = agentKey === undefined ? new Set([...this.approvalState.keys(), ...this.planning.keys()]) : [agentKey];

        for (const key of keys) {
            this.revocations.set(key, (this.revocations.get(key) ?? 0) + 1);
        }
    }

    /**
     * The id of the record Neore's own agent saved of a session, for deleting it (`device/index.ts`): the window names the app's session and
     * never the record. A session of another agent has none, and the core judges the id again.
     */
    public savedRecordOf(sessionId: string): string {
        this.require(sessionId);

        const id = this.savedIds.get(sessionId);

        if (id === undefined) {
            throw new Error(NO_SAVED_RECORD);
        }

        return id;
    }

    /** Forgets an ended session. */
    public remove(sessionId: string): void {
        const session = this.sessions.get(sessionId);

        // A session whose agent is still stopping stays listed: a restore of its folder waits for the process (`rootBusy`), and forgetting it would let one run.
        if (session?.snapshot().status !== "ended" || session.isStopping()) {
            return;
        }

        this.previews.forget(sessionId);
        this.shares?.forget(sessionId);
        this.savedIds.delete(sessionId);
        this.sessions.delete(sessionId);
        this.runners.delete(sessionId);
        this.refusals.delete(sessionId);
        this.handoffsTaken.delete(sessionId);
        this.changed();
    }

    /** What the folder's hooks file says, every hook in full, and whether the person approved exactly this file. */
    public async hooks(sessionId: string): Promise<HooksView> {
        return await this.requireRunner(sessionId).view();
    }

    /** Approves the hooks file whose hash the person was shown. Refused if the file is no longer that one. */
    public async approveHooks(sessionId: string, hash: string): Promise<void> {
        await this.requireRunner(sessionId).approve(hash);
    }

    public async revokeHooks(sessionId: string): Promise<void> {
        await this.requireRunner(sessionId).revoke();
    }

    /** Sends a manual hook's prompt to the open session; never starts one. */
    public async runHook(sessionId: string, hookId: string, hash: string): Promise<void> {
        await this.requireRunner(sessionId).runManual(hookId, hash);
    }

    /** The session's transcript, with the typed prompts that were refused after they were queued (`refused`, omitted when there are none). */
    public snapshot(sessionId: string): SessionSnapshot {
        const snapshot = this.require(sessionId).snapshot();
        const refused = this.refusals.get(sessionId);
        const saved = this.savedIds.has(sessionId);

        return { ...snapshot, ...refused !== undefined && { refused }, ...saved && { saved } };
    }

    /**
     * Whether a session that has not ended works in this folder or belongs to this thread. A thread's session in another folder is still the
     * thread's: the removal of its worktree waits for it as well. An ended session counts until its process has exited: its status flips first,
     * and the agent may still run in the folder during the stop's grace period.
     */
    public hasLiveSession(folder: string, threadId: string): boolean {
        return this.sessionsIn(folder, threadId).length > 0;
    }

    /**
     * Ends every session of this thread, or that works in this folder, and waits until their processes are gone: what may still write there is then none of this
     * app's agents. Whether that is so. What is typed or queued in them is not sent.
     */
    public async closeSessionsIn(folder: string, threadId: string): Promise<boolean> {
        await Promise.all(this.sessionsIn(folder, threadId).map(async (session) => await session.close()));

        return !this.hasLiveSession(folder, threadId);
    }

    /** How many sessions still hold their folder: not ended, or ended with the process not yet gone. The cleanup asks again when it drops. */
    public holdingCount(): number {
        let count = 0;

        for (const session of this.sessions.values()) {
            if (holdsFolder(session)) {
                count += 1;
            }
        }

        return count;
    }

    /**
     * Whether quitting now would stop work of these sessions (see `AgentSession.working`), or lose a typed prompt not yet handed over.
     * Not `sendReservations`: those outlast a finished turn until the backend records its start.
     */
    public isWorking(): boolean {
        for (const session of this.sessions.values()) {
            if (session.working()) {
                return true;
            }
        }

        return this.sendChains.size > 0;
    }

    /** The live sessions on this computer with the roots of their processes: what a load warning may name. */
    public agentProcesses(): AgentSessionProcess[] {
        const live: AgentSessionProcess[] = [];

        for (const session of this.sessions.values()) {
            const { agentLabel, id, status } = session.summary();
            const { commandsEnded, pids } = session.processTrees();
            const turnId = session.runningTurnId;

            if (pids.length > 0) {
                live.push({ agentName: agentLabel, busy: status === "busy", commandsEnded, pids, sessionId: id, ...(turnId !== undefined && { turnId }) });
            }
        }

        return live;
    }

    public summaries(): SessionSummary[] {
        return Array.from(this.sessions.values(), (session) => session.summary());
    }

    public list(): SessionSnapshot[] {
        return Array.from(this.sessions.values(), (session) => session.snapshot());
    }

    /**
     * Kills every agent's process group at once and does not wait: the app is quitting. Synchronous on purpose,
     * `will-quit` cannot await.
     */
    public killAll(): void {
        this.previews.closeAll();

        for (const child of this.processes) {
            try {
                child.killNow();
            } catch {
                // One group that cannot be signalled must not spare the others.
            }
        }

        // The tokens go back too, sent and not waited for (`will-quit` cannot await): what is not answered stays in the file of owed revokes for the next launch.
        this.options.gateway?.releaseAll();

        // The turns die with their agents, so this manager no longer keeps the computer awake.
        this.options.sleepLock?.report(this, false);
    }

    /** Refuses every new start from now on: a start still waiting on a closing session must not spawn once the runtime is dropped. */
    public refuse(): void {
        this.retired = true;
    }

    /** Lets starts through again, for a removal that failed and kept the runtime. */
    public reopen(): void {
        this.retired = false;
    }

    /** Refuses new starts and ends everything still running: the runtime is being dropped. */
    public retire(): void {
        this.refuse();
        this.killAll();
    }

    /** What the thread of a session just registered is still owed. */
    private sayOwedTo(session: AgentSession): void {
        const { threadId } = session;

        if (threadId === undefined) {
            return;
        }

        const owedNotes = this.owedNotes.get(threadId) ?? [];

        for (const owed of owedNotes) {
            this.sayOwed(session, threadId, owed);
        }
    }

    private sayOwed(session: AgentSession, threadId: string, owed: OwedNote): void {
        const settle = (half: "agent" | "chat"): void => {
            owed.waiting.delete(half);

            if (owed.waiting.size > 0) {
                return;
            }

            const left = (this.owedNotes.get(threadId) ?? []).filter((other) => other !== owed);

            if (left.length === 0) {
                this.owedNotes.delete(threadId);
            } else {
                this.owedNotes.set(threadId, left);
            }
        };

        session.tell(owed.note, {
            ...(owed.waiting.has("chat") && { onSaid: () => settle("chat") }),
            ...(owed.waiting.has("agent") && { onTold: () => settle("agent") }),
        });
    }

    /** The thread's sessions are closed for good: what it was still to hear goes with them. */
    private forgetOwedNotes(session: AgentSession): void {
        if (session.threadId !== undefined) {
            this.owedNotes.delete(session.threadId);
        }
    }

    /** Closes every session this computer still runs for the thread. */
    private async closeSuperseded(threadId: string): Promise<void> {
        const closing: Promise<void>[] = [];

        for (const session of this.sessions.values()) {
            if (session.threadId === threadId && session.summary().status !== "ended") {
                closing.push(session.close());
            }
        }

        await Promise.all(closing);
    }

    /**
     * Whether a live session of this agent holds the agent's own session `source` and is taking a turn (or has one queued, or a prompt typed on
     * this computer has not been recorded as a turn by the backend yet, from the fork-hold question until the turn's start is posted:
     * {@link sendLocal}). A session still opening has no agent session id yet (empty),
     * which matches nothing.
     */
    private sourceTakingTurn(agentKey: string, source: string): boolean {
        if (source === "") {
            return false;
        }

        for (const session of this.sessions.values()) {
            if (
                session.agentKey === agentKey
                && session.nativeSessionId === source
                && (session.summary().status === "busy" || this.sendReservations.has(session.id))
            ) {
                return true;
            }
        }

        return false;
    }

    /**
     * Throws when the platform cannot run the agent as registered. The plan is judged again once it is made (it carries the
     * same flag), but by then a superseded session may be closed: this first look comes before any of that.
     */
    private refuseUnsupported(agentKey: string): void {
        const registered = this.options.registered?.(agentKey);

        if (registered !== undefined) {
            requireSupported(registered, this.options.platform);
        }
    }

    private refuseHeld(agentKey: string): void {
        if (this.held.has(agentKey)) {
            throw new Error("that agent is being signed out; start it again once that ends");
        }
    }

    /** Throws when no process of `agentKey` may start now: its account is changing, or the server is being removed. */
    private refuseSpawn(agentKey: string): void {
        this.refuseHeld(agentKey);
        this.refuseRetired();
    }

    private refuseWhileMoving(sessionId: string): void {
        if (this.moving.has(sessionId)) {
            throw new Error("this chat is being moved to a worktree");
        }
    }

    private isFull(): boolean {
        return this.summaries().filter((session) => session.status !== "ended").length + this.starting >= MAX_SESSIONS;
    }

    private refuseRetired(): void {
        if (this.retired) {
            throw new Error("that server is being removed");
        }

        const isRemoved = this.options.isRemoved?.();

        if (isRemoved === "unknown") {
            throw new Error("Neore could not read which computers were removed from your account, so no agent starts: this computer's window in Neore says what to do");
        }

        if (isRemoved === true) {
            throw new Error("it was removed from your account, so no agent starts there: unpair it in this window, or pair it again");
        }
    }

    /** Throws when no session of `agentKey` may start now: its account is changing, or too many agents run. */
    private turnsOf(read: (session: AgentSession) => string[]): { sessionId: string; turnId: string }[] {
        return [...this.sessions].flatMap(([sessionId, session]) =>
            read(session).map((turnId) => {
                return { sessionId, turnId };
            }),
        );
    }

    private refuseStart(agentKey: string): void {
        // Again: a sign-out can have begun while the superseded sessions were closing.
        this.refuseSpawn(agentKey);

        if (this.isFull()) {
            throw new Error(`at most ${String(MAX_SESSIONS)} agents at once; close one first`);
        }
    }

    /**
     * The core's plan, made again when approvals were revoked while it was being made (an install replaced the
     * agent): the plan that was in flight may belong to files or a folder consent that no longer exist, and the
     * session it would become is not yet there for `closeUnapproved` to close. `start` runs in the same continuation as the
     * last check, so nothing can revoke the plan between that check and what `start` does with it.
     */
    private async planCurrent<Started>(
        agentKey: string,
        folder: string | null,
        start: (plan: SpawnPlan, link?: SessionLink, projectFields?: ProjectFields) => Started,
        ask?: GatewayStart,
        options: PlanOptions = {},
    ): Promise<Started> {
        this.planning.set(agentKey, (this.planning.get(agentKey) ?? 0) + 1);

        try {
            return await this.planUntilCurrent(agentKey, folder, start, ask, options);
        } finally {
            const left = (this.planning.get(agentKey) ?? 1) - 1;

            if (left > 0) {
                this.planning.set(agentKey, left);
            } else {
                this.planning.delete(agentKey);
            }
        }
    }

    /**
     * The core's plan; for a start that may ask for a gateway token, the plan that carries it. A start that cannot ask is handed the core's own promise, so the
     * check that the approvals did not change runs in the continuation right after the plan, with nothing awaited between.
     */
    private planFor(agentKey: string, folder: string | null, ask: GatewayStart | undefined): Promise<SpawnPlan> | SpawnPlan {
        return ask === undefined ? this.options.plan(agentKey, folder) : ask.plan(this.options.plan, agentKey, folder);
    }

    /** What is given back once a session the backend started is over, whatever ended it. */
    private sessionOver(sessionId: string, isKeptOut: boolean): void {
        // The core keeps expecting one that the project kept out: it is started once more when a message the person typed waits for it (`requested-start.ts`).
        if (!isKeptOut) {
            this.options.openSessions?.closed(sessionId);
        }

        // A normal end, a stop, a crash, a settings change and a sign-out all end here: the token is given back.
        this.options.gateway?.release(sessionId);
    }

    /** Whether the session goes without the project's own settings: one of a chat that nobody typed the start of, each time. A fork of one is the person's own chat. */
    private isAlone(remote: { forkSessionId?: string; nativeSessionId?: string; startedByOrigin?: boolean } | undefined): boolean {
        if (remote?.nativeSessionId !== undefined) {
            return this.options.originSessionStarted?.(remote.nativeSessionId) === true;
        }

        return remote?.startedByOrigin === true && remote.forkSessionId === undefined;
    }

    /**
     * What a start is to do about the project it runs in: go without its settings, or, when nobody typed what it is for, be held to what the person accepted. Either way it
     * starts with web search off (`web-search-off.ts`). The last wait before the process: a project's hooks and servers run as it starts, before any prompt is judged.
     */
    private async planInProject(
        agentKey: string,
        plan: SpawnPlan,
        { isAlone, isUnwatched, link, sessionId }: { isAlone: boolean; isUnwatched: boolean; link: SessionLink | undefined; sessionId: string | undefined },
    ): Promise<{ fields?: ProjectFields; plan: SpawnPlan }> {
        try {
            if (isUnwatched && sessionId !== undefined) {
                await this.options.beforeUnwatched?.(sessionId, plan.cwd);
            }

            const without = isAlone ? await this.withoutProject(agentKey, plan) : undefined;

            if (isUnwatched && without === undefined) {
                await this.requireAccepted(agentKey, plan.cwd);
            }

            const env = { ...plan.env, ...without?.env };
            const searchOff = webSearchOff(env);

            return {
                fields: {
                    ...(searchOff !== undefined && { webSearchOff: { isTakenBy: searchOff.isTakenBy } }),
                    ...(without !== undefined && {
                        withoutProject: {
                            isTakenBy: without.isTakenBy,
                            otherwise: async () => {
                                if (isUnwatched) {
                                    await this.requireAccepted(agentKey, plan.cwd);
                                }
                            },
                            sessionMeta: without.sessionMeta,
                        },
                    }),
                },
                plan: { ...plan, env: { ...env, ...searchOff?.env } },
            };
        } catch (error) {
            await dropPlan(plan, link);

            throw error;
        }
    }

    /** How to start the agent without the project's own settings, where that is known of it. Asked last: a linked server is told in the same variables. */
    private async withoutProject(agentKey: string, plan: SpawnPlan): Promise<WithoutProject | undefined> {
        const alone = await this.options.projectAlone?.(agentKey, plan.cwd);

        return alone === undefined ? undefined : withoutProject(plan, alone);
    }

    /** Throws unless the project is what the person accepted of it. */
    private async requireAccepted(agentKey: string, folder: string): Promise<void> {
        const standing = unaccepted((await this.options.projectStanding?.(agentKey, folder)) ?? "unknown");

        if (standing !== undefined) {
            throw new ProjectNotAcceptedError(standing);
        }
    }

    /** The plan of an agent linked to a model server, with what sends its requests there. */
    private async withServer(plan: SpawnPlan, agentKey: string): Promise<{ link?: SessionLink; plan: SpawnPlan }> {
        const linked = await this.options.links?.start(agentKey);

        return linked === undefined ? { plan } : { link: linked.link, plan: { ...plan, env: { ...plan.env, ...linked.env } } };
    }

    private async planUntilCurrent<Started>(
        agentKey: string,
        folder: string | null,
        start: (plan: SpawnPlan, link?: SessionLink, projectFields?: ProjectFields) => Started,
        ask: GatewayStart | undefined,
        { isAlone = false, isUnwatched = false, sessionId, takesPrompts = false }: PlanOptions,
    ): Promise<Started> {
        for (let attempt = 0; ; attempt += 1) {
            const before = this.revocations.get(agentKey) ?? 0;
            // eslint-disable-next-line no-await-in-loop -- each plan depends on the approvals as they are now
            const planned = await this.planFor(agentKey, folder, ask);
            // Only a session that takes prompts is given its server: a sign-in and an import ask no model. Nothing is awaited for an agent that is not
            // linked, as for one with no gateway to ask (`planFor`).
            const isLinked = takesPrompts && this.options.links?.isLinked(agentKey) === true;
            // eslint-disable-next-line no-await-in-loop -- as above
            const { link, plan: linked } = isLinked ? await this.withServer(planned, agentKey) : { plan: planned };
            const isHeld = isAlone || isUnwatched;
            // eslint-disable-next-line no-await-in-loop -- as above, and nothing is awaited for a start that is held to nothing
            const { fields, plan }: { fields?: ProjectFields; plan: SpawnPlan } = isHeld ? await this.planInProject(agentKey, linked, { isAlone, isUnwatched, link, sessionId }) : { plan: linked };

            if (before === (this.revocations.get(agentKey) ?? 0)) {
                try {
                    return start(plan, link, fields);
                } catch (error) {
                    // The folder exists before anything starts; a start that fails must not leave it behind.
                    // eslint-disable-next-line no-await-in-loop -- the loop ends here either way
                    await dropPlan(plan, link);

                    throw error;
                }
            }

            // eslint-disable-next-line no-await-in-loop -- the folder goes before the next plan makes another
            await dropPlan(plan, link);

            if (attempt >= 3) {
                throw new Error("The agent's approvals changed while it started. Try again.");
            }
        }
    }

    /**
     * Bumps the counter of every agent whose approval, program or install differs from the last view (or that
     * was not seen before, or is gone). Edits of other agents, and of this one's name or variables, bump nothing.
     */
    private noteApprovalChanges(view: AcpApprovals): void {
        const next = new Map<string, string>();

        for (const agent of view.agents) {
            const folders = coveredFolders(view, agent.key);

            folders.sort((left, right) => left.localeCompare(right));

            next.set(
                agent.key,
                JSON.stringify([
                    agent.command,
                    agent.args,
                    agent.install?.version ?? null,
                    agent.install?.sha256 ?? null,
                    agent.install?.treeSha256 ?? null,
                    folders,
                ]),
            );
        }

        const keys = new Set([...this.approvalState.keys(), ...this.planning.keys(), ...next.keys()]);

        for (const key of keys) {
            const prior = this.approvalState.get(key);

            if (prior !== next.get(key) || (prior === undefined && (this.planning.get(key) ?? 0) > 0)) {
                this.revocations.set(key, (this.revocations.get(key) ?? 0) + 1);
            }
        }

        this.approvalState.clear();

        for (const [key, state] of next) {
            this.approvalState.set(key, state);
        }
    }

    /**
     * One prompt of {@link sendLocal}, once the ones before it for the session have been handed over or refused. `submittedAt` is the session's
     * submission epoch when the prompt was submitted: a Stop advances it, and a prompt that was waiting for its answer then is refused instead of sent.
     */
    private async handOver(
        sessionId: string,
        prompt: string | (() => Promise<string>),
        options: LocalPromptOptions,
        submittedAt: number,
    ): Promise<HandedOver> {
        const now = this.options.now ?? (() => performance.now());
        const session = this.require(sessionId);
        // Words added to a turn that a Stop named are not that prompt's to send, wherever they wait: a Stop for their turn leaves the submission epoch alone.
        const stoppedSteer = (): boolean => options.steer !== undefined && session.wasStopped(options.steer.turnId);
        const stopped = (): boolean => session.submissionEpoch !== submittedAt || stoppedSteer();

        // Set when the backend's clear answer also reserved the chat against a fork: given back once the backend has recorded the prompt's turn
        // (the prompt is in the agent, but the fork would still copy the chat without it), or at once when the prompt is refused. A queued prompt
        // that is asked about again swaps in the newer reservation.
        const reservation: Reservation = {};
        let sent: HandedOver | undefined;
        // What the clear answer says the chat's agent is still owed (`ForkHoldReserved.pendingHandoff`), and what this prompt took of it.
        let offered: ForkHoldReserved["pendingHandoff"];
        let handoff: string | undefined;

        try {
            if (stopped()) {
                throw new PromptNotSentError(STOPPED_MESSAGE);
            }

            const answer = (await this.options.observer?.forkHold?.(sessionId)) ?? "clear";
            const answeredAt = now();

            if (typeof answer !== "string") {
                reservation.release = answer.release;
                reservation.renew = answer.renew;
                reservation.takenAt = answeredAt;
                offered = answer.pendingHandoff;
            } else if (answer !== "clear") {
                throw new ForkHeldError();
            }

            // A hook's prompt is judged again now that the question is answered (it reads its file here), and still before anything is sent.
            // The reservation lapses on the backend, so a build that stalls (a hooks file that does not read) is cut off before it can: the
            // prompt is refused as held, and the finally gives the reservation back. The runner keeps its trigger and builds it again.
            let text: string;

            if (typeof prompt === "string") {
                text = prompt;
            } else {
                const deadline = this.options.forkPrepareMs ?? FORK_PREPARE_DEADLINE_MS;

                text = await preparedWithin(prompt, deadline);

                // The timer above is only the early bound: a build that finished after the deadline can win the race against an overdue timer callback.
                if (now() - answeredAt > deadline) {
                    throw new ForkHeldError();
                }
            }

            // A hook fires only on an idle session, and the question took a moment: a turn that started meanwhile must not have the hook's prompt queued behind it.
            if (options.onlyIfIdle === true && this.statusOf(sessionId) !== "idle") {
                throw new PromptNotSentError("the agent became busy while the hook's prompt waited; it was not sent");
            }

            // A Stop that came while the answer (or a hook's build) was in the air has dropped the session's queue, but not this prompt: it is not current any more.
            if (stopped()) {
                throw new PromptNotSentError(STOPPED_MESSAGE);
            }

            // `AgentSession.send` does not wait for the turn start to reach the backend: that post goes out a moment later, and a fork queued before
            // it would copy the chat without this prompt, or find the session idle again if the turn ends first. So the reservation, here and on the
            // backend, outlasts the hand-over until that post is acknowledged.
            const recording = this.turnRecording(reservation);

            // Taken here, with nothing awaited before the send, so two prompts cannot both take it. A prompt that does not run gives it back (`onTurn(undefined)`
            // from the queue, or the `finally` when `send` throws); the second answer of a queued prompt (`judge`) does not change what this prompt carries.
            if (offered !== undefined && this.handoffsTaken.get(sessionId) !== offered.text) {
                handoff = offered.text;
                this.handoffsTaken.set(sessionId, handoff);
            }

            const taken = handoff;
            const onTurn = (turnId: string | undefined): void => {
                if (turnId === undefined && taken !== undefined) {
                    this.giveBackHandoff(sessionId, taken);
                }

                recording.onTurn(turnId);
            };

            // A prompt that has to wait behind a running turn is asked about again when its turn comes: the answer above may have lapsed by then
            // (its reservation lasts 30 s on the backend), and a fork could have been queued since.
            const judge = async (): Promise<void> => {
                if (stopped()) {
                    throw new PromptNotSentError(STOPPED_MESSAGE);
                }

                const again = (await this.options.observer?.forkHold?.(sessionId)) ?? "clear";

                if (typeof again !== "string") {
                    // The lapsed one is given back and the new one is what `recorded` gives back.
                    giveBack(reservation.release);
                    reservation.release = again.release;
                    reservation.renew = again.renew;
                    reservation.takenAt = now();
                } else if (again !== "clear") {
                    throw new ForkHeldError();
                }

                if (stopped()) {
                    throw new PromptNotSentError(STOPPED_MESSAGE);
                }
            };

            // The window cleared the typed text when the prompt was queued, so a refusal here is also kept for the window to show and to give the text
            // back (`SessionSnapshot.refused`). A hook's prompt is not typed text: the runner keeps its own trigger. The error goes on unchanged, so
            // the session drops the prompt, logs it and frees the reservation as before.
            // Words added to a turn (the person's, from the web) are kept the same way and also shown in the turn that runs, as "Not sent": the web's box has
            // let them go. A Stop meant them not to go, so one that names their turn, or drops the queue, keeps nothing.
            const keepUnsent = (): void => {
                // Words that will not run are told dropped, once, however they are kept.
                options.steer?.onDropped?.();

                if (typeof prompt !== "string") {
                    return;
                }

                if (options.steer === undefined) {
                    this.keepRefused(sessionId, prompt, options.typed);

                    return;
                }

                if (!stoppedSteer()) {
                    this.keepRefused(sessionId, prompt);
                    session.showUnsent(prompt);
                }
            };
            const recheck = async (): Promise<void> => {
                try {
                    await judge();
                } catch (error) {
                    keepUnsent();

                    throw error;
                }
            };

            // A Stop drops a prompt that still waits in the queue without judging it: its text goes back to the window the same way. A failed turn or a usage limit
            // drops it too, for words added to a turn they are kept; a Stop's drop is not.
            const dropped = (reason: string): void => {
                if (reason !== "cancelled" || options.steer === undefined) {
                    keepUnsent();
                } else {
                    options.steer.onDropped?.();
                }
            };

            sent = {
                recorded: recording.recorded,
                result: this.require(sessionId).send(text, { asWritten: options.typed !== true, beforeRun: recheck, handoff, keepStanding: isContinuePrompt(text), keyWords: takesKeyWords(offered, handoff), onDropped: dropped, onTurn, origin: undefined, typed: options.typed }),
            };

            return sent;
        } finally {
            // A prompt that did not go in gives the reservation back at once. One that did gives it back when `recorded` says so (above).
            if (sent === undefined) {
                giveBack(reservation.release);

                if (handoff !== undefined) {
                    this.giveBackHandoff(sessionId, handoff);
                }
            }
        }
    }

    /** The prompt that took `handoff` did not run: the next one may carry it. Nothing is given back that a later answer has since replaced. */
    private giveBackHandoff(sessionId: string, handoff: string): void {
        if (this.handoffsTaken.get(sessionId) === handoff) {
            this.handoffsTaken.delete(sessionId);
        }
    }

    /** Keeps a typed prompt that was refused after it was queued, so the window can show it and give its text back. Only the last few are kept. */
    private keepRefused(sessionId: string, text: string, typed = false): void {
        this.refusalCount += 1;
        this.refusals.set(sessionId, [...(this.refusals.get(sessionId) ?? []), { at: Date.now(), id: this.refusalCount, text, ...typed && { typed: true as const } }].slice(-MAX_KEPT_REFUSALS));
        this.changed();
    }

    /** Ends one of the session's reservations once `recorded` settles, or at once when there is none (a prompt that was refused). */
    private async unreserveWhen(sessionId: string, recorded: Promise<void> | undefined): Promise<void> {
        await recorded;

        const left = (this.sendReservations.get(sessionId) ?? 1) - 1;

        if (left > 0) {
            this.sendReservations.set(sessionId, left);
        } else {
            this.sendReservations.delete(sessionId);
        }
    }

    /**
     * Resolves when the backend has recorded the start of the turn the prompt becomes ({@link SessionObserver.turnStartPosted}), or once the
     * prompt never becomes one (the queue dropped it), or when `forkTurnPostMs` (2 minutes) has passed since its turn ran; the backend's reservation is
     * given back then, before it resolves. While the start post is still in the air the reservation is renewed on the backend every `forkRenewMs`,
     * so it outlives its 30 s lease: a refused renewal (the reservation is gone there) only ends the renewals, the local wait goes on. The session's
     * `send` reports the turn through `onTurn` (a prompt that waits in the queue has none yet). Never rejects.
     */
    private turnRecording(reservation: Reservation): { onTurn: (turnId: string | undefined) => void; recorded: Promise<void> } {
        let onTurn: (turnId: string | undefined) => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
        const ran = new Promise<string | undefined>((resolve) => {
            onTurn = resolve;
        });
        const now = this.options.now ?? (() => performance.now());

        const recorded = (async (): Promise<void> => {
            const turnId = await ran;
            const posted = turnId === undefined ? undefined : this.options.observer?.turnStartPosted?.(turnId);

            if (posted !== undefined) {
                const interval = this.options.forkRenewMs ?? FORK_RENEW_INTERVAL_MS;
                let timer: ReturnType<typeof setTimeout> | undefined;
                // The lease runs from the answer, which can be well before the turn did (a hook's prompt is built in between).
                const stopRenewing = renewWhile(reservation, interval, Math.max(0, interval - (now() - (reservation.takenAt ?? now()))));

                try {
                    await Promise.race([
                        (async (): Promise<void> => {
                            try {
                                await posted;
                            } catch {
                                // A failed record is not a reason to hold the chat: the wait ends as it does at the deadline.
                            }
                        })(),
                        new Promise<void>((resolve) => {
                            timer = setTimeout(resolve, this.options.forkTurnPostMs ?? FORK_TURN_POST_DEADLINE_MS);
                        }),
                    ]);
                } finally {
                    stopRenewing();
                    clearTimeout(timer);
                }
            }

            giveBack(reservation.release);
        })();

        return { onTurn, recorded };
    }

    /** The agent's own id of the record a session of Neore's own agent saves, listed for a later delete of exactly the sessions this app opened. */
    private listSavedSession(session: AgentSession): void {
        const native = session.nativeSessionId;

        if (native === "") {
            return;
        }

        this.savedIds.set(session.id, native);

        try {
            this.options.onSavedSession?.(native);
        } catch (error) {
            // The list only decides what a later unpair deletes: a write that failed costs that, never a session that is running.
            this.options.log?.(`the saved session ${session.id} could not be listed: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    /** The sessions of this thread, or that work in this folder, that still hold their folder. */
    private sessionsIn(folder: string, threadId: string): AgentSession[] {
        return Array.from(this.sessions.values(), (session) => session).filter(
            (session) => holdsFolder(session) && (session.summary().folder === folder || session.threadId === threadId),
        );
    }

    private noteRun(threadId: string | undefined, event: RunEvent): void {
        if (threadId !== undefined) {
            this.options.onRun?.(threadId, event);
        }
    }

    private require(sessionId: string): AgentSession {
        const session = this.sessions.get(sessionId);

        if (session === undefined) {
            throw new Error("that session no longer exists");
        }

        return session;
    }

    /** Starts the hooks watcher once the session is open. A folder that cannot be watched costs the hooks, not the session. */
    private async watchFolder(runner: HookRunner | undefined): Promise<void> {
        try {
            await runner?.start();
        } catch (error) {
            this.options.log?.(`[acp-hooks] could not watch the folder: ${(error as Error).message}`);
        }
    }

    private requireRunner(sessionId: string): HookRunner {
        this.require(sessionId);

        const runner = this.runners.get(sessionId);

        if (runner === undefined) {
            throw new Error("hooks are not available for this session");
        }

        return runner;
    }

    private changed(): void {
        if (this.changeTimer !== undefined) {
            return;
        }

        this.changeTimer = setTimeout(() => {
            this.changeTimer = undefined;
            this.options.onChange();
        }, CHANGE_INTERVAL_MS);
    }

    /**
     * A session's status changed. The sleep lock is set now, not on the coalesced timer: a turn that starts must hold the
     * computer awake before it can be put to sleep, and the release must not wait either.
     */
    private sessionChanged(): void {
        this.changed();

        const summaries = this.summaries();

        // A preview ends with its session, not at its next check.
        for (const summary of summaries) {
            if (summary.status === "ended") {
                this.previews.close(summary.id, PREVIEW_REASON.sessionEnded);
            }
        }

        this.options.sleepLock?.report(
            this,
            summaries.some((summary) => summary.status === "busy"),
        );
    }

    /**
     * Starts the agent's program from its plan, so an installed one's files are checked first, hands `use` a connection to it, and stops it
     * however that ends. Its output in an error is masked with the values the user set.
     */
    private async withProcess<Result>(
        agentKey: string,
        folder: string | null,
        { args = [], bare = false, handlers = {} }: {
            args?: string[];
            bare?: boolean;
            handlers?: { notification?: (method: string, params: unknown) => void; request?: (method: string, params: unknown) => Promise<unknown> };
        },
        use: (running: { child: AgentProcess; connection: JsonRpcConnection; plan: SpawnPlan }) => Promise<Result>,
    ): Promise<Result> {
        this.refuseUnsupported(agentKey);

        const { child, plan } = await this.planCurrent(agentKey, folder, (made) => {
            requireSupported(made, this.options.platform);
            // The plan is made off the main thread: the server's removal can have begun meanwhile. A sign-out holds the
            // agent and runs through here itself, so it is not refused.
            this.refuseRetired();

            return { child: this.spawn({ ...made, args: [...made.args, ...args] }, agentKey), plan: made };
        });

        const connection = new JsonRpcConnection(
            child.stdout,
            child.stdin,
            {
                notification: (method, params) => handlers.notification?.(method, params),
                request: async (method, params) => {
                    if (handlers.request === undefined) {
                        throw new Error("no requests while the agent is not in a session");
                    }

                    return await handlers.request(method, params);
                },
            },
            { bare },
        );

        try {
            return await use({ child, connection, plan });
        } catch (error) {
            const masked = child.scrub((error as Error).message);

            // The type stays: callers tell "not signed in" from other failures by it. The message is masked like the rest.
            if (error instanceof AgentSignedOutError) {
                throw new AgentSignedOutError(masked);
            }

            // eslint-disable-next-line preserve-caught-error -- the cause is the agent's own error, which can quote its environment
            throw new Error(masked);
        } finally {
            connection.close(new Error("finished"));

            try {
                await child.stop();
            } finally {
                if (plan.scratch) {
                    await removeQuietly(plan.cwd);
                }
            }
        }
    }

    private spawn(plan: SpawnPlan, agentKey: string, gateway?: GatewayGrant): AgentProcess {
        const child = this.options.spawn(plan, agentKey, ...gateway === undefined ? [] : [gateway]);

        this.processes.add(child);
        void this.forgetWhenExited(child);

        return child;
    }

    private async forgetWhenExited(child: AgentProcess): Promise<void> {
        await child.exited;
        this.processes.delete(child);
    }
}
