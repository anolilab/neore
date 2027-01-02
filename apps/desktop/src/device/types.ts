/**
 * The wire shapes `device-core-node` returns. Structured values cross the addon
 * as JSON strings; these are their parsed forms (`device-core/src/engine.rs`).
 */

import type { MediaRead } from "../acp/media";
import type { AgentProgram, UnattendedRules } from "../acp/types";
import type { WorktreeGit } from "../acp/worktree-git";
import type { UsageSource } from "../agent-usage/sources";
import type { BrowserQuestion } from "../browser/agent/agent-browser";
import type { SimulatorQuestion } from "../simulator/agent-simulators";
import type { HeaviestAgent } from "./load-agents";

/** A payload and its HMAC, exactly as the device or the backend signed it. */
export interface Signed {
    payload: string;
    signature: string;
}

/**
 * Where the connection of a server the person connected stands when it is not simply up (`ReconnectView` in
 * `engine/reconnect.rs`): waiting for the next attempt, trying, or out of attempts and waiting for a Retry.
 */
export interface ReconnectView {
    /** The attempt in the window, once one is scheduled or running. */
    attempt: number | null;
    maxAttempts: number;
    /** When the next attempt starts, in milliseconds since the epoch. */
    nextAttemptAt: number | null;
    phase: "connecting" | "gaveUp" | "waiting";
    /** Why the last attempt failed: set while waiting or connecting after a failure, and when it gave up. Free text from ssh. */
    reason: string | null;
}

/** A server this computer speaks for, and whether it is connected right now (`HostStatus` in `engine/hosts.rs`). */
export interface HostStatus {
    connected: boolean;
    deviceId: string;
    name: string;
    /** Absent while the connection is simply up or was never connected. */
    reconnect?: ReconnectView;
}

/** Who this computer is paired as (`StatusView` in `device-core/src/engine.rs`). */
export interface DeviceStatus {
    accountLabel: string | null;
    deviceId: string | null;
    hosts: HostStatus[];
    platform: string;
}

/** Where a server is and how to log in (`HostSpec` in `engine/hosts.rs`). The page supplies it. */
export interface HostSpec {
    address: string;
    identityFile?: string;
    name: string;
    port?: number;
    user: string;
}

/** What a connected server reported about itself (`HostProbe`). */
export interface HostProbe {
    platform: string;
    sandboxAvailable: boolean;
    sandboxDetail: string;
    version: string;
}

/** What installing or upgrading a server's host software did (`HostUpgrade`). */
export interface HostUpgrade {
    /** The server already had this exact binary: nothing was uploaded. */
    alreadyCurrent: boolean;
    version: string;
}

/** One entry of a folder on a server. What it says is the server's word: show it as text, never as markup. */
export interface FileEntry {
    name: string;
    size: number;
    type: "dir" | "file" | "other" | "symlink" | "unknown";
}

/** One page of a folder on a connected server (`host_files_list`). */
export interface FilesPage {
    entries: FileEntry[];
    /** The server the page came from. */
    host: string;
    /** Pass as `after` for the page that follows; `null` on the last. */
    next: string | null;
    path: string;
    /** The folder had more entries than the server reads at all. */
    truncated: boolean;
}

/** One page of the folders inside a folder on a connected server (`host_browse`): names only. */
export interface BrowsePage {
    entries: { name: string }[];
    host: string;
    next: string | null;
    parent: string | null;
    path: string;
    /** True when the folder is the server's home folder or above: the host refuses to share it. */
    refusedRoot: boolean;
}

/** What creating a folder on a server did (`host_make_dir`). */
export interface CreatedFolder {
    created: boolean;
    path: string;
}

/** A file of a server as text (`host_file_read`). */
export interface FileRead {
    host: string;
    path: string;
    text: string;
    truncated: boolean;
}

/** What a downloaded folder holds (`archive::Summary`). Symlinks and special files are not in the archive. */
export interface Download {
    bytes: number;
    files: number;
    folders: number;
    host: string;
    /** Links and special files, left out on purpose. */
    skipped: number;
    /** Files and folders that should be in the archive and are not: unreadable, or too deep. */
    unreadable: number;
}

