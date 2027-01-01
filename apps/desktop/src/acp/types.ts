/**
 * Shapes shared by the ACP process manager (main process) and the local device window.
 * Everything in a transcript came from an agent: the window renders it with `textContent` only.
 */

import type { ModeChoice } from "./asking-mode";
import type { AllowedChange, OriginSender } from "./origin-prompts";
import type { HostQuestionField } from "./question";

/** What the Rust core returns for `acpSpawnPlanAsync`; the environment holds secrets and stays in the main process. */
export interface SpawnPlan {
    args: string[];
    command: string;
    cwd: string;
    env: Record<string, string>;

    /** Neore's own agent, as the core judged it on the saved command and arguments (`first_party`). The one definition: nothing here compares a command. */
    firstParty: boolean;

    /**
     * Neore's own agent, and the person asked for the gateway as its model route (`NEORE_MODEL_ROUTE=gateway`). The only thing the desktop can learn of that
     * variable (the view holds names only): it asks the backend for a token only when this is set and the session was started from the web.
     */
    gatewayRoute: boolean;

    /** `cwd` is a folder the core made for a version probe: removed once the probe is over. */
    scratch: boolean;
    /** Names of the variables the user set; their values in `env` are scrubbed from what the window shows (as are the values of `secrets`). */
    secretNames: string[];

    /**
     * Neore's own agent's keys and tokens, taken out of `env` by the core: written as the first line of its standard input, one JSON object, before any other byte,
     * and never anywhere else (not a log, not a recorded frame). Present, even empty, only for that agent; masked like `env`'s values.
     */
    secrets?: Record<string, string>;
    /** The first line of the agent's standard input for `secrets`, finished by the core and written as it is. Present exactly when `secrets` is. */
    secretsLine?: string;
}

/** `acpView` from the core: names only, never a variable's value. */
/** An approval the user gave in this window: one agent in one folder. */
export interface AcpConsent {
    agentKey: string;
    folderId: string;
    folderLabel: string;
    folderPath: string;
    /** As `startsUnattended`, of "Also by webhooks, with text others wrote", which stands under it. */
    startsFromOthers?: string;
    /** The person's switch "May be started without me" for this pair: the id of its switch-on, unset while it is off. */
    startsUnattended?: string;
    /** What the person allowed the agent in advance while it runs so; unset while every rule is off. */
    unattendedRules?: UnattendedRules;
}

/** The three rules of one approved agent in one folder (`Rules` in `request_rules.rs`). */
export interface UnattendedRules {
    changeFiles: boolean;
    readPullRequest: boolean;
    runCommands: boolean;
}

/** A permission request waiting for the user: the core's `acpPermissions`, parsed. */
export interface PermissionView {
    agentLabel: string;
    /** Allow-once is offered and the details are complete: it may be approved together with others. */
    batchable: boolean;
    command: string | null;
    details: string;
    detailsComplete: boolean;
    folder: string;
    /** Something the agent wrote in it holds a hidden character that nothing explains, as the core judged it. */
    hidesText: boolean;
    id: number;
    /** The agent's own allow-once options; no "always" option is ever listed. */
    options: { kind: string; name: string; optionId: string }[];
    /** The plan the agent proposes when it asks to leave its plan mode. No allow-once option is listed for one that was cut. */
    plan: string | null;
    sessionId: string;
    target: string | null;
    tool: string;
    toolKind: string;
}

/** A form question waiting for the user: the core's `acpQuestions`, parsed. The fields are the host's own (`question.ts`); nothing here is the agent's key. */
export interface QuestionView {
    agentLabel: string;
    fields: HostQuestionField[];
    id: number;
    message: string;
    sessionId: string;
    /** How long the core still waits for an answer. */
    waitLeftMs: number;
}

/** What a registry install pinned; set only on an agent that came from one. */
export interface AcpInstall {
    /** The package index's hash an npm or Python install was verified against; absent on a binary install. */
    indexIntegrity?: string;
    publisher: string;
    /** The names of the variables the registry set at this install; a reinstall drops those it no longer sets. */
    registryEnv?: string[];
    sha256: string;
    source: string;
    /** Hash of the installed files, checked before every start; npm and Python installs only. */
    treeSha256?: string;
    version: string;
}

