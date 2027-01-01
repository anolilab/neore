/** What the local device window's preload exposes as `window.neoreDevice`. */
import type { CapabilityReport } from "@neore/ai/capabilities";

import type { HooksView } from "../../acp/hooks/types";
import type { StopResult, StopTarget } from "../../acp/ports/ports";
import type { PortRow, PreviewOutcome, PreviewRequest } from "../../acp/preview/controller";
import type { ShareOutcome } from "../../acp/preview/share";
import type { ProcessRow } from "../../acp/processes";
import type { HostAnswer } from "../../acp/question";
import type { RegistryListing } from "../../acp/registry";
import type { SetupView } from "../../acp/setup/worktree-setup";
import type { SignInAttempt, SignInStatus } from "../../acp/sign-in";
import type {
    AcpUpdate,
    AcpView,
    ImportSummary,
    NativeSessionView,
    PermissionView,
    ProbeResult,
    QuestionView,
    SessionSnapshot,
    SessionSummary,
} from "../../acp/types";
import type { RemovalOutcome } from "../../acp/worktree-registry";
import type { CleanupView } from "../../acp/worktree-sweep";
import type { AgentUsageView } from "../../agent-usage/sender";
import type { ImportRequest, ImportResult } from "../../browser/import/import-cookies";
import type { ProfileView } from "../../browser/profiles";
import type { RecordingInfo } from "../../browser/recording/store";
import type { InferenceWindowApi } from "../../inference/channels";
import type { LidAwakeView } from "../../lid-awake/lid-awake";
import type { Availability } from "../../terminal/shell";
import type { InterruptedRestore, ResumeRequest, ResumeResult } from "../checkpoint-resume";
import type { TooLargeFolder } from "../checkpoints-too-large";
import type { LoadWarnings } from "../load";
import type { CommandsResult, CommandsView } from "../mcp-commands";
import type { ReviewView } from "../mcp-import";
import type { OverlayResult } from "../overlay-peers";
import type { ServerRemoval } from "../saved-sessions";
import type { Download, FileRead, FilesPage, HostProbe, HostUpgrade, Prompt, SettingsView, TouchIdAnswer, UnavailableRules } from "../types";

/** What the cleanup card needs: the held-back worktrees, and whether this is a development build. */
export type CleanupWindow = CleanupView & { dev: boolean };

declare global {
    // The preload exposes this on the page's global object; the device page reads it from there.
    var neoreDevice: DeviceWindowApi;
}