/** A server as the local window lists it (`HostView`). */
export interface HostView {
    /** The coding agents registered for this server (their commands are paths on it) and the folders each is approved for. */
    acpAgents: { args: string[]; command: string; envNames: string[]; firstParty: boolean; install: null; key: string; label: string; program: AgentProgram | null }[];
    acpConsents: { agentKey: string; folderId: string; folderLabel: string; folderPath: string }[];
    /** Whether the backend may hand this server's coding agents a block of account guidance (skills, project rules) with a prompt. */
    acpContext: boolean;
    /** The approved folders, by id, whose project's own agent settings the person trusts. */
    acpTrustedProjects: string[];
    address: string;
    /** Whether the host software on the server runs coding agents; null while not connected. */
    agentsSupported: boolean | null;
    allowShellNetwork: boolean;
    /** Its other addresses, tried first when connecting. */
    alternates: string[];
    connected: boolean;
    deviceId: string;
    forwardAgent: boolean;
    /** Moves when this server's guidance switch changes or the server is paired again: what a confirmation for it is given under. */
    guidanceEpoch: number;
    identityFile: string | null;
    /** It was removed from the account on the web, and its agents were stopped (`RemovedDevices`): added by the main process. */
    isRemoved?: boolean;
    /** False where Neore does not share one connection between sessions (Windows): the server has an ssh process of its own. */
    multiplexed: boolean;
    name: string;
    platform: string | null;
    port: number;
    reconnect: ReconnectView | null;
    requireShellSandbox: boolean;
    roots: string[];
    /** The address the open connection uses; null while not connected. */
    route: string | null;
    sandboxDetail: string | null;
    user: string;
}

export interface Prompt {
    body:
        | { accountLabel: string; kind: "pairing" }
        | { address: string; identityFile: string | null; installVersion: string | null; kind: "hostConnect"; name: string; port: number; user: string }
        | { address: string; identityFile: string | null; kind: "hostPairing"; name: string; port: number; user: string }
        | { fingerprint: string; host: string; identityFile: string | null; keyType: string; kind: "hostKey"; port: number }
        | { host: string; kind: "hostKeyChanged"; pinned: string[]; port: number; presented: string[] }
        | { host: string; kind: "passphrase"; prompt: string }
        /** `command` is the whole line that will run; `edits`: it writes files through an editor of the agent's; `refused`: `sudo` did not take the last password; `shell` the one that runs when the line only asks for one; `touchId`: a finger can give the saved password, or the one typed now can be saved for that. */
        | {
              agent: string;
              command: string;
              edits: boolean;
              folder: string;
              kind: "sudo";
              refused: boolean;
              shell: string | null;
              touchId: "release" | "save" | null;
          }
          | {
              allowAlways: boolean;
              detail: string;
              /** `detail` or `input` holds a hidden character that nothing explains (each is already written `<U+202E>` in them). */
              hiddenCharacters: boolean;
              /** The server the call runs on; absent for this computer. */
              host?: string;
              input: string;
              kind: "call";
              sandbox: { confined: boolean; note: string } | null;
              taintedBy: string[];
              threadTitle: string;
              tool: string;
              toolKind: string;
          };
    expiresAt: number;
    id: number;
}

/** How far a sandboxed program may reach into the network (`NetworkTier` in `sandbox.rs`). */
export type NetworkTier = "dependencies" | "off" | "on";

/** A local MCP server as stored (`McpServerConfig` in `mcp.rs`). */
export interface McpServer {
    args: string[];
    command: string;
    env: Record<string, string>;
    name: string;
    network: NetworkTier;
}

/** Whether a configured server will run sandboxed here (`McpServerStatus` in `engine.rs`). */
export interface McpServerStatus {
    name: string;
    /** Why its network tier is not fully enforced although it is sandboxed (Off, on a computer that cannot block sockets); `null` when it is. */
    networkGap: string | null;
    /** What its approval prompt says about the sandbox and the network tier; empty when it cannot start. */
    note: string;
    /** Why it cannot start; `null` when it can. */
    problem: string | null;
    sandboxed: boolean;
}