/** A git worktree the core registered for a thread. `path` is the core's own, made from the approved folder and the id. */
export interface AcpWorktree {
    branch: string;
    /** The device and inode of the container folder, as decimal text. */
    containerDev: string;
    containerIno: string;
    createdAt: number;
    folderId: string;
    /** Eight lower-case hex digits; also the folder's name. */
    id: string;
    path: string;
    /** Set while git deletes the folder, and after a removal that stopped halfway. */
    removing?: boolean;
    /** The run of the chat it was made for, when that is one of several one message was sent to (`acp_retire.rs`). */
    runId?: string;
    threadId: string;

    /**
     * Set while it is that of a run nobody was there for, and nobody wrote in its chat: `worktree-sweep.ts#clearRuns`. `aliveAt`: the run's last sign of life, or the
     * latest it can be while it is at work; `beganAt`: when its prompt left. Epoch ms, both.
     */
    unattended?: { aliveAt: number; beganAt?: number };
    /** The branch and the commit its work is on, kept with `removing`. */
    work?: { branch: string; commit: string };
}

/** What the person switched on for one approved folder. */
export interface FolderFeatures {
    /** The person trusts what the project tells coding agents to run by itself (`untrusted-project.ts`). */
    agentSettings?: boolean;
    /** Files of a coding thread's turns may be recorded and restored for this folder (`checkpoints/`). */
    checkpoints?: boolean;
    /** This computer's own window may show the files of an open thread of the folder. */
    files?: boolean;
    worktrees: boolean;
}

/** The coding agents the desktop has rules of its own for, as the core knows them by their command line (`acp.rs#program_of`). */
export type AgentProgram = "claude" | "codex" | "opencode" | "pi";

export interface AcpView {
    agents: {
        args: string[];
        command: string;
        envNames: string[];
        firstParty: boolean;
        install: AcpInstall | null;
        key: string;
        label: string;
        program: AgentProgram | null;
    }[];
    consents: AcpConsent[];
    envNames: string[];
    /** By folder id; a folder with nothing on is absent. The core's view of this computer always has it, a server's has none. */
    folderFeatures?: Record<string, FolderFeatures>;
    /** The folders, by id, whose new worktrees start from what the folder has: their branch is not fetched first (`base/fetch.ts`). */
    startFromLocal?: string[];
    /** The worktrees the core registered, which the window lists and removes. */
    worktrees?: AcpWorktree[];
}

/** The part of the view that says which folders an agent may work in. */
export type AcpApprovals = Pick<AcpView, "agents" | "consents" | "folderFeatures" | "startFromLocal" | "worktrees">;

export type AcpUpdate
    = | { args: string[]; command: string; key: string; label: string; op: "saveAgent" }
        | { key: string; op: "removeAgent" }
        | { agentKey: string; folder: string; op: "grant" }
        | { agentKey: string; folderId: string; op: "revoke" }
        | { agentKey?: string; name: string; op: "setEnv"; value: string }
        | { agentKey?: string; name: string; op: "removeEnv" };

/** Not one of the window's updates: only the main process sends it, after its own question (`LOCAL_CHANNEL.acpTrustProject`). */
export interface TrustProjectUpdate {
    /** What the person was shown of its files ({@link ProjectLook.files}), on this computer. */
    files?: Record<string, Record<string, string>>;
    folderId: string;
    op: "trustProject";
    trusted: boolean;
}

/** What the core found in a project, for the question whether to trust it (`device-core/src/acp_project.rs`). */
export interface ProjectLook {
    /**
     * The files with their hashes, by place, handed back unread with a yes. Null when not all of them could be read, and unset when they were not asked for: then nothing
     * that nobody typed goes there.
     */
    files?: Record<string, Record<string, string>> | null;
    /** What is new or changed since the last yes, by name. Unset for a project that is not trusted, or was before its files were kept. */
    news?: string[];
    /** The files, and folders of files, that tell an agent to run something. */
    places: string[];
}

export type StopReason = "cancelled" | "end_turn" | "failed" | "max_tokens" | "max_turn_requests" | "refusal" | "usage_limit";