export interface DeviceWindowApi extends InferenceWindowApi {
    acpCancel: (sessionId: string) => Promise<void>;
    acpClose: (sessionId: string) => Promise<void>;
    acpForget: (sessionId: string) => Promise<void>;
    /** Runs a manual hook of the approved `.neore/hooks.json`: its prompt goes to this open session. `hash` is the file the person was shown. */
    acpHookRun: (sessionId: string, hookId: string, hash: string) => Promise<void>;
    /** The folder's hooks file with every hook in full, and whether this exact file is approved. */
    acpHooks: (sessionId: string) => Promise<HooksView>;
    /** Approves the hooks file with this hash; refused if the file on disk has changed since it was shown. */
    acpHooksApprove: (sessionId: string, hash: string) => Promise<void>;
    acpHooksRevoke: (sessionId: string) => Promise<void>;
    /** Imports one of the agent's saved sessions as a thread. The agent and the folder must have been approved here. */
    acpImport: (agentKey: string, folder: string, nativeSessionId: string, title?: string) => Promise<ImportSummary>;
    /** The agent's saved sessions for the folder. Refused unless the agent advertised listing them. */
    acpImportList: (agentKey: string, folder: string) => Promise<NativeSessionView[]>;
    acpPermissionAnswer: (id: number, optionId: string) => Promise<void>;
    acpPermissionAnswerBatch: (ids: number[]) => Promise<number>;
    acpPermissionDecline: (id: number) => Promise<void>;
    acpPermissions: () => Promise<PermissionView[]>;
    /** The ports this session's agent processes listen on; a row says when a preview is open for it, or has ended. */
    acpPorts: (sessionId: string) => Promise<PortRow[]>;
    /** Ends one listening server (and its own descendants) of the session, never the agent. */
    acpPortStop: (sessionId: string, target: StopTarget) => Promise<StopResult>;
    /** Closes the session's preview window, if one is open. */
    acpPreviewClose: (sessionId: string) => Promise<void>;
    /** Opens a listed server in an isolated window. Names the process and port the list gave, never an address; the main process re-checks it and builds the address itself. */
    acpPreviewOpen: (sessionId: string, request: PreviewRequest) => Promise<PreviewOutcome>;
    /** Shares the session's open preview with the person's own other devices. The main process asks them in a question of the system's first. */
    acpPreviewShare: (sessionId: string) => Promise<ShareOutcome>;
    /** Whether this build can share at all. */
    acpPreviewShareOffered: () => Promise<boolean>;
    acpPreviewUnshare: (sessionId: string) => Promise<void>;
    acpProbe: (agentKey: string) => Promise<ProbeResult>;
    /** The background processes Neore's own agent keeps for the session (its `s4b` arm); empty when it keeps none or the session is not that agent's. */
    acpProcesses: (sessionId: string) => Promise<ProcessRow[]>;
    /** Ends one of them, by the handle the list gave, and says where it stands. Not a prompt: the model is not asked. */
    acpProcessStop: (sessionId: string, id: string) => Promise<ProcessRow>;
    /** Answers one form question with the person's values (`HostAnswer[]`); the core checks them and throws a short reason when one does not fit. */
    acpQuestionAnswer: (id: number, answers: HostAnswer[]) => Promise<void>;
    acpQuestionDecline: (id: number) => Promise<void>;
    acpQuestions: () => Promise<QuestionView[]>;
    /** Asks the main process to install a listed agent. It words and shows the confirmation itself; `null` is a "no". */
    acpRegistryInstall: (id: string, version: string) => Promise<AcpView | null>;
    acpRegistrySearch: (query: string) => Promise<RegistryListing[]>;
    /** What each agent reported at its last start, by agent key. An agent not started since this app began has none. */
    acpReports: () => Promise<Record<string, CapabilityReport>>;
    /** `typed`: the person typed all of it in this window. */
    acpSend: (sessionId: string, prompt: string, typed: boolean) => Promise<{ position?: number; status: "queued" | "started" }>;
    acpSession: (sessionId: string) => Promise<SessionSnapshot>;
    /** Puts the session's agent in another of the modes it offers. */
    acpSessionMode: (sessionId: string, mode: string) => Promise<void>;
    acpSessions: () => Promise<SessionSummary[]>;
    /** The setup script of an approved folder, run in its new worktrees once approved here (`acp/setup/`). */
    acpSetup: (folderId: string) => Promise<SetupView>;
    acpSetupApprove: (folderId: string, hash: string) => Promise<void>;
    acpSetupHold: (folderId: string, hold: boolean) => Promise<void>;
    acpSetupRevoke: (folderId: string) => Promise<void>;
    /** Every sign-in started since the last check of its agent, running or over. */
    acpSignInAttempts: () => Promise<SignInAttempt[]>;
    /** Ends the agent's running sign-in. */
    acpSignInCancel: (agentKey: string) => Promise<SignInAttempt | undefined>;
    /** Opens the link the agent's waiting sign-in shows, in the system browser. The window names no link: main opens the one it holds. */
    acpSignInOpen: (agentKey: string) => Promise<void>;
    /** Signs the agent in with one of the methods it offered (`SignInStatus.methods`). The answer is the attempt as it starts; its link and result come as changes. */
    acpSignInStart: (agentKey: string, methodId: string) => Promise<SignInAttempt>;
    /** Asks the agent whether it is signed in to its own account. Opens no turn. */
    acpSignInStatus: (agentKey: string) => Promise<SignInStatus>;
    /** Ends the agent's open sessions, then signs it out with its own `logout`. */
    acpSignOut: (agentKey: string) => Promise<SignInStatus>;
    acpStart: (agentKey: string, folder: string) => Promise<string>;