export interface SettingsView {
    accountLabel: string | null;
    /** Whether the backend may hand this computer's coding agents a block of account guidance (skills, project rules) with a prompt. Off until the person turns it on here. */
    acpContext: boolean;
    /** Whether the person's other devices may check, start and cancel a coding agent's sign-in on this computer. Off until the person turns it on here. */
    acpRemoteSignIn: boolean;
    /** Whether this computer's coding agents may use the person's ssh agent (`SSH_AUTH_SOCK`). Off until the person turns it on here. */
    acpSshAgent: boolean;
    /** Whether Neore's own agent on this computer starts with steering: a message sent while a turn runs reaches it at its next safe point. Off until the person turns it on here. */
    agentSteering: boolean;
    /** Whether this computer tells the person's account what coding agents used here (`agent-usage/sender.ts`). Off until the person turns it on here. */
    agentUsage: boolean;
    /** What is ticked under it; empty while it is off. */
    agentUsageSources: UsageSource[];
    allowRules: string[];
    /** `shellNetwork === "on"`; kept for the Rust view's older readers. */
    allowShellNetwork: boolean;
    auditPath: string;
    /** Whether agents may use the browser panel, each action after a prompt. Off until the person turns it on here. */
    browserTools: boolean;
    /** Some of them were damaged or cannot be read, and the person has not said yet to go on without them (`state-file.ts#goOnWithout`). */
    canGoOnWithout?: boolean;
    /** Why "Common dependencies only" cannot be enforced on this computer; `null` when it can. */
    dependenciesUnavailable: string | null;
    hosts: HostView[];
    /** This computer was removed from the account on the web, and its agents were stopped: added by the main process while that pairing stands. */
    isRemoved?: boolean;
    /** Whether an API key of the person's may start a coding agent here and send it messages. Off until the person turns it on here. */
    keyStarts: boolean;
    /** How many turns of API keys run or wait on this computer now. Known to the main process alone. */
    keyTurns?: number;
    /** Whether the Neore app may ask this computer to read the MCP servers other coding agents keep in their config files, for a review in this window. Off until the person turns it on here. */
    mcpImport: boolean;
    mcpServers: McpServer[];
    /** One per entry of `mcpServers`, in order. */
    mcpStatus: McpServerStatus[];
    paired: boolean;
    /** Moves with every pairing and unpair: what a confirmation is given under, so it is not applied under another pairing. */
    pairingEpoch: number;
    requireShellSandbox: boolean;
    /** Windows only (absent elsewhere): an approved folder the sandbox cannot reach, and why. The folder stays approved. */
    rootNotes?: RootNote[];
    roots: string[];
    sandboxUnavailable: string | null;
    /** These are not the person's settings: their file could not be read. Nothing kept for what is missing here may be deleted for it. */
    settingsUnread: boolean;
    shellNetwork: NetworkTier;
    /** The same for the simulators and emulators of this computer. */
    simulatorTools: boolean;
    /** What the person has to know of the files that hold what they set here: one could not be read or was damaged, or a change did not reach it. */
    storageNote: string | null;
    /** Whether `sudo` in a coding agent's command asks for the person's password in this window. Off until the person turns it on here. */
    sudoPrompts: boolean;
    /** That password saved on this Mac behind Touch ID; `null` on another kind of computer, and absent on Windows. */
    sudoTouchId?: TouchIdView | null;
    /** Why it cannot on this computer; `null` when it can. */
    sudoUnavailable: string | null;
}

/** The `sudo` password saved for Touch ID, as the settings show it. */
export interface TouchIdView {
    /** The person's switch. */
    allowed: boolean;
    /** What happened to the saved password, where the person did not do it themselves. */
    note: string | null;
    saved: boolean;
    /** Why a finger cannot be asked for now. */
    unavailable: string | null;
}

/** What came of asking for a finger: `again`, whether it can be asked again for this prompt; `text`, what the person reads when it was not answered. */
export interface TouchIdAnswer {
    again: boolean;
    answered: boolean;
    text: string | null;
}

/** What the settings view says about one approved folder the sandbox cannot reach (`rootNotes`). */
export interface RootNote {
    note: string;
    path: string;
}