/** `cancelled` and `declined` are ours: ACP has neither, so a cancel ends every open call as the first, a "no" the second. */
export type ToolStatus = "cancelled" | "completed" | "declined" | "failed" | "in_progress" | "pending";

export interface ToolState {
    id: string;
    kind: string;
    status: ToolStatus;
    title: string;
}

export interface TurnState {
    /** The person's words the agent took into the turn, which are not in `text`: shown after the reply. */
    added?: string[];
    /** What a rule of the person's allowed the agent to change in it, in the order it asked. */
    allowed?: AllowedChange[];
    id: string;
    /** The agent began the turn itself, between two prompts: `user` is empty. */
    own?: boolean;
    /** For `usage_limit`: when the agent said its account can run again, epoch ms. */
    resetAt?: number;
    /** What sent the prompt, when nobody typed it. */
    sentBy?: OriginSender;
    /** Set when the agent itself ended the turn (its loop guard, an arm of the eval): the typed reason, apart from the words. */
    stoppedBy?: "loop";
    /** Set once the turn ended; unset while it runs. */
    stopReason?: StopReason;
    /** The agent's reply. Cut at `MAX_TURN_TEXT` characters; `truncated` says so. */
    text: string;
    thought: string;
    tools: ToolState[];
    truncated: boolean;
    user: string;
}

export type SessionStatus = "busy" | "ended" | "idle" | "starting";

export interface SessionSnapshot {
    agentKey: string;
    agentLabel: string;
    /** Why the session ended, when it ended on its own. */
    endReason?: string;
    folder: string;
    id: string;
    /** The agent's mode and the ones it offers. Changed in the device window alone. */
    mode?: ModeChoice;
    queued: string[];

    /**
     * Typed prompts that were queued and then refused before they ran (a fork of the chat, a Stop), oldest first, each with an increasing `id`.
     * Set by the manager's `snapshot` only, and omitted when there are none.
     */
    refused?: RefusedPrompt[];
    /** Set by the manager's `snapshot` only: a session of Neore's own agent, which saves a record of it (that can be deleted). */
    saved?: boolean;
    status: SessionStatus;
    turns: TurnState[];
    /** The agent works without the project's own settings (`without-project.ts`). */
    withoutProject?: true;
}

/** A typed prompt that was refused after the window had cleared its text: the window shows it and puts the text back. */
export interface RefusedPrompt {
    /** When the manager refused it (`Date.now()`): the window tells a refusal from before it started from one it is waiting for by this. */
    at: number;
    id: number;
    text: string;
    /** Typed in this window. Absent for words added to a turn from the web or the phone: sent again from the box, they are not marked as typed here. */
    typed?: true;
}

/** What the session list shows; the transcript is read per session. */
export type SessionSummary = Pick<SessionSnapshot, "agentKey" | "agentLabel" | "endReason" | "folder" | "id" | "status"> & {
    /** Present (and `true`) only for a session whose agent lists and stops its own background processes: the window shows the processes panel for it. */
    processControl?: true;
    queued: number;
    /** Present (and `true`) only for a session whose agent takes a message while a turn runs (`neore/steer`) and that may be steered now. */
    steerControl?: true;
    /** Its turn waits for the model server the agent is linked to, which is busy or down. */
    waitsForServer?: true;
};

export interface ProbeResult {
    agentName: string;
    agentVersion: string;
    /** How the agent's tools are confined, in its own words (Neore's own agent on Windows); absent when it said nothing. */
    confinement?: string;
    protocolVersion: number;
}

/** What the agent can do, as it reported it. Kept raw: the capability mapping reads it later. */
export type AgentCapabilities = Record<string, unknown>;

/** A session an agent keeps, as the window lists it for import. `updatedAt` is the agent's ISO 8601 timestamp, or "". */
export interface NativeSessionView {
    sessionId: string;
    title: string;
    updatedAt: string;
}

export type ImportSummary
    /** The thread was already in Neore (imported before, or run there): nothing was sent. */
    = | { status: "already" }
    /** `droppedTurns` were past the cap and not kept; `shortenedTurns` had a message cut to the size Neore stores. */
        | { droppedTurns: number; shortenedTurns: number; status: "imported"; turns: number };