    /**
     * Trusts what an approved folder's project tells coding agents to run by itself, after a native question the main process words, or takes it
     * back at once. For one that is trusted already it asks about what is new since. `deviceId` for a folder of a server. Resolves to whether it is trusted now.
     */
    acpTrustProject: (folderId: string, trusted: boolean, deviceId?: string) => Promise<boolean>;
    acpUpdate: (update: AcpUpdate) => Promise<AcpView>;
    acpView: () => Promise<AcpView>;
    /** The worktrees the cleanup held back for unsaved work, and those no chat is known for; `dev` is true in a development build. */
    acpWorktreeCleanup: () => Promise<CleanupWindow>;
    /** Asks for a native confirmation, commits what the worktree holds to its branch (the repository's hooks run, nothing is pushed) and removes it. */
    acpWorktreeCommitRemove: (folderId: string, id: string) => Promise<RemovalOutcome>;
    /** The person's word that a worktree stays, whatever happens to its chat. */
    acpWorktreeKeep: (folderId: string, id: string) => Promise<void>;
    /** Shows a registered worktree in the file manager. The window names the folder and the id; the path is the core's. */
    acpWorktreeOpen: (folderId: string, id: string) => Promise<void>;
    /** Removes a registered worktree when it holds no unsaved work; the branch stays. */
    acpWorktreeRemove: (folderId: string, id: string) => Promise<RemovalOutcome>;
    /** Development builds only: the cleanup as of this time (epoch milliseconds). Refused in a packaged app. */
    acpWorktreeRunCleanup: (asOf: number) => Promise<CleanupWindow>;
    /** How the telling of what coding agents used goes. Reads no log. */
    agentUsageGet: () => Promise<AgentUsageView>;
    /** Counts and sends now, while the switch is on. */
    agentUsageSend: () => Promise<void>;
    auditTail: () => Promise<string[]>;
    /** Signs a browser profile out everywhere, after a native question; `false` when the person says no. */
    browserClearProfile: (profile: string) => Promise<boolean>;
    /** Whether the browser panel is switched on. */
    browserGet: () => Promise<boolean>;
    /** Copies the login for one site from another browser here, after a native question; `null` when the person says no. */
    browserImport: (request: ImportRequest) => Promise<ImportResult | null>;
    browserImportSources: () => Promise<{ id: string; label: string }[]>;
    browserProfiles: () => Promise<ProfileView[]>;
    /** Whether what agents do in the browser panel is recorded, and the recordings kept on this computer. */
    browserRecordings: () => Promise<{ enabled: boolean; recordings: RecordingInfo[] }>;
    browserRecordingsDelete: (id: string) => Promise<void>;
    browserRecordingsOpen: (id: string) => Promise<void>;
    browserRecordingsSet: (enabled: boolean) => Promise<void>;
    /** Switches it on or off; off closes every page. */
    browserSet: (enabled: boolean) => Promise<boolean>;
    /** Deletes the file checkpoints kept for a folder (and its worktrees); how many stores went. */
    checkpointsDelete: (folderId: string) => Promise<number>;
    /** The restores the app stopped in, by folder id; a folder with none is absent. */
    checkpointsInterrupted: () => Promise<Record<string, InterruptedRestore[]>>;
    /** Finishes or undoes one of them after a native confirmation (Cancel by default); a fixed sentence with counts comes back. */
    checkpointsResume: (request: ResumeRequest) => Promise<ResumeResult>;
    /** The folders whose latest copy was too large to make, by folder id, with the one top-level name that held most of it when there is one. */
    checkpointsTooLarge: () => Promise<Record<string, TooLargeFolder>>;
    confirm: (message: string) => Promise<boolean>;
    /** Puts the diagnostics of this computer (no id) or of one server on the clipboard. The text holds no secret. */
    copyDiagnostics: (deviceId?: string) => Promise<void>;
    /** The person goes on without what the files of this app held that were damaged or cannot be read. Answers what became of them. */
    filesGoOnWithout: () => Promise<string>;
    hostAcpUpdate: (deviceId: string, update: AcpUpdate) => Promise<Pick<AcpView, "agents" | "consents">>;
    hostConnect: (deviceId: string) => Promise<HostProbe>;
    hostDisconnect: (deviceId: string) => Promise<void>;
    /** Asks for a file to save to, then downloads the server folder into it as a tar. `null` when cancelled. */
    hostDownload: (deviceId: string, path: string) => Promise<Download | null>;
    hostFileRead: (deviceId: string, path: string) => Promise<FileRead>;
    /** When the page last looked at each folder this run, by folder id (milliseconds since the epoch). */
    hostFilesLast: () => Promise<Record<string, number>>;
    hostFilesList: (deviceId: string, path: string, after?: string) => Promise<FilesPage>;
    hostForgetKey: (deviceId: string) => Promise<void>;
    /** Removes a server from this computer, after deleting its saved agent sessions over its live connection when it has one (best effort): says what became of them. */
    hostRemove: (deviceId: string) => Promise<ServerRemoval>;
    /** Deletes Neore's own agent's saved sessions on a connected server, all of them: how many went. */
    hostSavedSessionsForget: (deviceId: string) => Promise<number>;
    hostUpgrade: (deviceId: string) => Promise<HostUpgrade>;
    /** The switch for working on with the lid closed (`lid-awake/`). */
    lidAwakeGet: () => Promise<LidAwakeView>;
    lidAwakeSet: (isOn: boolean) => Promise<void>;
    /** This computer's load warnings, as last judged; all off while nothing recent was measured. */
    loadWarnings: () => Promise<LoadWarnings>;
    /** Hands over the ticked command servers of the open review, once each is confirmed; returns what was added. */
    mcpCommandsAdd: (reviewId: string, ids: string[]) => Promise<CommandsResult>;
    /** Closes the command-server review without adding anything. */
    mcpCommandsCancel: (reviewId: string) => Promise<void>;
    /** The command-server review on screen, or `null`. */
    mcpCommandsCurrent: () => Promise<CommandsView | null>;
    /** Looks for command servers in other tools' user-level files, after a native question that names the files; `null` when declined. */
    mcpCommandsStart: () => Promise<CommandsView | null>;
    /** Closes the review of servers found in other tools' config files without sending anything. */
    mcpImportCancel: (reviewId: string) => Promise<void>;
    /** The review waiting for ticks, or `null`. */
    mcpImportCurrent: () => Promise<ReviewView | null>;
    /** Hands the app the ticked rows of that review, and only those. */
    mcpImportSend: (reviewId: string, ids: string[]) => Promise<void>;
    onAcpChanged: (handler: () => void) => () => void;
    /** What `agentUsageGet` answers changed. */
    onAgentUsage: (handler: () => void) => () => void;
    /** A recording of the browser panel was kept or deleted. */
    onBrowserRecordings: (handler: () => void) => () => void;
    onChanged: (handler: () => void) => () => void;
    /** What `lidAwakeGet` answers changed. */
    onLidAwake: (handler: () => void) => () => void;
    /** A review of servers found in other tools' config files opened, changed or ended. */
    onMcpImport: (handler: () => void) => () => void;
    onPromptQueued: (handler: () => void) => () => void;
    /** Opens a terminal on a paired server, connecting it first (which asks to trust its key). */
    openHostTerminal: (deviceId: string) => Promise<void>;
    /** Opens a terminal for the folder; `null` asks for one. */
    openSimulators: () => Promise<void>;
    openTerminal: (folder: string | null) => Promise<void>;
    /** The computers on the person's Tailscale and NetBird networks, asked of the clients installed here. */
    overlayPeers: () => Promise<OverlayResult>;
    pickFolder: () => Promise<string | null>;
    /** Whether the person's computers connect directly for a shared preview; `null` in a build that cannot share one. */
    previewDirectGet: () => Promise<boolean | null>;
    previewDirectSet: (isOn: boolean) => Promise<void>;
    promptAnswer: (id: number, answer: "always" | "deny" | "once") => Promise<void>;
    promptCurrent: () => Promise<Prompt | null>;
    /** The text typed for a passphrase or `sudo` prompt, whether the chat may use a `sudo` password again, and whether it is saved for Touch ID. */
    promptSecret: (id: number, secret: string, keep: boolean, save: boolean) => Promise<void>;
    /** Asks for a finger for the `sudo` prompt on show, and answers it with the saved password, which never comes here. */
    promptTouchId: (id: number, keep: boolean) => Promise<TouchIdAnswer>;
    /** Deletes the saved record of one session of Neore's own agent on this computer (the app's session id; the id of the record is the main process's): resolves how many files went. */
    savedSessionForget: (sessionId: string) => Promise<number>;
    /** Deletes every saved session of Neore's own agent on this computer: how many went. */
    savedSessionsForget: () => Promise<number>;
    settingsGet: () => Promise<SettingsView>;
    settingsUpdate: (update: Record<string, unknown>) => Promise<SettingsView>;
    /** Stops the turns of API keys that run or wait on this computer; answers how many it stopped. */
    stopKeyTurns: () => Promise<number>;
    /** Stops the runs nobody is there for of one agent in one approved folder; answers how many it stopped. */
    stopUnattendedWork: (agentKey: string, folderId: string) => Promise<number>;
    terminalAvailability: () => Promise<Availability>;
    /** Whether a terminal on a server is offered (not on Windows yet). */
    terminalSshAvailability: () => Promise<Availability>;
    /** Why each rule for such runs would answer nothing for this agent, in words for the person; null for one it can have. */
    unattendedRules: (agentKey: string) => Promise<UnavailableRules>;
    /** How many runs nobody is there for this agent works on, or is to, in this approved folder. */
    unattendedWork: (agentKey: string, folderId: string) => Promise<number>;
    /** Whether this computer keeps a week of what the coding agents used. */
    usageMeasuringGet: () => Promise<boolean>;
    usageMeasuringSet: (isOn: boolean) => Promise<void>;
}