/** What the engine emits, parsed from the addon's JSON event strings. */
export type CoreEvent =
    | { agent: string; tool: string; type: "acpPermission" }
    | { agent: string; type: "acpQuestion" }
    | { type: "acpQuestionsChanged" }
    | { callId: string; deviceId: string; payload: string; signature: string; type: "progress" }
    | { prompt: Prompt; type: "prompt" }
    | { type: "acpPermissionsChanged" }
    | { code: number | null; error: string | null; handle: number; signal: number | null; type: "hostAgentEnded" }
    | { data: string; handle: number; stream: "stderr" | "stdout"; type: "hostAgent" }
    | { request: BrowserQuestion; type: "browser" }
    | { request: SimulatorQuestion; type: "simulator" }
    | { type: "changed" };

/** Why each of an approval's rules (`UnattendedRules`) would answer nothing for its agent; null for one it can have. */
export type UnavailableRules = Record<keyof UnattendedRules, string | null>;

/** The surface of the native `DeviceCore` class. */
export interface DeviceCore {
    /** Whether account guidance is switched on for this computer (no id) or the named server, from the saved settings; no folder is touched. */
    acpContextAllowed: (deviceId?: string) => boolean;
    /** What to start for an approved agent on a server (JSON): only the user's variables, the server builds the rest. */
    acpHostSpawnPlan: (deviceId: string, agentKey: string, folder: string) => string;
    acpInstall: (request: string) => string;
    acpInstallNpm: (request: string) => Promise<string>;
    acpInstallPrune: (agentKey: string) => void;
    acpInstallStage: () => string;
    acpInstallUv: (request: string) => Promise<string>;
    /** Moving a thread's uncommitted work into a worktree (`acp/move/`): the roots come from the approval by ids, only while the folder's worktrees switch is on, and no link is followed. Each throws a fixed phrase. */
    acpMoveCopyAsync: (folderId: string, worktreeId: string, relativePath: string, expect: string) => Promise<string>;
    acpMoveObserveAsync: (folderId: string, worktreeId: string | undefined, relativePath: string) => Promise<string>;
    acpMoveRemove: (folderId: string, worktreeId: string, relativePath: string) => void;
    acpMoveRemoveEmptyDir: (folderId: string, worktreeId: string, relativePath: string) => void;
    /** Coding agents (ACP): JSON strings, parsed by `acp/`. The spawn plan holds secrets and never leaves the main process. */
    acpPermissionAnswer: (id: number, optionId: string) => void;
    acpPermissionAnswerBatch: (ids: number[]) => number;
    acpPermissionAnswerRemote: (sessionId: string, requestId: string, optionId: string) => void;
    acpPermissionAsk: (request: string) => Promise<string>;
    acpPermissionCancel: (sessionId: string, requestId: string) => boolean;
    acpPermissionCancelSession: (sessionId: string) => void;
    acpPermissionDecline: (id: number) => void;
    acpPermissionDeclineRemote: (sessionId: string, requestId: string) => void;
    acpPermissions: () => string;
    /** A relayed coding-agent command, checked but not acted on (`acp/commands.ts`). */
    acpPrepare: (envelope: string, signature: string) => string;
    /** What an agent needs to work in a folder without the project's own settings (`acp/without-project.ts#ProjectAlone`, JSON; `null` where that cannot be said). */
    acpProjectAloneAsync: (agentKey: string, folder: string) => Promise<string>;
    /** What the question whether to trust the project of an approved folder names, and what a yes to it trusts (`acp/types.ts#ProjectLook`, JSON). */
    acpProjectLookAsync: (folderId: string) => Promise<string>;
    /** The files of an approved folder that tell coding agents to run something by themselves (JSON, a list of names). Quick, and less than `acpProjectLookAsync`. */
    acpProjectSettingsAsync: (folderId: string) => Promise<string>;
    /** Whether the project in an agent's folder is what the person accepted (`acp/untrusted-project.ts#ProjectStanding`). */
    acpProjectStandingAsync: (agentKey: string, folder: string) => Promise<string>;
    acpQuestionAnswer: (id: number, answers: string) => void;
    acpQuestionAnswerRemote: (sessionId: string, requestId: string, answers: string) => void;
    acpQuestionAsk: (request: string) => Promise<string>;
    acpQuestionCancel: (sessionId: string, requestId: string) => boolean;
    acpQuestionCancelSession: (sessionId: string) => void;
    acpQuestionDecline: (id: number) => void;
    acpQuestionDeclineRemote: (sessionId: string, requestId: string) => void;
    acpQuestions: () => string;
    /** Reads a file an agent's reply refers to, in Rust: only inside the folder the agent was approved for, only an allowed type. */
    acpReadMedia: (agentKey: string, folder: string, reference: string) => Promise<MediaRead>;
    /** Why this worktree may not be retired now, as one fixed word of `acp_retire.rs`, or null when it may. */
    acpRetireRefusal: (folderId: string, worktreeId: string, threadId: string, runId: string, keptThreadId: string) => string | null;
    /** Closes a session in the core's list of open sessions (it ended, or its start failed). Idempotent. */
    acpSessionClosed: (sessionId: string) => void;
    /** Opens a session a verified `acp_start` announced, once its agent started. `false` for any other id. */
    acpSessionOpened: (sessionId: string) => boolean;
    /** Where a session works, by the ids the offers name: the approved folder, or its registered worktree. Throws when the core does not cover it. */
    acpSessionRoot: (agentKey: string, folderId: string, worktreeId?: string) => string;
    /** The keyed hash of each approved folder's repository, by folder id (JSON), for the offers of the next manifest. `true` when they are other ones than before. */
    acpSetRepoKeys: (keys: string) => boolean;
    /** The environment the repository's setup script runs with in a new worktree (JSON), off the calling thread. */
    acpSetupEnvAsync: (folder: string) => Promise<string>;
    acpSign: (envelope: string, signature: string, outcome: string) => string;
    acpSignDetail: (envelope: string, signature: string, detail: string) => string;
    /** The signed result of an `acp_restore` or an `acp_move`: one closed JSON document (a restore's rows or phrase with counts; a move's plan or `ready`). Throws for anything else. */
    acpSignList: (envelope: string, signature: string, body: string) => string;
    /** `gatewayToken` and `gatewayUrl`: both or neither, for Neore's own agent on the gateway route; the core refuses them anywhere else. */
    acpSpawnPlanAsync: (agentKey: string, folder: string | null, gatewayToken?: string | null, gatewayUrl?: string | null) => Promise<string>;
    /** A coding agent's terminals (`acp/terminals.ts`), run by Rust in the shell sandbox; JSON strings. */
    acpTerminalAvailable: (folder: string) => boolean;
    acpTerminalKill: (handle: number) => void;
    acpTerminalOutput: (handle: number) => string;
    acpTerminalPid: (handle: number) => null | number | undefined;
    acpTerminalRelease: (handle: number) => void;
    acpTerminalStart: (request: string) => Promise<number>;
    acpTerminalWait: (handle: number) => Promise<string>;
    acpUpdate: (update: string) => string;
    acpView: () => string;
    /** Records a worktree git just made for a thread (JSON). The core makes the path and checks the disk; nothing else writes the registry. */
    acpWorktreeRegister: (request: string) => string;
    /** Marks a worktree whose folder git is about to delete, or takes the mark back; `false` when none was registered under that folder and id. */
    acpWorktreeRemoving: (folderId: string, id: string, isRemoving: boolean, branch?: string, commit?: string) => boolean;
    /** Notes what the run of this chat did on the worktree made for it. `false` when there is none, or somebody wrote in the chat before. */
    acpWorktreeRun: (threadId: string, event: "begins" | "rests" | "taken") => boolean;
    /** Forgets a worktree once its folder is gone; `false` when none was registered under that folder and id. */
    acpWorktreeUnregister: (folderId: string, id: string) => boolean;
    /** Deletes the saved sessions of Neore's own agent on THIS computer that have these ids: how many went; rejects with a fixed phrase, never a path. */
    agentSessionsForget: (ids: string[]) => Promise<number>;
    /** Deletes every saved session of Neore's own agent on this computer, whoever opened it: how many went. */
    agentSessionsForgetAll: () => Promise<number>;
    /** Ends the reading under way, if any. */
    agentUsageCancel: () => void;
    /** Counts what the agents' logs hold for the days of `request` (JSON), on a thread of its own. Rejects with a fixed word, `off` while the switch or its `source` is off. */
    agentUsageRead: (request: string) => Promise<string>;
    /** The backend confirmed the deletion of what `deviceId` sent of `source` (null: of everything), or (`removed`) proved that the computer was removed from the account. */
    agentUsageSettled: (deviceId: string, source: UsageSource | null, removed: boolean) => void;
    /** The switch, its ticks and the deletions still owed to the backend (JSON, `Status` in `agent-usage/status.ts`). */
    agentUsageStatus: () => string;
    /** `deviceId`'s deletion of `source` (null: of everything) was asked for and is still owed: `isUnknown` for the bare 401 of a computer the backend does not know, absent for no answer. Whether it was given up. */
    agentUsageUnsettled: (deviceId: string, source: UsageSource | null, isUnknown?: boolean) => boolean;
    /** Counts what each agent used in the five-hour window that goes on now (JSON). Rejects as `agentUsageRead`, and with `busy` when another reading goes on. */
    agentUsageWindows: (request: string) => Promise<string>;
    auditTail: () => string[];
    /** The confined writer of file checkpoints (`checkpoint*`): the folder comes from the approval, never from the caller, and only while its switch is on. Each throws a fixed phrase. */
    checkpointPutBack: (folderId: string, worktreeId: string | undefined, relativePath: string, expect: string, isReplaced: boolean) => boolean;
    checkpointRemove: (folderId: string, worktreeId: string | undefined, relativePath: string, expect: string) => void;
    checkpointRemoveEmptyDir: (folderId: string, worktreeId: string | undefined, relativePath: string) => void;
    checkpointStat: (folderId: string, worktreeId: string | undefined, relativePath: string) => string | null;
    checkpointWriteFile: (folderId: string, worktreeId: string | undefined, relativePath: string, bytes: Buffer, executable: boolean, expect: string) => void;
    checkpointWriteLink: (folderId: string, worktreeId: string | undefined, relativePath: string, target: string, expect: string) => void;
    denyPrompts: () => void;
    execute: (envelope: string, signature: string) => Promise<string>;
    /** One list, read or search of an open session's folder, judged by the core against a signed files ticket; `bytes` is set for text, an image or a PDF. */
    folderFiles: (payload: string, signature: string, request: string) => Promise<{ bytes?: Uint8Array; meta: string }>;
    /** Judges a files ticket as a read would and reads nothing (JSON `{ folderId, folderLabel }`); throws when it would be refused. */
    folderFilesCheck: (payload: string, signature: string) => string;
    /** The epoch of the guidance consent for this computer (no id) or the named server, as saved now; a prepared call carries the one it was judged under (`acpPrepare`). */
    guidanceEpoch: (deviceId?: string) => number;
    hostAcpUpdate: (deviceId: string, update: string) => string;
    /** Checks a server's host binary before Neore's own agent starts there (ssh, off the main thread, never asks the person); rejects with a plain message. Any other agent passes at once. */
    hostAgentCheckAsync: (deviceId: string, agentKey: string, folder: string) => Promise<string>;
    hostAgentStart: (deviceId: string, handle: number, agentKey: string, folder: string, gatewayToken?: string | null, gatewayUrl?: string | null) => string;
    hostAgentStop: (handle: number) => void;
    hostAgentWrite: (handle: number, bytes: Buffer) => void;
    hostBrowse: (deviceId: string, path: string, after?: string) => Promise<string>;
    hostConnect: (deviceId: string, retry: boolean) => Promise<string>;
    hostDisconnect: (deviceId: string) => void;
    hostDownload: (deviceId: string, path: string, destination: string) => Promise<string>;
    hostFileRead: (deviceId: string, path: string) => Promise<string>;
    hostFilesList: (deviceId: string, path: string, after?: string) => Promise<string>;
    /** Every saved session on a connected server, whoever opened it (the same rejections). */
    hostForgetAllSessions: (deviceId: string) => Promise<number>;
    hostForgetKey: (deviceId: string) => void;
    /** The same for the ids named on a connected server, over its live connection only (never a new one): how many went. Rejects with one word: `unreachable`, `outdated` or `failed`. */
    hostForgetSessions: (deviceId: string, ids: string[]) => Promise<number>;
    hostForward: (deviceId: string, port: number) => Promise<number>;
    hostForwardClose: (deviceId: string) => Promise<void>;
    hostMakeDir: (deviceId: string, path: string) => Promise<string>;
    hostPair: (spec: string, deviceId: string, secret: string) => Promise<boolean>;
    hostProbe: (spec: string) => Promise<string>;
    /** The files of an approved folder on a connected server that tell coding agents to run something by themselves (JSON, a list of names). */
    hostProjectSettings: (deviceId: string, folderId: string) => Promise<string>;
    hostRemove: (deviceId: string) => void;
    hostTerminal: (deviceId: string) => Promise<string>;
    hostTerminalAttach: (deviceId: string) => Promise<string>;
    hostUpgrade: (deviceId: string) => Promise<string>;
    /** These commands' chats are still there: they may go on without a read. */
    keepShellServers: (ids: string[]) => void;
    manifest: (deviceId?: string, takesSimulators?: boolean) => Promise<string>;
    /** The program that connects a coding agent to this app's own MCP server (`neore-host`), after its file was checked; rejects when this build has none. */
    mcpBridgeProgram: () => Promise<string>;
    /** Adds the ticked command servers (`<file>:<entry>`) of the last review to the local server settings (JSON `{ added, skipped }`); refused when a file changed since the review. */
    mcpCommandsAdd: (id: number, ids: string[]) => Promise<string>;
    /** Drops a command-server review without reading or writing anything. */
    mcpCommandsDiscard: (id: number) => void;
    /** Plans a read of the user-level files of those tools for command servers (JSON `{ detail, id }`); for the local window only. */
    mcpCommandsPlan: (tools: string[]) => Promise<string>;
    /** Reads a planned, confirmed review (JSON, one listing per file): command lines and variable NAMES, never a value. */
    mcpCommandsRun: (id: number) => Promise<string>;
    /** Whether the review of other tools' MCP config files is switched on, from the saved settings; no folder is touched. */
    mcpImportAllowed: () => boolean;
    /** Forgets a plan that was not confirmed. */
    mcpImportDiscard: (id: number) => void;
    /** Plans the read (JSON `{ detail, id }`); refused while the switch is off. */
    mcpImportPlan: (tools: string[], scope: string) => Promise<string>;
    /** Reads a planned, confirmed read once (JSON, one listing per file); refused if the switch or any setting changed since the plan. */
    mcpImportRun: (id: number) => Promise<string>;
    /** The last step before the agent gets a prompt nobody typed: notes it on disk and marks the session. Answers why it must stay, or null when it may leave. */
    originPromptLeaves: (origin: string, session: { agentKey: string; agentName: string; callId: string; folder: string; isFirst: boolean; nativeSessionId: string; sessionId: string }) => string | null;
    /** Why a call that nobody typed may not run now (`key_starts_off`), or null when it may. `origin` is what the call `callId` was prepared with (JSON), the rest where it runs. */
    originRefusal: (origin: string, callId: string, agentKey: string, folder: string) => string | null;
    /** Notes a session that opened, by the agent's own id of it, and answers whether an API key began its chat. */
    originSessionOpened: (nativeSessionId: string, byOrigin: boolean, from: string | undefined, isFork: boolean) => boolean;
    /** Whether a prompt nobody typed began the chat of an agent's saved session, by the agent's own id of it. */
    originSessionStarted: (nativeSessionId: string) => boolean;
    pair: (deviceId: string, secret: string, accountLabel: string) => Promise<boolean>;
    /** Moves with every pairing and unpair: what a confirmation was given under. */
    pairingEpoch: () => number;
    /** A panel's answer to a `browser` or `simulator` event (JSON `{ ok }` or `{ error }`). */
    panelAnswer: (id: number, answer: string) => void;
    promptAnswer: (id: number, answer: string) => void;
    promptCurrent: () => string | null;
    promptSecret: (id: number, secret: string, keep?: boolean, save?: boolean) => void;
    /** Resolves a `TouchIdAnswer` (JSON). */
    promptTouchId: (id: number, keep?: boolean) => Promise<string>;
    reapIdleServers: () => Promise<boolean>;
    /** Whether this is the backend's notice, signed with that device's own secret, that this computer or one of its servers was removed. */
    removalNoticeHolds: (deviceId: string, payload: string, signature: string) => boolean;
    /** Shell commands left running in the background. */
    runningShellJobs: () => number;
    settingsGet: () => string;
    settingsUpdate: (update: string) => string;
    /** The backend took the end of this command: it is not reported again. */
    settleShellWakeReport: (jobId: string) => void;
    /** The shell commands started as servers that still run, and those that wake their chat (`wake`): `[{ id, threadId, wake? }]`, JSON. */
    shellServers: () => string;
    /** The signed ends of background commands that wake their chat: `[{ jobId, payload, signature }]`, JSON. */
    shellWakeReports: () => string;
    /** Signs one post to the backend's usage route; refuses anything but numbers of this computer of what is ticked, and a deletion while that very one is owed. */
    signAgentUsage: (payload: string) => string;

    /**
     * The signed load warnings of this computer (`{ payload, signature }`, JSON): three booleans, and the heaviest coding
     * agent beside a raised memory or processor warning.
     */
    signLoadReport: (lowMemory: boolean, lowDisk: boolean, highCpu: boolean, memoryAgent?: HeaviestAgent, cpuAgent?: HeaviestAgent) => string;
    /** Signs a post about a preview this computer shares, under its own domain; refuses anything that is not one. */
    signPreview: (payload: string) => string;
    /** Signs one turn post for the backend's ingest route; refuses anything that is not a turn post for this computer. */
    signTurn: (payload: string) => string;
    /** Signs one request to the backend's device upload route; refuses anything that is not an upload request for this computer. */
    signUpload: (payload: string) => string;

    /** Signs one question or report to the backend's worktree route; refuses anything but worktree ids (or their outcomes) for this computer. */
    signWorktreeState: (payload: string) => string;

    status: () => string;
    stop: () => void;
    stopShellJobs: () => Promise<boolean>;
    /** The agent process whose environment named this session (`NEORE_SUDO_SESSION`) ended: its `sudo` password is wiped. */
    sudoSessionEnded: (session: string) => void;
    /** The agent of this session is process `pid`: only what it starts may ask for the `sudo` password. */
    sudoSessionStarted: (session: string, pid: number) => void;
    /** Whether a rule of the person's answers this request of the turn that came with this call (JSON `{ change, optionId }`, or null): `unattended/grants.rs`. */
    unattendedAllowsAsync: (sessionId: string, callId: string, params: string) => Promise<string | null>;
    /** What the run of this call left, in numbers (JSON, `RunCounts` in `unattended.rs`), or null when its prompt never left. */
    unattendedCounts: (callId: string) => string | null;
    /** Takes what git says of a session's worktree: before its agent starts, and again (with the call) before a run's prompt leaves. */
    unattendedGitAsync: (sessionId: string, callId: string | null, git: WorktreeGit) => Promise<void>;
    /** The `PATH` with the person's own git to ask for that, or null where nothing is to be asked. */
    unattendedGitPathAsync: (sessionId: string) => Promise<string | null>;
    /** Whether the grant of this call still stands: asked right before a yes goes to the agent. */
    unattendedGrantStands: (sessionId: string, callId: string) => boolean;
    /** No rule answers for the turn of this session any more. */
    unattendedRulesEnd: (sessionId: string) => void;
    /** Why each rule would answer nothing for an agent, by the name it gave (JSON, `Unavailable` in `request_rules.rs`). */
    unattendedRulesOf: (agentKey: string, agentName: string | null) => string;
}

export type DeviceCoreConstructor = new (dataDirectory: string, onEvent: (json: string) => void, hostBundle?: string) => DeviceCore;
