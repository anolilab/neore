/**
 * Device execution in the Electron main process: the windows, the commands and the
 * events. The logic lives in `device-core`.
 *
 * Two sets of channels, two trust checks:
 * - `DEVICE_CHANNEL` (relay): reachable from the site's main window only, through `options.isTrusted`.
 * The site may verify and relay; it cannot approve.
 * - `LOCAL_CHANNEL` (approvals, folders, MCP servers, audit): reachable from the device window alone,
 * which is a separate BrowserWindow with its own preload and a file: URL. The site cannot reach these,
 * and the device window cannot reach the relay (`isTrusted` rejects its frame).
 */
import { randomUUID } from "node:crypto";
import { arch, homedir, networkInterfaces, platform, release, totalmem, uptime, userInfo } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import type { BrowserWindow as BrowserWindowInstance, IpcMainInvokeEvent, MessageBoxOptions, PowerMonitor, WebContents } from "electron";
import { app, BrowserWindow, clipboard, dialog, ipcMain, Notification, powerSaveBlocker, safeStorage, shell } from "electron";
import { WebSocket } from "ws";

import type { AgentPrices } from "../acp/agent-prices";
import { agentScopes } from "../acp/agent-scope";
import { fetchBase } from "../acp/base/fetch";
import { BaseFetches } from "../acp/base/shared";
import type { CheckpointRoot } from "../acp/checkpoints";
import { Checkpoints, CHECKPOINTS_NOT_DELETED, coreWriter, isWorktreeGone, runRestore } from "../acp/checkpoints";
import { cloneRepo, CloneRuns } from "../acp/clone";
import { CodexResets, RESETS_FILE } from "../acp/codex-resets";
import type { AcpCommand, Answered, AppliedCall, StartHandoff } from "../acp/commands";
import { acceptedWith, CONTEXT_OFF, HELD, HostCommands, isAcpEnvelope } from "../acp/commands";
import { commitAndPush, detailOf, FOLDER_NOT_APPROVED, PAIRING_CHANGED, planCommit, planDetailOf } from "../acp/commit";
import { ConnectedServers } from "../acp/connected-servers";
import type { CostEstimates } from "../acp/cost-estimate";
import { CONTEXT_SWITCHED_OFF, EarlySends, NEVER_OPENED } from "../acp/early-sends";
import { gatewayRequests, GatewayTokens, spawnPlanWith } from "../acp/gateway-token";
import type { Fetched } from "../acp/handoff";
import { HandoffRefused, receiveHandoff, RepoKeyOffers, RepoKeys, runHandoff } from "../acp/handoff";
import { clearScratch } from "../acp/handoff/scratch";
import { HookApprovals } from "../acp/hooks/approvals";
import { CHECKPOINT_POSTING } from "../acp/host-events";
import { AcpImporter } from "../acp/import";
import { HostPoster } from "../acp/ingest";
import { AgentInstaller } from "../acp/install";
import { AcpManager } from "../acp/manager";
import { MoveRefused, runMove } from "../acp/move";
import type { MoveRun } from "../acp/move/environment";
import { findNodeTools } from "../acp/node-tools";
import type { OriginCall, OriginKind, OriginPlace, OriginPrompt, OriginRefusal, RunEvent, RunRules } from "../acp/origin-prompts";
import { bringsOthersText, MAX_OTHERS_TURNS, originRefusalOf, ORIGINS, refusalWords } from "../acp/origin-prompts";
import { coreGate } from "../acp/permission";
import type { DirectSetting } from "../acp/preview/direct/setting";
import { openPreviewWindow } from "../acp/preview/window";
import { acpSupported, agentSpawner } from "../acp/process";
import { coreQuestionGate } from "../acp/question";
import { QuietRuns } from "../acp/quiet-runs";
import type { AgentQuotas } from "../acp/quota";
import { AgentRegistry } from "../acp/registry";
import { RemoteAuth } from "../acp/remote-auth";
import { RemoteAgents } from "../acp/remote-process";
import { RemovedDevices } from "../acp/removed-devices";
import { runRequestedStart, StartCalledOff } from "../acp/requested-start";
import { KeptChats, retireWorktree } from "../acp/retire";
import { RunPrograms } from "../acp/run-programs";
import { RunRulesOfCore } from "../acp/run-rules";
import type { ServerRuntime } from "../acp/servers";
import { ServerAgents } from "../acp/servers";
import { beginCommitInRoot, commitFolder, coveredPaths, coveringFor, fetchedFolders } from "../acp/session-root";
import { SetupApprovals } from "../acp/setup/approvals";
import { approvedFolderOf, WorktreeSetup } from "../acp/setup/worktree-setup";
import { shellPolicyChange } from "../acp/shell-policy";
import { AgentSignIn } from "../acp/sign-in";
import { postSigned } from "../acp/signed-post";
import { withSudoSession } from "../acp/sudo-session";
import { coreTerminals } from "../acp/terminals";
import { noteSleep } from "../acp/turn-clock";
import type { AcpUpdate, AcpView, AcpWorktree, PermissionView, ProjectLook, QuestionView, SpawnPlan, TrustProjectUpdate } from "../acp/types";
import type { ProjectStanding, TrustQuestion, UnacceptedStanding } from "../acp/untrusted-project";
import { changesQuestion, isRefusedHere, NOTHING_NEW, projectStanding, refusedFiles, trustQuestion } from "../acp/untrusted-project";
import { findUv } from "../acp/uv-tools";
import type { ProjectAlone } from "../acp/without-project";
import { WorktreeKeeps } from "../acp/worktree-keeps";
import { folderKey, WorktreeLocks } from "../acp/worktree-locks";
import { approvalOf, registeredWorktree } from "../acp/worktree-registry";
import { WorktreeReports } from "../acp/worktree-reports";
import { fetchNewBase, fetchWork, startFolderOf } from "../acp/worktree-start";
import { WorktreeSweep } from "../acp/worktree-sweep";
import { Progress } from "../agent-usage/progress";
import type { AgentUsageView } from "../agent-usage/sender";
import { AgentUsageSender } from "../agent-usage/sender";
import { AgentSessionIds } from "../agent-usage/session-ids";
import { bySource, progressFileOf } from "../agent-usage/sources";
import { AgentUsageWindow } from "../agent-usage/window";
import type { NativeQuestion } from "../ask-native";
import { askOn, showNative } from "../ask-native";
import type { Browser } from "../browser";
import type { BrowserQuestion } from "../browser/agent/agent-browser";
import { HostFiles } from "../host-files";
import { writeAuditLine } from "../host-files/audit";
import { CHAT_SERVERS_CHANNEL, INFERENCE_CHANGED, INFERENCE_CHANNEL } from "../inference/channels";
import { InferenceHost } from "../inference/host";
import { readInferenceRequest, readServerId } from "../inference/input";
import { RequestLog } from "../inference/log";
import { InferenceServers } from "../inference/registry";
import { handleInferenceRequest } from "../inference/requests";
import { systemVault } from "../inference/vault";
import { createSleepLock } from "../keep-awake";
import { createLidAwake } from "../lid-awake";
import { reportLoadFailure } from "../load-failure";
import type { LocalFolders } from "../open-folder";
import { revealFolder } from "../open-targets";
import type { SimulatorPanel } from "../simulator";
import type { SimulatorQuestion } from "../simulator/agent-simulators";
import { backendOrigin, gatewayOrigin, previewDomain, siteOrigin } from "../site";
import { canGoOnWithout, goOnWithout, lostNote } from "../state-file";
import type { TerminalOpener } from "../terminal/index";
import { loadAgentRuns, loadGitReceive, loadLowPowerMode, loadProcessStop, loadProcessUsage, loadSecretPath } from "./addon";
import { DEVICE_CHANNEL, LOCAL_CHANNEL, LOCAL_EVENT } from "./channels";
import { interruptedRestores, resumeRestore } from "./checkpoint-resume";
import { tooLargeFolders } from "./checkpoints-too-large";
import { deviceDiagnostics, serverDiagnostics } from "./diagnostics";
import { createLoadMonitor, readComputer, systemLoad } from "./load";
import { createAgentLoadSampler, systemProcessReader } from "./load-agents";
import { createAddProjectMachines } from "./machines";
import { McpCommands } from "./mcp-commands";
import { McpImport } from "./mcp-import";
import { readOverlayPeers } from "./overlay-peers";
import { isSettingsRequest, promptHeading } from "./prompt-origin";
import { HERE } from "./saved-place";
import { SavedSessionIds } from "./saved-session-ids";
import type { KeptServer, ServerRef, ServerRemoval } from "./saved-sessions";
import { SavedSessions } from "./saved-sessions";
import { readSshConfig } from "./ssh-config";
import type { HostTransport } from "./transport";
import { createLocalTransport } from "./transport";
import type { CoreEvent, DeviceCore, Prompt, SettingsView, UnavailableRules } from "./types";
import { remoteDocument, stopDocument } from "./usage/remote";
import { createMeasuringSetting } from "./usage/setting";
import type { StopOutcome } from "./usage/stop";
import { stopLeftovers } from "./usage/stop";
import type { Period, UsageNow, UsagePast } from "./usage/view";
import { nowView, pastView } from "./usage/view";
import { UsageWatcher } from "./usage/watcher";
import {
    readAcpUpdate,
    readAfter,
    readAgentKey,
    readAgentVersion,
    readCheckpointResume,
    readCleanupClock,
    readDeviceId,
    readFolder,
    readFolderId,
    readHookId,
    readHooksHash,
    readHostFilesRequest,
    readHostPairing,
    readHostSpec,
    readMachineId,
    readMachinePath,
    readMachineRequest,
    readMcpImportRequest,
    readMcpImportReviewId,
    readMcpImportTicks,
    readModeId,
    readNativeSessionId,
    readOptionalDeviceId,
    readOptionId,
    readPairing,
    readPortTarget,
    readPreviewRequest,
    readProcessHandle,
    readPrompt,
    readPromptAnswer,
    readQuestionAnswers,
    readRequestId,
    readRequestIds,
    readSearchQuery,
    readSecretAnswer,
    readServerIds,
    readServerPath,
    readSessionId,
    readSessionTitle,
    readSettingsUpdate,
    readSetupHash,
    readSigned,
    readSignInMethodId,
    readSshAlias,
    readTouchIdAnswer,
    readUsageStop,
    readUsageView,
    readWorktreeId,
} from "./validate";

/** A file name for the archive of a server folder: the folder's own name, without anything a file name may not hold. */
const archiveName = (serverPath: string): string => {
    // eslint-disable-next-line no-control-regex -- control characters are what is being removed
    const name = path.posix.basename(serverPath).replaceAll(/[\u{0}-\u{1F}"*/:<>?\\|]/gu, "_");

    return `${["", ".", ".."].includes(name) ? "folder" : name}.tar`;
};

/** Stopping idle MCP servers runs once a minute. */
const REAP_INTERVAL_MS = 60_000;
/** How long the backend may take to answer a post about a shared preview: the person waits for the first one. */
const PREVIEW_POST_MS = 12_000;

/** How long the ends of turns that were withdrawn on an unpair get to reach the backend, and how often that is looked at. */
const HOST_FLUSH_MS = 3000;
const HOST_FLUSH_POLL_MS = 25;
const WINDOW_DIR = path.join(__dirname, "device-window");
const LOCAL_PAGE = path.join(WINDOW_DIR, "device.html");
const LOCAL_PRELOAD = path.join(WINDOW_DIR, "preload.cjs");

/** The folder with the `neore-host` binaries and checksums this build ships: in the app's resources once packaged. */
const hostBundleDirectory = (): string | undefined => (app.isPackaged ? path.join(process.resourcesPath, "neore-host") : process.env.NEORE_HOST_BUNDLE);

/**
 * Registers the device handlers. Returns whether the core loaded: the shell advertises `device` only then
 * (`main.ts`), so the page never sees a relay that would only answer "unavailable".
 */
export const registerDeviceIpc = (options: DeviceIpcOptions): boolean => {
    const state: {
        acp?: AcpManager;
        checkpoints?: Checkpoints;
        commands?: HostCommands;
        core?: DeviceCore;
        coreError?: unknown;
        early?: EarlySends;
        gateway?: GatewayTokens;
        hookApprovals?: HookApprovals;
        host?: HostPoster;
        importer?: AcpImporter;
        installer?: AgentInstaller;
        local?: BrowserWindowInstance;
        /** The browser panel being signed out for a pairing that ended: what is to be said of it, nothing when all went. */
        panelCleared?: Promise<string | undefined>;
        /** The pairing the agents in the browser panel and the simulators belong to. */
        panelEpoch?: number;
        registry?: AgentRegistry;
        remote?: RemoteAgents;
        resets?: CodexResets;
        saved?: SavedSessions;
        servers?: ServerAgents;
        setup?: WorktreeSetup;
        signIn?: AgentSignIn;
        sweep?: WorktreeSweep;
        transport?: HostTransport;
    } = {};

    // Asked for now, so that the first agent of this run already finds its memory scope (`agent-scope.ts`).
    void agentScopes.start();

    /** The pairing and the servers the account removed on the web (`endRemovedPairing`, `ServerAgents`): no agent starts there while they stand here. */
    const removed = new RemovedDevices(path.join(app.getPath("userData"), "acp-removed-devices.json"), (message) => console.error(message));
    /** Which of the agents' sessions Neore opened, and the telling of what the agents used (`agent-usage/`). Nothing is told without the core. */
    const agentSessionIds = new AgentSessionIds(path.join(app.getPath("userData"), "agent-session-ids.json"), () => state.transport?.status().deviceId ?? null);
    let agentUsage: AgentUsageSender | undefined;
    /** The gateway's address from this build (`NEORE_GATEWAY_URL`): the only one a token is ever given to; `undefined` when the build has none. Read once. */
    const gatewayUrl = gatewayOrigin();

    options.power?.on("resume", () => state.host?.wake());
    /** The relay's domain from this build (`NEORE_PREVIEW_DOMAIN`); `undefined` when it has none, and no preview is shared then. */
    const previewRelay = previewDomain();
    /** Every site window that has made a trusted relay call and is still open: progress and changes go to each. */
    const sites = new Set<WebContents>();
    /** Relayed device calls and agent installs under way: a quit would cut them off (`onRunningWork`). */
    const inFlight = { calls: 0, installs: 0 };
    const localUrl = pathToFileURL(LOCAL_PAGE).href;

    /** Low memory, low disk and a busy processor, sampled when the page asks before a heartbeat. */
    const load = createLoadMonitor(systemLoad());
    const programs = systemProcessReader();
    const agentLoad = createAgentLoadSampler(programs);
    const isMeasuring = createMeasuringSetting(path.join(app.getPath("userData"), "usage-measuring.json"));
    /** What the agents used in the last week, measured while one runs (`usage/watcher.ts`). It leaves this computer only as an answer to the owner's own open page (`usage/remote.ts`). */
    const usage = new UsageWatcher({
        appPid: process.pid,
        computer: readComputer,
        cores: programs?.cores ?? 1,
        file: path.join(app.getPath("userData"), "usage-history.json"),
        isOn: isMeasuring.get(),
        log: (message) => console.warn(message),
        now: Date.now,
        power: () => {
            return { lowPower: loadLowPowerMode()(), onBattery: options.power?.isOnBatteryPower() ?? false };
        },
        read: programs?.table,
        readNow: programs === undefined ? undefined : loadProcessUsage(),
        sessions: () => state.acp?.agentProcesses() ?? [],
        uptime: () => uptime() * 1000,
        warnings: () => load.current(),
    });

    // The app may have stopped between the switch and the delete.
    if (isMeasuring.isRefused()) {
        usage.forget();
    }

    /** What a Diagnostics page is told, here or on another device of the person: measuring is fast for 15 seconds from here. */
    const usageView = async (asked: Period | "now"): Promise<UsageNow | UsagePast> => {
        const totalMemoryKb = totalmem() / 1024;

        if (asked !== "now") {
            return pastView(usage.history, { isKept: isMeasuring.get(), now: Date.now(), period: asked, totalMemoryKb });
        }

        const { highCpu, lowMemory } = load.current();

        return nowView(await usage.look(), {
            agents: new Map((state.acp?.agentProcesses() ?? []).map((agent) => [agent.sessionId, agent])),
            boot: Date.now() - uptime() * 1000,
            cores: programs?.cores ?? 1,
            platform: process.platform,
            short: [...(highCpu ? (["cpu"] as const) : []), ...(lowMemory ? (["memory"] as const) : [])],
            totalMemoryKb,
        });
    };

    const stopUsage = async ({ force, sessionId }: { force: boolean; sessionId?: string }): Promise<StopOutcome> => {
        const hasRested = sessionId !== undefined && (await state.acp?.rest(sessionId)) === true;
        // Also after an agent ended: what it started goes with it but for what got away, and the question promised that too.
        const outcome = await stopLeftovers({ leftovers: async () => await usage.leftovers() }, loadProcessStop(), {
            force,
            ...(sessionId !== undefined && { sessionId }),
        });

        return hasRested && outcome === "gone" ? "ended" : outcome;
    };

    options.power?.on("lock-screen", () => usage.setLocked(true));
    options.power?.on("unlock-screen", () => usage.setLocked(false));
    const sleptOrWoke = (): void => {
        usage.slept();
        // A turn that spans a sleep has no length to tell (`turn-clock.ts`).
        noteSleep();
    };

    options.power?.on("suspend", sleptOrWoke);
    options.power?.on("resume", sleptOrWoke);

    /** One turn at a time for each worktree: a start in it and a removal of it never overlap. */
    const worktreeLocks = new WorktreeLocks();

    const requireTransport = (): HostTransport => {
        if (state.transport === undefined) {
            throw new Error(`device execution is unavailable: ${String(state.coreError)}`);
        }

        return state.transport;
    };

    /** The coding-agent handlers drive the local core directly: agents run on this computer only. */
    const requireCore = (): DeviceCore => {
        if (state.core === undefined) {
            throw new Error(`device execution is unavailable: ${String(state.coreError)}`);
        }

        return state.core;
    };

    const send = (target: WebContents | undefined, channel: string, payload?: unknown): void => {
        if (target !== undefined && !target.isDestroyed()) {
            target.send(channel, payload);
        }
    };

    /** The device window while it is open; a dialog without a live window has no parent. */
    const liveLocal = (): BrowserWindowInstance | undefined => {
        if (state.local === undefined || state.local.isDestroyed()) {
            return undefined;
        }

        return state.local;
    };

    /** A native question with Cancel as the default button and the detail shown whole: the files an import will open, or the exact command line a server will run. */
    const askNative = async (question: NativeQuestion): Promise<boolean> => await askOn(liveLocal(), question);

    /** Reads other tools' MCP config files for the page, after the person confirms and ticks here (`mcp-import.ts`). */
    const mcpImports = new McpImport({
        confirm: askNative,
        core: requireCore,
        now: Date.now,
        signal: (open) => {
            if (open) {
                openLocalWindow();
            }

            send(state.local?.webContents, LOCAL_EVENT.mcpImport);
        },
    });

    /** The files of an open thread's folder, for the main window after a ticket, the folder's switch and the person's yes (`host-files/index.ts`). */
    const filesAuditFile = path.join(app.getPath("userData"), "files-view.log");
    const hostFiles = new HostFiles({
        audit: (line) => writeAuditLine(filesAuditFile, (message) => console.error(message), line),
        confirm: askNative,
        core: requireCore,
        now: Date.now,
    });

    /** Command servers in other tools' user-level files, added from this window only (`mcp-commands.ts`): no page channel leads here. */
    const mcpCommands = new McpCommands({ confirm: askNative, core: requireCore });

    /** Model servers on the person's network, registered in this window only (`inference/registry.ts`). */
    const inferenceParts: { host?: InferenceHost } = {};
    const inference = new InferenceServers({
        confirm: askNative,
        file: path.join(app.getPath("userData"), "inference-servers.json"),
        interfaces: networkInterfaces,
        onChange: () => {
            inferenceParts.host?.changed();
            send(state.local?.webContents, INFERENCE_CHANGED);
        },
        vault: systemVault(safeStorage),
    });
    const inferenceLog = new RequestLog(path.join(app.getPath("userData"), "inference-requests.json"));
    const inferenceHost = new InferenceHost({
        links: {
            // This computer's own agents: one on a server over SSH cannot reach a loopback address here.
            agents: () => (JSON.parse(requireCore().acpView()) as AcpView).agents,
            file: path.join(app.getPath("userData"), "agent-links.json"),
            piFolder: path.join(app.getPath("userData"), "pi-link"),
        },
        log: inferenceLog,
        servers: inference,
        siteOrigin: siteOrigin().origin,
    });

    inferenceParts.host = inferenceHost;

    // The door of the last run, for a chat that is sent before anything asks for the servers.
    // eslint-disable-next-line unicorn/prefer-await -- the window does not wait for it
    inferenceHost.sync().catch((error: unknown) => console.warn("[neore-desktop] the inference servers' chat address did not open:", error));
    app.on("will-quit", () => {
        inferenceHost.close();
        inferenceLog.flush();
    });

    /** As the person left it, until the app quits: wide, it shows its list of pages beside the open one (`window/pages.ts`). */
    const localSize = { height: 600, width: 560 };

    const openLocalWindow = (): void => {
        const live = liveLocal();

        if (live !== undefined) {
            if (live.isMinimized()) {
                live.restore();
            }

            live.show();
            live.focus();

            return;
        }

        const win = new BrowserWindow({
            alwaysOnTop: true,
            center: true,
            height: localSize.height,
            minHeight: 420,
            minWidth: 420,
            title: "Neore — this computer",
            webPreferences: {
                contextIsolation: true,
                nodeIntegration: false,
                preload: LOCAL_PRELOAD,
                sandbox: true,
                webSecurity: true,
                webviewTag: false,
            },
            width: localSize.width,
        });

        win.webContents.setWindowOpenHandler(() => {
            return { action: "deny" };
        });
        // Same guards as every other window: a redirect or a webview cannot move the device window off its page.
        win.webContents.on("will-navigate", (event) => event.preventDefault());
        win.webContents.on("will-redirect", (event) => event.preventDefault());
        win.webContents.on("will-attach-webview", (event) => event.preventDefault());
        win.on("resize", () => {
            // Filling the screen is for now, not a size of its own.
            if (win.isMaximized() || win.isFullScreen()) {
                return;
            }

            const [width = localSize.width, height = localSize.height] = win.getSize();

            Object.assign(localSize, { height, width });
        });
        win.on("closed", () => {
            // Closing the window is a "no" to everything it was asking.
            state.local = undefined;
            state.transport?.denyPrompts();
            mcpImports.windowClosed();
            mcpCommands.windowClosed();
        });
        reportLoadFailure(win.loadFile(LOCAL_PAGE), "the device window");
        state.local = win;
    };

    /** The device window's own main frame, loaded from our page and nothing else. */
    const isLocal = (event: IpcMainInvokeEvent): boolean => {
        const win = state.local;

        return (
            win !== undefined &&
            !win.isDestroyed() &&
            event.sender === win.webContents &&
            event.senderFrame !== null &&
            event.senderFrame === win.webContents.mainFrame &&
            event.senderFrame.url === localUrl
        );
    };

    const relay = <Result>(channel: string, handler: (event: IpcMainInvokeEvent, ...args: unknown[]) => Result): void => {
        ipcMain.handle(channel, (event, ...args) => {
            if (!options.isTrusted(event)) {
                throw new Error("device: untrusted sender");
            }

            if (!sites.has(event.sender)) {
                sites.add(event.sender);
                event.sender.once("destroyed", () => sites.delete(event.sender));
            }

            return handler(event, ...args);
        });
    };

    const local = <Result>(channel: string, handler: (...args: unknown[]) => Result): void => {
        ipcMain.handle(channel, (event, ...args) => {
            if (!isLocal(event)) {
                throw new Error("device: not the device window");
            }

            return handler(...args);
        });
    };

    const showPrompt = (prompt: Prompt): void => {
        openLocalWindow();
        send(state.local?.webContents, LOCAL_EVENT.prompt);

        const body = promptSummary(prompt);

        if (Notification.isSupported()) {
            new Notification({ body, title: "Neore is asking for your approval" }).show();
        }
    };

    const showAgentRequest = (agent: string, tool: string): void => {
        openLocalWindow();
        send(state.local?.webContents, LOCAL_EVENT.acp);

        if (Notification.isSupported()) {
            new Notification({ body: `${agent} — ${tool}`, title: "A coding agent is asking for your approval" }).show();
        }
    };

    // A question has no text here: what the agent asked is for the window, and a notification is read by anyone looking at the screen.
    const showAgentQuestion = (agent: string): void => {
        openLocalWindow();
        send(state.local?.webContents, LOCAL_EVENT.acp);

        if (Notification.isSupported()) {
            new Notification({ body: agent, title: "A coding agent has a question for you" }).show();
        }
    };

    /** Why no agent was started in a project, behind "the project's own agent settings". What is said to do is there for each. */
    const NOT_STARTED: Readonly<Record<UnacceptedStanding, string>> = {
        changed: "are not as you last saw them. Choose “Look again” under Coding agents",
        unknown: "could not all be looked at",
        untrusted: "are not trusted yet",
    };

    // A start asked for from elsewhere was refused: only somebody at this computer can trust the project, in the window's list of folders.
    const announceUntrustedProject = (agent: string, folder: string, standing: UnacceptedStanding): void => {
        openLocalWindow();
        send(state.local?.webContents, LOCAL_EVENT.acp);

        if (Notification.isSupported()) {
            new Notification({ body: `${agent} was not started in ${folder}: the project's own agent settings ${NOT_STARTED[standing]}.`, title: "Do you trust this project?" }).show();
        }
    };

    /** An agent begins to work here that nobody at this computer asked for, so the person is told. */
    const announceOriginStart = (origin: OriginCall | undefined, { agentLabel, folderLabel }: { agentLabel: string; folderLabel: string }): void => {
        if (origin !== undefined && Notification.isSupported()) {
            options.notify?.(ORIGINS[origin.kind].words.startedBy(origin), `${agentLabel} works in ${folderLabel}. What it asks is answered in the device window only.`, openLocalWindow);
        }
    };

    /** A panel's answer. One that failed answers too: the call ends now, instead of when the core gives up waiting. */
    const answerOf = async <T>(answer: Promise<T>): Promise<T | { error: string }> => {
        try {
            return await answer;
        } catch (error) {
            console.error(`[device] a panel could not answer the core: ${(error as Error).message}`);

            return { error: "The panel could not answer." };
        }
    };

    /** What the core asks the browser panel about an agent's call. A core that gets no answer refuses the call by itself. */
    const answerBrowser = async (request: BrowserQuestion): Promise<void> => {
        const answer = options.browser === undefined ? { error: "This computer has no browser panel." } : await answerOf(options.browser.agent(request));

        if (answer !== undefined) {
            state.core?.panelAnswer(request.id, JSON.stringify(answer));
        }
    };

    /** The same for the simulators of this computer. */
    const answerSimulator = async (request: SimulatorQuestion): Promise<void> => {
        const answer = options.simulators === undefined ? { error: "This computer has no simulator window." } : await answerOf(options.simulators.agent(request));

        if (answer !== undefined) {
            state.core?.panelAnswer(request.id, JSON.stringify(answer));
        }
    };

    /** Empties the browser panel's profiles. Answers what the person has to be told, and never throws: the pairing is over whatever comes of it. */
    const clearPanel = async (): Promise<string | undefined> => {
        try {
            await options.browser?.forgetPairing(requireTransport().status().deviceId ?? null);

            return undefined;
        } catch (error) {
            return (error as Error).message;
        }
    };

    /**
     * Another pairing is in force, or none: the agents of the account before have no more business in the browser panel or the simulators, and what its
     * browser is signed in to does not stay for the next account. `false` when the pairing is still the one they belong to.
     */
    const endAgentsOfOldPairing = (): boolean => {
        const epoch = state.core?.pairingEpoch();

        if (epoch === state.panelEpoch) {
            return false;
        }

        state.panelEpoch = epoch;
        state.panelCleared = clearPanel();
        options.simulators?.forgetAgents();

        return true;
    };

    /**
     * The settings file could not be read, so "not paired" and every empty list are not the person's: nothing may be deleted, forgotten or
     * given up for them.
     */
    const areSettingsUnread = (): boolean => requireTransport().settingsGet().settingsUnread;

    /** Whether the account removed the pairing that stands now. */
    const isPairingRemoved = (): boolean => removed.has(requireTransport().status().deviceId ?? "");

    /** The same, for what would start work here: `unknown` when the list of removals is lost. */
    const standing = (): boolean | "unknown" => removed.standing(requireTransport().status().deviceId ?? "");

    /** An unpair or another pairing is the person's own answer to a removal, and so is a server they removed here. */
    const forgetUnpairedRemovals = (): void => {
        if (areSettingsUnread()) {
            return;
        }

        const { deviceId } = requireTransport().status();

        removed.retain([...deviceId ? [deviceId] : [], ...requireTransport().settingsGet().hosts.map((host) => host.deviceId)]);
    };

    const onEvent = (event: CoreEvent): void => {
        switch (event.type) {
            case "acpPermission": {
                showAgentRequest(event.agent, event.tool);
                break;
            }
            case "acpPermissionsChanged": {
                // A remote answer took a request out of the queue: the window reads the list again.
                send(state.local?.webContents, LOCAL_EVENT.acp);
                break;
            }
            case "acpQuestion": {
                showAgentQuestion(event.agent);
                break;
            }
            case "acpQuestionsChanged": {
                // An answer from the web, a cancel or an expiry took a question out of the queue: the window reads the list again.
                send(state.local?.webContents, LOCAL_EVENT.acp);
                break;
            }
            case "browser": {
                void answerBrowser(event.request);
                break;
            }
            case "changed": {
                // A review waiting for ticks ends with the switch or the pairing it was opened under.
                mcpImports.settingsChanged();
                endAgentsOfOldPairing();
                forgetUnpairedRemovals();

                for (const site of sites) {
                    send(site, DEVICE_CHANNEL.changed);
                }

                send(state.local?.webContents, LOCAL_EVENT.changed);

                break;
            }
            case "hostAgent":
            case "hostAgentEnded": {
                // Output of a coding agent on a server, for the process that stands for it (`acp/remote-process.ts`).
                state.remote?.dispatch(event);
                break;
            }
            case "progress": {
                // The signed report; the page forwards it to the backend, which verifies it.
                for (const site of sites) {
                    send(site, DEVICE_CHANNEL.progress, { callId: event.callId, deviceId: event.deviceId, payload: event.payload, signature: event.signature });
                }

                break;
            }
            case "prompt": {
                showPrompt(event.prompt);
                break;
            }
            case "simulator": {
                void answerSimulator(event.request);
                break;
            }
            default: {
                break;
            }
        }
    };

    /**
     * The account removed this computer, which the backend proved (`HostPoster`): every coding agent of the pairing ends, with what it runs, and so do the
     * clones, the commits, the shell jobs and a sign-in another device started. Nothing of the person's is deleted and the pairing stays until they unpair
     * here: a removal from afar must not clear this computer. Servers are removed with it on the web: none starts an agent from now on, and the poster of one
     * that runs some learns it by itself.
     */
    const endRemovedPairing = async (): Promise<void> => {
        cloneRuns.abortAll();
        fetchRuns.abortAll();
        state.signIn?.cancelRemote();
        send(state.local?.webContents, LOCAL_EVENT.changed);

        const ended = await Promise.allSettled([state.acp?.closeAll(), requireCore().stopShellJobs()]);

        for (const result of ended) {
            if (result.status === "rejected") {
                console.error(`[acp-host] not everything of a removed pairing could be stopped: ${(result.reason as Error).message}`);
            }
        }
    };

    /**
     * The account removed `deviceId`: this computer, as it is paired now or was before. What its coding agents used went with it on the backend, so nothing is
     * owed for that and nothing more is told, and the pairing that stands ends as above.
     */
    const noteRemoval = (deviceId: string): void => {
        try {
            requireCore().agentUsageSettled(deviceId, null, true);
        } catch (error) {
            // Not saved: the next answer to a deletion says it again, and nothing is told of a removed computer.
            console.error(`[neore-desktop] the switch for what coding agents used could not be turned off: ${(error as Error).message}`);
        }

        agentUsage?.changed();

        if (deviceId === requireTransport().status().deviceId && !removed.has(deviceId)) {
            removed.add(deviceId);
            void endRemovedPairing();
        }
    };

    /** The settings as the window shows them, with what only this process knows: which pairings the account has removed. */
    const settingsView = (): SettingsView => {
        const view = requireTransport().settingsGet();
        const isRemoved = isPairingRemoved();

        return {
            ...view,
            hosts: view.hosts.map((host) => isRemoved || removed.has(host.deviceId) ? { ...host, isRemoved: true } : host),
            keyTurns: originWork("api_key").length,
            ...isRemoved && { isRemoved: true },
            canGoOnWithout: canGoOnWithout(),
            storageNote: [view.storageNote, lostNote()].filter(Boolean).join(" ") || null,
        };
    };

    /** Saves what the agents do on the backend, from here and not from the page. Without a pairing it posts nothing. */
    const requireHost = (core: DeviceCore): HostPoster => {
        state.host ??= new HostPoster({
            // The turn may be running, queued in the session, or still held for a session that is opening.
            cancelTurn: (sessionId, turnId, isStop) => {
                state.acp?.cancelTurn(sessionId, turnId);
                state.early?.cancel(sessionId, turnId);

                // A Stop whose own command never came (it was refused, or expired) ends the setup script too. The backend does not call the reaper's
                // end a Stop, nor one in a sub-agent's thread, whose queued prompts stay.
                // A message still waiting was sent after that Stop: its agent is wanted.
                if (isStop && state.early?.holds(sessionId) !== true) {
                    state.setup?.stop(sessionId, turnId);
                }
            },
            deviceId: () => (JSON.parse(core.status()) as { deviceId: string | null }).deviceId ?? undefined,
            endpoint: new URL("hosts/ingest", backendOrigin()),
            log: (message) => console.error(message),
            media: {
                endpoint: new URL("hosts/uploads", backendOrigin()),
                // The folder's path stays here: the session knows its agent and its folder's id, and the core
                // checks that pair against the approvals before it opens anything.
                read: async (agentKey, folderId, reference, worktreeId) => {
                    // The folder the session works in, its worktree's when it has one, as the core says; it checks the pair again when it reads.
                    try {
                        return await core.acpReadMedia(agentKey, core.acpSessionRoot(agentKey, folderId, worktreeId), reference);
                    } catch {
                        return { kind: "", mime: "", name: "", size: 0, status: "refused" };
                    }
                },
                sign: (payload) => core.signUpload(payload),
            },
            removal: {
                holds: (deviceId, payload, signature) => core.removalNoticeHolds(deviceId, payload, signature),
                onRemoved: noteRemoval,
                removed,
            },
            sessionOver: async (sessionId) => await state.acp?.closeIdle(sessionId),
            sign: (payload) => core.signTurn(payload),
            stateFile: path.join(app.getPath("userData"), "acp-host-turns.json"),
        });

        return state.host;
    };

    /** What sharing a preview needs of this computer (`acp/preview/share.ts`): the person's yes, the core's signature, and a way out to the relay. */
    const shareThrough = (core: DeviceCore, domain: string): NonNullable<ConstructorParameters<typeof AcpManager>[0]["previewShare"]> => {
        return {
            confirm: async (port) =>
                await askNative({
                    accept: "Share",
                    detail: `You, signed in to Neore on another device, can click, type and send forms in this page for up to 60 minutes. It can change data through the server on port ${String(port)}. What passes goes through Neore's relay, which does not store it.\n\nNobody else gets in. You can stop it here or on the other device at any time.`,
                    message: `Share the server on port ${String(port)} with your other devices?`,
                }),
            connect: (url, ticket) =>
                new WebSocket(url, { allowSynchronousEvents: false, followRedirects: false, handshakeTimeout: 15_000, headers: { Authorization: `Bearer ${ticket}` }, maxPayload: 256 * 1024, perMessageDeflate: false }),
            domain,
            isDirectOn: () => options.directPreviews?.get() === true,
            post: async (claims) => {
                const { deviceId } = JSON.parse(core.status()) as { deviceId: string | null };

                if (deviceId === null) {
                    throw new Error("not paired");
                }

                const payload = JSON.stringify({ ...claims, deviceId, issuedAt: Date.now(), kind: "preview", v: 1 });
                const response = await postSigned({ sign: (text) => core.signPreview(text) }, new URL("hosts/preview", backendOrigin()), payload, PREVIEW_POST_MS);
                // eslint-disable-next-line unicorn/prefer-await -- a refusal without a body is still a refusal
                const body: unknown = await response.json().catch(() => null);

                return { body, status: response.status };
            },
        };
    };

    /**
     * This computer's gateway tokens (`gateway-token.ts`): the revokes a run left owed are sent as soon as the computer is paired. None for a build with no
     * gateway address. The requests are signed by the core like a turn post.
     */
    const requireGateway = (core: DeviceCore): GatewayTokens | undefined => {
        if (gatewayUrl === undefined) {
            return undefined;
        }

        const requests = gatewayRequests({
            deviceId: () => (JSON.parse(core.status()) as { deviceId: string | null }).deviceId ?? undefined,
            endpoint: new URL("hosts/ingest", backendOrigin()),
            log: (message) => console.error(message),
            sign: (payload) => core.signTurn(payload),
        });

        state.gateway ??= new GatewayTokens({
            log: (message) => console.error(message),
            requests,
            stateFile: path.join(app.getPath("userData"), "acp-gateway-owed.json"),
            url: gatewayUrl,
        });

        return state.gateway;
    };

    try {
        const created = createLocalTransport(app.getPath("userData"), onEvent, hostBundleDirectory());

        state.transport = created;
        state.core = created.core;
        state.panelEpoch = created.core.pairingEpoch();
    } catch (error) {
        // Register the handlers anyway: they reject with the reason, and the shell keeps running.
        state.coreError = error;
        console.error("[neore-desktop] device execution unavailable", error);
    }

    // "None" would sign the profiles out.
    if (state.core !== undefined && !areSettingsUnread()) {
        options.browser?.ownedBy(requireTransport().status().deviceId ?? null);
    }

    if (state.core !== undefined) {
        const { core } = state;
        const progress = bySource((source) => new Progress(path.join(app.getPath("userData"), progressFileOf(source))));

        agentUsage = new AgentUsageSender({
            backend: backendOrigin(),
            core,
            isRemoved: () => standing() !== false,
            log: (message) => console.error(message),
            onChange: () => send(state.local?.webContents, LOCAL_EVENT.agentUsage),
            onRemoved: noteRemoval,
            prices: async () => await options.agentPrices?.list(),
            progress,
            sessions: () => agentSessionIds.list(),
        });
        agentUsage.start();
        options.onUsageWindow?.(new AgentUsageWindow({
            agents: () => (JSON.parse(core.acpView()) as AcpView).agents,
            core,
            isRemoved: () => standing() !== false,
            prices: async () => await options.agentPrices?.list(),
            quotas: () => options.quotas?.list() ?? [],
        }));
    }

    // The run before may have left revokes owed (a quit, an offline end): they are read now and sent as soon as the computer is paired.
    if (state.core !== undefined) {
        requireGateway(state.core);
    }

    // The shell's own view of its folders, for `open-folder.ts`: read at call time, so a consent given later counts. Never sent to a page.
    if (state.core !== undefined) {
        const { core } = state;

        options.onFolders?.({
            consents: () => (JSON.parse(core.acpView()) as AcpView).consents,
            ownDeviceId: () => (JSON.parse(core.status()) as { deviceId: string | null }).deviceId,
            servers: {
                hosts: () => (JSON.parse(core.settingsGet()) as SettingsView).hosts,
                sshHosts: () => readSshConfig(),
                username: () => userInfo().username,
            },
            shared: () => {
                const { consents } = JSON.parse(core.acpView()) as AcpView;

                // A coding agent writes in its folder, and in the worktrees beside it.
                return [
                    ...(JSON.parse(core.settingsGet()) as SettingsView).roots,
                    ...consents.flatMap(({ folderPath }) => [folderPath, `${folderPath}.neore-worktrees`]),
                ];
            },
            simulatorTools: () => (JSON.parse(core.settingsGet()) as SettingsView).simulatorTools,
        });
    }

    /** The id and label of the folder the user approved for this agent, never its path. */
    const approvedFolder = (
        core: DeviceCore,
        agentKey: string,
        folder: string,
    ): { folderId: string; folderLabel: string; worktreeBranch?: string; worktreeId?: string } | undefined => {
        // The approved folder, or the worktree of one: a worktree session is the approved folder's thread, so it carries the folder's id.
        const covering = coveringFor(JSON.parse(core.acpView()) as AcpView, agentKey, folder);

        return covering === undefined
            ? undefined
            : {
                  folderId: covering.consent.folderId,
                  folderLabel: covering.consent.folderLabel,
                  ...(covering.worktree !== undefined && { worktreeBranch: covering.worktree.branch, worktreeId: covering.worktree.id }),
              };
    };

    /** Working on with the lid closed, when the person switched that on: it hears of the turns from the sleep lock. */
    const lidAwake = createLidAwake({
        dataDirectory: app.getPath("userData"),
        log: (message) => console.error(message),
        onChange: () => send(state.local?.webContents, LOCAL_EVENT.lidAwake),
        power: options.power,
    });
    /** One sleep lock for every manager on this computer and its servers: a turn anywhere keeps the computer awake. */
    const sleepLock = createSleepLock(
        powerSaveBlocker,
        "prevent-app-suspension",
        (message) => console.error(message),
        (running) => lidAwake.report(running),
    );

    /** Switches a folder's checkpoints off after what is kept went over its size budget with nothing older left to drop: switching off needs no pairing epoch. Never throws. */
    const switchCheckpointsOff = (folderId: string): void => {
        try {
            requireTransport().settingsUpdate(JSON.stringify({ folderFeatures: { checkpoints: false, folderId } }));
        } catch (error) {
            console.error(`[checkpoints] the folder's switch could not be turned off: ${error instanceof Error ? error.message : "unknown"}`);
        }
    };

    /** The one recorder of this computer's folders: every session and every restore of a root go through its lock. */
    const requireCheckpoints = (): Checkpoints => {
        const core = requireCore();
        const view = (): AcpView => JSON.parse(core.acpView()) as AcpView;

        state.checkpoints ??= new Checkpoints({
            dataDirectory: app.getPath("userData"),
            enabled: (folderId) => view().folderFeatures?.[folderId]?.checkpoints === true,
            hold: (root) => state.acp?.holdHooks(root) ?? (() => {}),
            isGone: async (root) => await isWorktreeGone(view(), root),
            // As `beginRun` judges a commit.
            isWithdrawn: () => unpairing || standing() !== false,
            locks: worktreeLocks,
            log: (line) => console.error(line),
            onOverBudget: switchCheckpointsOff,
            // A commit of the root is under way (it stages and reads the same files) as well as a session's turn.
            rootBusy: (root) => state.acp?.rootBusy(root) === true || cloneRuns.isRunningIn(root.path),
            shared: () => view().consents.map((consent) => consent.folderPath),
            writerFor: (root) => coreWriter(core, root),
        });

        return state.checkpoints;
    };

    /** Which hooks file the person approved for which agent in which folder: the manager's hook runners and a move's note about them read the same list. */
    const requireHookApprovals = (): HookApprovals => {
        state.hookApprovals ??= new HookApprovals(path.join(app.getPath("userData"), "acp-hook-approvals.json"));

        return state.hookApprovals;
    };

    /** The person's MCP servers for the coding agents of this computer. The requests are signed by the core like a turn post. */
    const connectedServers = (core: DeviceCore): ConnectedServers =>
        new ConnectedServers({
            appVersion: app.getVersion(),
            bridgeProgram: async () => await core.mcpBridgeProgram(),
            deviceId: () => (JSON.parse(core.status()) as { deviceId: string | null }).deviceId ?? undefined,
            directory: path.join(app.getPath("userData"), "acp-mcp"),
            endpoint: new URL("hosts/mcp", backendOrigin()),
            log: (message) => console.error(message),
            sign: (payload) => core.signTurn(payload),
        });

    /** The threads somebody wrote in while that could not be written down: their worktrees stay while the app runs. */
    const takenUnwritten = new Set<string>();

    /** Notes on the worktree made for a run what became of the run. A note that cannot be written costs neither the message nor the run anything. */
    const noteRun = (threadId: string, event: RunEvent): void => {
        try {
            requireCore().acpWorktreeRun(threadId, event);
        } catch (error) {
            if (event === "taken") {
                takenUnwritten.add(threadId);
            }

            console.error(`[neore-desktop] what became of a run could not be noted: ${(error as Error).message}`);
        }
    };

    const requireAcp = (): AcpManager => {
        const core = requireCore();

        const host = requireHost(core);

        const gatewayTokens = requireGateway(core);

        // The core decides what may start: it refuses an unregistered agent and a folder that is not allowed.
        const spawnMarked = agentSpawner(loadAgentRuns(), agentScopes.current);

        state.acp ??= new AcpManager({
            appVersion: app.getVersion(),
            checkpoints: requireCheckpoints(),
            connectedServers: connectedServers(core),
            endQuietRun: async (isFull) => await quietRuns.makeRoom(isFull),
            freePlaces: async () => await host.checkSessions(),
            gate: coreGate(core),
            ...gatewayTokens !== undefined && { gateway: gatewayTokens },
            estimateCost: async (source, turns) => await options.estimates?.add(source, turns),
            hooks: { approvals: requireHookApprovals() },
            hostInfo: (agentKey, folder) => approvedFolder(core, agentKey, folder),
            isRemoved: standing,
            links: inferenceHost.links,
            log: (message) => console.error(message),
            observer: host,
            onAgentSession: (nativeSessionId) => {
                try {
                    agentSessionIds.record(nativeSessionId);
                } catch (error) {
                    // It costs this session its mark on the usage page, never the session.
                    console.error(`[neore-desktop] a session could not be listed for the usage page: ${(error as Error).message}`);
                }
            },
            onChange: () => {
                send(state.local?.webContents, LOCAL_EVENT.acp);
                sessionsChanged();
            },
            onQuota: (source, pools) => options.quotas?.note(source, pools),
            onRun: noteRun,
            onSavedSession: (nativeSessionId) => requireSavedSessions().record(HERE, nativeSessionId),
            openPreviewWindow,
            originSessionOpened: (nativeSessionId, { byOrigin, from, isFork }) => core.originSessionOpened(nativeSessionId, byOrigin, from, isFork),
            originSessionStarted: (nativeSessionId) => core.originSessionStarted(nativeSessionId),
            ...previewRelay !== undefined && { previewShare: shareThrough(core, previewRelay) },
            beforeUnwatched: async (sessionId, folder) => await runRules.lookAt(sessionId, null, folder),
            openSessions: { closed: (sessionId) => core.acpSessionClosed(sessionId), opened: (sessionId) => core.acpSessionOpened(sessionId) },
            // Off the main thread: the plan hashes an installed npm agent's files before it answers.
            // The token is the core's to place: on the first stdin line, in the plan's `secrets` for masking, never in the environment.
            plan: async (agentKey, folder, gateway) => (await spawnPlanWith(core, agentKey, folder, gateway)) as SpawnPlan,
            projectAlone: async (agentKey, folder) => (JSON.parse(await core.acpProjectAloneAsync(agentKey, folder)) as ProjectAlone | null) ?? undefined,
            projectStanding: standingOf,
            questions: coreQuestionGate(core),
            registered: (agentKey) => (JSON.parse(core.acpView()) as AcpView).agents.find((agent) => agent.key === agentKey),
            sleepLock,
            // Only what this process starts may use the `sudo` password the person let its chat keep, and it goes with the process. What an
            // agent detached ends with it.
            spawn: withSudoSession(spawnMarked, core),
            // Run by the core in the shell sandbox, after a once-only prompt in this computer's window.
            terminals: coreTerminals(core),
        });

        return state.acp;
    };

    if (state.core !== undefined && options.quotas !== undefined) {
        state.resets = new CodexResets({
            agents: requireAcp,
            appVersion: app.getVersion(),
            file: path.join(app.getPath("userData"), RESETS_FILE),
            quotas: options.quotas,
            registered: () => (JSON.parse(requireCore().acpView()) as AcpView).agents,
        });
        options.onResets?.(state.resets);
    }

    /** Imports an agent's saved sessions: the agent is started in an approved folder, and the transcript goes to the backend from here. */
    const requireImporter = (): AcpImporter => {
        const core = requireCore();

        state.importer ??= new AcpImporter({
            agentLabel: (agentKey) => (JSON.parse(core.acpView()) as AcpView).agents.find((agent) => agent.key === agentKey)?.label,
            agents: requireAcp(),
            hostInfo: (agentKey, folder) => approvedFolder(core, agentKey, folder),
            io: requireHost(core).importIo(),
        });

        return state.importer;
    };

    /** Why a call that nobody typed may not run any more: its origin's switch is off or another one, or an unpair has begun. */
    const originRefusalNow = ({ callId, ...origin }: OriginCall, { agentKey, folder }: OriginPlace): OriginRefusal | undefined => {
        const reason = unpairing ? ORIGINS[origin.kind].off : requireCore().originRefusal(JSON.stringify(origin), callId, agentKey, folder);

        // A word this app does not know refuses here too.
        return reason === null ? undefined : originRefusalOf(reason) ?? ORIGINS[origin.kind].off;
    };

    /** What the project an agent works in is beside what the person accepted of it. */
    const standingOf = async (agentKey: string, folder: string): Promise<ProjectStanding> =>
        await projectStanding(requireCore().acpProjectStandingAsync(agentKey, folder), console.error);

    const runRules = new RunRulesOfCore(requireCore, (message) => {
        console.error(`[neore-desktop] ${message}`);
    });

    /** The programs of agents that work on a run nobody is there for, by their session. */
    const runPrograms = new RunPrograms(programs?.table);

    /** The person's rules for a run, and what runs of its agent before it begins. */
    const runRulesOf = (sessionId: string, origin: OriginCall): RunRules | undefined => {
        const rules = runRules.of(sessionId, origin);

        return (
            rules && {
                ...rules,
                prepare: async (folder) => {
                    await rules.prepare(folder);
                    await runPrograms.note(sessionId, state.acp?.pidsOf(sessionId) ?? []);
                },
            }
        );
    };

    const quietRuns = new QuietRuns({
        log: (message) => console.error(message),
        programs: runPrograms,
        rest: async (run) => (await state.acp?.restQuiet(run)) === true,
        runs: () => state.acp?.quietRuns() ?? [],
    });

    /** Such a prompt as its session judges it once more, right before the agent gets it. */
    const originPromptOf = (sessionId: string, origin: OriginCall): OriginPrompt => {
        return {
            kind: origin.kind,
            leaves: (nativeSessionId, { agentKey, agentName, folder, isFirst }) => {
                const { callId, ...signed } = origin;
                const reason = requireCore().originPromptLeaves(JSON.stringify(signed), { agentKey, agentName, callId, folder, isFirst, nativeSessionId, sessionId });

                // A word this app does not know keeps the prompt here too.
                return reason === null ? undefined : originRefusalOf(reason) ?? "not_recorded";
            },
            name: origin.name,
            project: async ({ agentKey, folder }) => await standingOf(agentKey, folder),
            refusal: (place) => originRefusalNow(origin, place),
            rules: runRulesOf(sessionId, origin),
            ...origin.source !== undefined && { source: origin.source },
        };
    };

    /** The starts under way that nobody typed, by the session each is to open, and whether the person called it off. */
    const originStarts = new Map<string, OriginPlace & { isCalledOff: boolean; kind: OriginKind }>();

    /** Every turn of this kind of origin that runs, is queued or waits for its session on this computer. */
    const originTurns = (kind: OriginKind): { sessionId: string; turnId: string }[] => [...state.acp?.originTurns(kind) ?? [], ...state.early?.originTurns(kind) ?? []];

    /** The sessions that runs with text of others were to open. Such a run always has a chat of its own. */
    const othersSessions = new Set<string>();

    /** Refuses one more where as many as may be are under way: an agent here can hold an API key itself, and start more agents with it. */
    const refuseTurnsFull = (origin: OriginCall | undefined, sessionId: string): void => {
        if (origin === undefined) {
            return;
        }

        // What an agent goes on with by itself counts too, but not against a prompt for that very session, which takes it over.
        const ownTurns = (state.acp?.originOwnTurns(origin.kind) ?? []).filter((turn) => turn.sessionId !== sessionId);
        const turns = [...originTurns(origin.kind), ...ownTurns];
        const isOthersFull = (): boolean => {
            const busy = new Set([...turns.map((turn) => turn.sessionId), ...originStarts.keys()].filter((id) => id !== sessionId && othersSessions.has(id)));

            return busy.size >= MAX_OTHERS_TURNS;
        };

        if (turns.length >= ORIGINS[origin.kind].maxTurns || (bringsOthersText(origin) && isOthersFull())) {
            throw new Error(ORIGINS[origin.kind].full);
        }
    };

    /** What the person can end of it: those turns, what an agent goes on with by itself after one, and a start that has no message here yet. */
    const originWork = (kind: OriginKind, isMeant: (sessionId: string) => boolean = () => true): { sessionId: string; turnId?: string }[] => {
        const turns = [...state.acp?.originOwnTurns(kind) ?? [], ...originTurns(kind)];
        const starts = [...originStarts].filter(([sessionId, start]) => start.kind === kind && !start.isCalledOff && turns.every((turn) => turn.sessionId !== sessionId));

        return [
            ...turns,
            ...starts.map(([sessionId]) => {
                return { sessionId };
            }),
        ].filter(({ sessionId }) => isMeant(sessionId));
    };

    /** Tells the sessions of one agent in one approved folder, its worktrees included. */
    const sessionsOf = (agentKey: string, folderId: string): ((sessionId: string) => boolean) => {
        const view = JSON.parse(requireCore().acpView()) as AcpView;
        const sessions = new Map(state.acp?.summaries().map((session) => [session.id, session]));

        return (sessionId) => {
            const session = originStarts.get(sessionId) ?? sessions.get(sessionId);

            return session?.agentKey === agentKey && coveringFor(view, agentKey, session.folder)?.consent.folderId === folderId;
        };
    };

    /** Stops it all. What the person typed behind a turn stays queued, and runs next; a start that another's message waits for goes on. */
    const stopOriginWork = (kind: OriginKind, isMeant: (sessionId: string) => boolean = () => true): number => {
        const work = originWork(kind, isMeant);

        for (const { sessionId, turnId } of work) {
            if (turnId === undefined) {
                continue;
            }

            state.acp?.cancelTurn(sessionId, turnId, { keepQueue: true });
            state.early?.cancel(sessionId, turnId);
        }

        for (const [sessionId, start] of originStarts) {
            if (start.kind !== kind || !isMeant(sessionId) || state.early?.holdsOther(sessionId, kind) === true) {
                continue;
            }

            start.isCalledOff = true;
            // Ends its setup script too, or keeps it from starting.
            state.setup?.stop(sessionId);
        }

        return work.length;
    };

    /** Messages that arrived before their session opened (`acp/early-sends.ts`). */
    const requireEarly = (): EarlySends => {
        const core = requireCore();

        state.early ??= new EarlySends({
            contextAllowed: () => contextAllowed(undefined),
            finished: async (callId, strict) => await state.commands?.finished(callId, strict),
            guidanceEpoch: () => core.guidanceEpoch(undefined),
            isLost: (sessionId) => requireHost(core).isLost(sessionId),
            log: (message) => console.error(message),
            observer: requireHost(core),
            send: (sessionId, text, { asWritten, context, holdToAsking, keepStanding, keyWords, origin, turnId }) => {
                requireAcp().send(sessionId, text, { asWritten, context, holdToAsking, keepStanding, keyWords, origin: origin && originPromptOf(sessionId, origin), turnId });
            },
            statusOf: (sessionId) => state.acp?.statusOf(sessionId),
        });

        return state.early;
    };

    /** The coding agents on the servers this computer speaks for: one runtime each (`acp/servers.ts`). */
    const requireServers = (): ServerAgents => {
        const core = requireCore();

        state.remote ??= new RemoteAgents(core);
        state.servers ??= new ServerAgents({
            appVersion: app.getVersion(),
            backendOrigin: () => new URL(backendOrigin()),
            contextAllowed: (deviceId) => contextAllowed(deviceId),
            core,
            finished: async (callId, strict) => await state.commands?.finished(callId, strict),
            gate: coreGate(core),
            ...gatewayUrl !== undefined && { gatewayUrl },
            estimateCost: async (source, turns) => await options.estimates?.add(source, turns),
            guidanceEpoch: (deviceId) => core.guidanceEpoch(deviceId),
            isComputerRemoved: standing,
            log: (message) => console.error(message),
            onChange: () => send(state.local?.webContents, LOCAL_EVENT.acp),
            onQuota: (source, pools) => options.quotas?.note(source, pools),
            onRemoved: () => send(state.local?.webContents, LOCAL_EVENT.changed),
            onSavedSession: (deviceId, nativeSessionId) => requireSavedSessions().record(deviceId, nativeSessionId),
            questions: coreQuestionGate(core),
            remote: state.remote,
            removed,
            servers: () =>
                (JSON.parse(core.settingsGet()) as SettingsView).hosts.map((host) => {
                    return { acpAgents: host.acpAgents, acpConsents: host.acpConsents, acpTrustedProjects: host.acpTrustedProjects, deviceId: host.deviceId, name: host.name };
                }),
            settleRevocations: async () => await state.commands?.settleRevocations(),
            sleepLock,
            userData: app.getPath("userData"),
        });

        return state.servers;
    };

    /** The poster that saves a turn on the backend: the server's own for a server's device, this computer's otherwise. */
    const posterFor = (deviceId: string | undefined): HostPoster => {
        const servers = requireServers();

        return deviceId !== undefined && servers.isServer(deviceId) ? servers.posterForEnd(deviceId) : requireHost(requireCore());
    };

    /**
     * The poster that ends a held turn, or none when its server's runtime has already ended. The receipt replay calls the
     * callbacks that end held turns one after another: a throw here would stop it, so the missing poster is logged instead and
     * the receipt still completes.
     */
    const posterOfHeld = (deviceId: string | undefined): HostPoster | undefined => {
        try {
            return posterFor(deviceId);
        } catch (error) {
            console.error(`[acp-host] a held turn could not be ended: ${error instanceof Error ? error.message : String(error)}`);

            return undefined;
        }
    };

    const fetchScratch = (): string => path.join(app.getPath("userData"), "worktree-fetch");
    /** Loaded at its use, so a missing addon is a fetch that failed and nothing worse. */
    const receiveInto = async (request: string): Promise<boolean> => await loadGitReceive()(request);
    /** Those that go on when no start waits for them any more. Apart from the clones: a quit does not ask about one, and no work in the folder waits for it. */
    const fetchRuns = new CloneRuns();
    /** The fetches of the branch new worktrees start from (`acp/base/`). */
    const baseFetches = new BaseFetches(async (request, stop) => {
        const id = randomUUID();
        const signal = AbortSignal.any([stop, fetchRuns.begin(id, request.folderPath)]);

        try {
            return await fetchBase(request, { scratch: fetchScratch(), store: receiveInto }, signal);
        } finally {
            fetchRuns.end(id);
        }
    });

    /** Fetches the work of another computer for a start that names some (`acp/handoff/receive.ts`). */
    const receiveWork = async (folderPath: string, handoff: StartHandoff): Promise<Fetched> =>
        await receiveHandoff({ folderPath, handoff }, { key: async () => await requireRepoKeys().key(), scratch: handoffScratch(), store: receiveInto });

    /**
     * Opens the session the backend asked for; the command's receipt stays open until it has opened or failed, and the messages held for it follow.
     * A start that asks for a worktree runs in it and nowhere else: when none can be found or made the agent is not started.
     */
    const startRequestedSession = async (
        command: Extract<AcpCommand, { kind: "start" }>,
        call: AppliedCall,
        server?: ServerRuntime,
    ): Promise<void> => {
        // By the pairing's own epoch, not the guidance one: the account-guidance switch moves that too, and calls no start off.
        const isStillPaired = (): boolean => state.core?.pairingEpoch() === call.pairingEpoch;
        const assertPaired = (): void => {
            if (unpairing || !isStillPaired()) {
                throw new StartCalledOff();
            }
        };

        const { origin } = call;
        // Called off, or its switch is off since: an agent would wait for a message that is refused. Not one that a message of the person's, or of another kind of origin, waits for.
        const overReason = (): StartCalledOff | undefined => {
            if (origin === undefined || state.early?.holdsOther(command.sessionId, origin.kind) === true) {
                return undefined;
            }

            if (originStarts.get(command.sessionId)?.isCalledOff === true) {
                return new StartCalledOff();
            }

            const refusal = originRefusalNow(origin, { agentKey: command.agentKey, folder: command.folderPath });

            return refusal && new StartCalledOff({ kind: origin.kind, refusal });
        };

        if (origin !== undefined) {
            originStarts.set(command.sessionId, { agentKey: command.agentKey, folder: command.folderPath, isCalledOff: false, kind: origin.kind });

            if (bringsOthersText(origin)) {
                othersSessions.add(command.sessionId);
            }
        }

        await runRequestedStart(command, {
            agentSignedOut: (sessionId) => {
                // A server's own start is not reported this way (its session row is the server's); the chat there keeps the agent's words.
                if (server === undefined) {
                    // Never throws, and nothing waits for it.
                    void requireHost(requireCore()).agentSignedOut(sessionId);
                }
            },
            // An unpair or another pairing since the call was judged (pairing the same computer again keeps its servers), or a Stop while a start in
            // a worktree was under way. Not a removal: the manager refuses that with a reason of its own.
            assertStillWanted: (start) => {
                assertPaired();

                const over = state.setup?.wasStopped(start.sessionId) === true ? new StartCalledOff() : overReason();

                if (over !== undefined) {
                    throw over;
                }
            },
            early: () => server?.early ?? requireEarly(),
            finished: async () => await state.commands?.finished(call.callId),
            // The repository's folder is held while a worktree is found or made: the container is shared, and the removal of the last worktree takes it away.
            // Not while anything is fetched: the work of another computer can take minutes, and starts at the same time share the fetch of their branch.
            folderOf: async (start, onNewCheckout) => {
                if (server !== undefined || start.worktree === undefined) {
                    return await startFolderOf(start, requireCore(), { onServer: server !== undefined });
                }

                const work = await fetchWork(start, requireCore(), receiveWork);
                const baseFetch = await fetchNewBase(
                    start,
                    requireCore(),
                    async (request) => await requireSetup().before(start.sessionId, async (signal) => await baseFetches.run(request, signal)),
                );

                return await worktreeLocks.run(
                    folderKey(start.folderId),
                    async () => {
                        // Before a checkout and its branch are made. Not a Stop: a message sent since may want the start again, which is asked after it.
                        assertPaired();

                        const isUnattended = call.origin?.kind === "unattended" && call.origin.startsChat;

                        if (!isUnattended) {
                            noteRun(start.threadId, "taken");
                        }

                        return await startFolderOf(start, requireCore(), {
                            bringsOthersText: call.origin !== undefined && bringsOthersText(call.origin),
                            isUnattended,
                            onNewCheckout,
                            // For the chat alone: an agent told of it would go and fetch, with whatever that asks the person.
                            onStartNote: (note) => requireAcp().tellThread(start.threadId, note, { isForAgent: false }),
                            ...(baseFetch !== undefined && { baseFetch }),
                            ...(work !== undefined && { work }),
                        });
                    },
                );
            },
            // The saved history this start loads or forks may hold guidance an earlier process was sent, when the switch is on.
            guidanceMayBeHeld: contextAllowed(call.deviceId),
            log: (message, error) => console.error(message, (error as Error).message),
            manager: () => server?.acp ?? requireAcp(),
            poster: () => server?.poster ?? requireHost(requireCore()),
            startedByOrigin: call.origin?.startsChat === true,
            unwatched: call.origin !== undefined,
            // Outside the folder's lock: it can take minutes, and other starts and removals of the repository go on meanwhile.
            ...(server === undefined && {
                setup: {
                    // An unpair can be over before the run is registered, where it would have stopped it: no script starts for that pairing, nor for a
                    // computer the account removed or may have.
                    begin: async (start, worktree) =>
                        await requireSetup().begin(start.sessionId, start.folderPath, worktree, () => isStillPaired() && standing() === false && overReason() === undefined),
                    starting: (start) => requireSetup().starting(start.sessionId, start.threadId),
                },
            }),
            modelNotTaken: (sessionId, problem) => {
                // As for a signed-out agent: a server's chat keeps the words its held messages fail with.
                if (server === undefined) {
                    // Never throws, and nothing waits for it.
                    void requireHost(requireCore()).modelNotTaken(sessionId, problem);
                }
            },
            projectUntrusted: ({ agentLabel, folderLabel, sessionId }, found) => {
                announceUntrustedProject(agentLabel, folderLabel, found);

                // As for a signed-out agent: a server's chat keeps the words its held messages fail with.
                if (server === undefined) {
                    // Never throws, and nothing waits for it.
                    void requireHost(requireCore()).projectUntrusted(sessionId);
                }
            },
            worktreeFailed: (sessionId, phrase) => {
                if (server === undefined) {
                    // Never throws, and nothing waits for it: the held messages fail now, and the backend ends the start by itself without the phrase.
                    void requireHost(requireCore()).worktreeFailed(sessionId, phrase);
                }
            },
            worktreeLock: async (key, work) => await worktreeLocks.run(key, work),
        });

        originStarts.delete(command.sessionId);
    };

    /** The clones running now, so a cancel can reach the one it names. */
    const cloneRuns = new CloneRuns();
    /** The folders a clone is being made in now: a move of the folder waits for none (`work_running`), since the new folder would be one more file in it. */
    const cloneFolders: string[] = [];

    /** Whether a session or a commit works in the worktree: asked inside its lock, by the cleanup and by every removal. */
    const worktreeInUse = (worktree: AcpWorktree): boolean =>
        cloneRuns.isRunningIn(worktree.path) || state.acp?.hasLiveSession(worktree.path, worktree.threadId) === true;

    /** The cleanup of worktrees whose chat was archived or deleted (`acp/worktree-sweep.ts`), asked on launch, when a session ends and every few hours. */
    const requireSweep = (): WorktreeSweep => {
        const core = requireCore();
        const userData = app.getPath("userData");
        const log = (message: string): void => console.error(message);

        state.sweep ??= new WorktreeSweep({
            core: () => requireCore(),
            deviceId: () => (JSON.parse(core.status()) as { deviceId: string | null }).deviceId ?? undefined,
            endpoint: new URL("hosts/worktree-state", backendOrigin()),
            fetch: options.fetch,
            forgetCheckpoints: async ({ folderId, id }) => {
                await requireCheckpoints().forget({ folderId, worktreeId: id });
            },
            holdsNothingElse: async ({ folderId, id, path: root }) => await requireCheckpoints().holdsOnlyWhatIsThere({ folderId, path: root, worktreeId: id }),
            inUse: worktreeInUse,
            isTaken: ({ threadId }) => takenUnwritten.has(threadId),
            keeps: new WorktreeKeeps(path.join(userData, "worktree-keeps.json"), log),
            locks: worktreeLocks,
            log: (message) => console.error(message),
            // A pass that ran in the background (launch, the timer, a session's end) changed what the window lists: it asks again.
            onChange: () => send(state.local?.webContents, LOCAL_EVENT.acp),
            reports: new WorktreeReports(path.join(userData, "worktree-reports.json"), log),
        });

        return state.sweep;
    };

    /** The sessions that still hold their folder (not ended, or ended with the agent's process still stopping), as of the last change: a drop is a session that is over, and what it held may be free to clean. */
    let liveSessions = 0;
    const sessionsChanged = (): void => {
        const live = state.acp?.holdingCount() ?? 0;
        const ended = live < liveSessions;

        liveSessions = live;

        if (ended && state.core !== undefined) {
            runCleanup();
        }
    };

    const runCleanup = (): void => {
        const sweep = requireSweep();

        // eslint-disable-next-line unicorn/prefer-await -- not awaited on purpose; `runQuietly` never rejects
        sweep.runQuietly().catch(() => {});
    };

    // A clone, a commit, a move or a handoff that reaches here while an unpair is under way, or once the account removed this computer, began after the sweep
    // of the running ones (it may have waited for its folder's lock): it is stopped at once.
    const beginRun = (callId: string, folderPath?: string): AbortSignal => {
        const signal = cloneRuns.begin(callId, folderPath);

        if (unpairing || standing() !== false) {
            cloneRuns.cancel(callId);
        }

        return signal;
    };

    /**
     * The repository's `.neore/setup` in new worktrees, approved in the local window only. Its runs are registered with the commits and clones:
     * a quit asks first, the worktree counts as in use, and an unpair, a removal or a withdrawn folder approval stops them.
     */
    const requireSetup = (): WorktreeSetup => {
        const userData = app.getPath("userData");

        state.setup ??= new WorktreeSetup({
            approvals: new SetupApprovals(path.join(userData, "acp-setup-approvals.json")),
            awaited: (sessionId) => state.early?.holds(sessionId) === true,
            environment: async (worktree) => JSON.parse(await requireCore().acpSetupEnvAsync(worktree)) as Record<string, string>,
            log: (message) => console.error(message),
            logDirectory: path.join(userData, "worktree-setup"),
            runs: { begin: beginRun, cancel: (id) => cloneRuns.cancel(id), end: (id) => cloneRuns.end(id) },
            // No kept `sudo` password: the script is the repository's, not an agent the person is watching.
            // Made at a run, not now: the approvals are read and dropped without the native module.
            // In a memory scope as an agent is: a build the script runs ends alone when it runs out.
            spawn: (plan, key) => agentSpawner(loadAgentRuns(), agentScopes.current)(plan, key),
        });

        return state.setup;
    };

    /** The approved folder a window's setup channel names, by the core's own list. */
    const setupFolderOf = (folderId: unknown): string => approvedFolderOf(JSON.parse(requireCore().acpView()) as AcpView, readFolderId(folderId));

    /** A setup approval goes with the folder's last agent approval, so approving the folder again starts with none. */
    const dropUnapprovedSetups = async (view: AcpView): Promise<void> => {
        try {
            await requireSetup().keepOnly(new Set(view.consents.map((consent) => consent.folderPath)));
        } catch (error) {
            console.error(`[acp-setup] a setup approval could not be dropped: ${(error as Error).message}`);
        }
    };

    /** A commit under way for a folder this view no longer covers (an approval withdrawn, a worktree switched off or removed): its later git steps do not start. */
    const stopUnapprovedCommits = (view: AcpView): void => {
        cloneRuns.abortOutside(coveredPaths(view));
        fetchRuns.abortOutside(fetchedFolders(view));
        void dropUnapprovedSetups(view);
    };

    /** Gives the posts the local poster has queued (the ends of withdrawn turns) a bounded time to reach the backend, before the pairing that signs them goes. */
    const flushHost = async (): Promise<void> => {
        const deadline = Date.now() + HOST_FLUSH_MS;

        while (state.host?.busy === true && Date.now() < deadline) {
            // eslint-disable-next-line no-await-in-loop -- the posts go out on timers of their own; this only waits for them
            await new Promise((resolve) => {
                setTimeout(resolve, HOST_FLUSH_POLL_MS);
            });
        }
    };

    /** Set from the moment an unpair starts until it has ended, whatever came of it: no guided message is accepted or released meanwhile. */
    let unpairing = false;

    /** The pairing or unpair that is under way, so the next waits for it: one cannot commit over the other while it drains. */
    let transition: Promise<unknown> = Promise.resolve();
    const exclusive = async <T>(work: () => Promise<T>): Promise<T> => {
        const before = transition;
        let done!: () => void;

        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this app's TypeScript library does not have it yet
        transition = new Promise<void>((resolve) => {
            done = resolve;
        });
        await before;

        try {
            return await work();
        } finally {
            done();
        }
    };

    /**
     * Whether account guidance may go to this computer (`undefined`) or one of its servers now: the person's switch is on, as the core
     * holds it, and no unpair is under way (its sweep of held messages is draining, and a new one could not be failed once the pairing is gone).
     */
    const contextAllowed = (deviceId: string | undefined): boolean => !unpairing && requireCore().acpContextAllowed(deviceId);

    /** Whether the pairing a prepared call was judged under has changed since: an unpair, or a new pairing. */
    const pairingMoved = (call: AppliedCall): boolean => call.guidanceEpoch !== undefined && requireCore().guidanceEpoch(call.deviceId) !== call.guidanceEpoch;

    /**
     * Whether guidance may still go with a call: the switch is on, and the consent it was prepared under has not changed since (an off and
     * on again of its own target, a pairing or an unpair while its receipt was written is a new consent, which the call was not judged
     * under; another target's switch is not).
     */
    const guidanceStillAllowed = (call: AppliedCall): boolean =>
        contextAllowed(call.deviceId) && (call.guidanceEpoch === undefined || requireCore().guidanceEpoch(call.deviceId) === call.guidanceEpoch);

    let checkpointCleanupFailed = false;

    const approvedFolders = (view: Pick<AcpView, "consents">): Set<string> => new Set(view.consents.map((consent) => consent.folderId));

    /** The folders that an agent is approved for or that have a registered worktree: a folder an agent's update took the approval of is still one. */
    const foldersInUse = (view: Pick<AcpView, "consents" | "worktrees">): Set<string> => new Set([...approvedFolders(view), ...(view.worktrees ?? []).map((worktree) => worktree.folderId)]);

    /** Deletes the file checkpoints of every folder that is not in `approved`: a removed agent, an unpair. */
    const dropCheckpointStores = async (approved: ReadonlySet<string>): Promise<void> => {
        try {
            await requireCheckpoints().removeUnapproved(approved);
        } catch {
            checkpointCleanupFailed = true;
        }
    };

    /**
     * Deletes the file checkpoints of the folders that were in use before a change and are not after, and of no other: an update of an agent takes its approvals as well, and a folder
     * that waits to be approved again must not lose its copies when another one is approved first.
     */
    const dropWithdrawnStores = async (before: ReadonlySet<string>, after: ReadonlySet<string>): Promise<void> => {
        try {
            await Promise.all([...before].filter((folderId) => !after.has(folderId)).map(async (folderId) => await requireCheckpoints().removeFolder(folderId)));
        } catch {
            checkpointCleanupFailed = true;
        }
    };

    /** What a failed cleanup says once the update that caused it is done: the copies are still on the computer, and "Delete checkpoints" tries again. Said once. */
    const takeCheckpointNote = (): string | undefined => {
        if (!checkpointCleanupFailed) {
            return undefined;
        }

        checkpointCleanupFailed = false;

        return CHECKPOINTS_NOT_DELETED;
    };

    const raiseCheckpointCleanupFailure = (): void => {
        const note = takeCheckpointNote();

        if (note !== undefined) {
            throw new Error(note);
        }
    };

    /** Where the ids of this app's own saved sessions are listed, fixed when the handlers are registered. */
    const savedIdsFile = path.join(app.getPath("userData"), "saved-session-ids.json");

    /** The paired servers, for what names one: a removal, an unpair, a delete of its saved sessions. */
    const pairedServers = (): ServerRef[] =>
        requireTransport()
            .settingsGet()
            .hosts.map((host) => {
                return { deviceId: host.deviceId, name: host.name };
            });

    /**
     * The deletes of Neore's own agent's saved sessions (`saved-sessions.ts`): this app's own ids per place, a server only over the connection that
     * is up (never a new one, so a removal or an unpair waits for no person), and this computer's through the core.
     */
    const requireSavedSessions = (): SavedSessions => {
        state.saved ??= new SavedSessions({
            endFirstParty: async () => {
                await state.acp?.closeFirstParty(JSON.parse(requireCore().acpView()) as AcpView);
            },
            firstParty: (deviceId) =>
                deviceId === undefined
                    ? (JSON.parse(requireCore().acpView()) as AcpView).agents.some((agent) => agent.firstParty)
                    : requireTransport().settingsGet().hosts.some((host) => host.deviceId === deviceId && host.acpAgents.some((agent) => agent.firstParty)),
            forgetAllHere: async () => await requireTransport().forgetAllSessions(),
            forgetAllOn: async (deviceId) => await requireTransport().hostForgetAllSessions(deviceId),
            forgetHere: async (ids) => await requireTransport().forgetSessions(ids),
            forgetOn: async (deviceId, ids) => await requireTransport().hostForgetSessions(deviceId, ids),
            ids: new SavedSessionIds(savedIdsFile),
            log: (message) => console.error(message),
        });

        return state.saved;
    };

    /**
     * A signed `acp_restore`: the files of this computer's folder, planned or put back by the engine, answered with its closed document. The core resolved
     * the folder and found its switch on when it prepared the call; the engine judges both again under the root's lock, and the writer once more for each file.
     */
    const restoreCall = async (command: Extract<AcpCommand, { kind: "restore" }>, call: AppliedCall, forServer: boolean): Promise<Answered> => {
        // Files are on this computer only: the core refuses a server's restore at prepare, and a call that got here for one is refused the same way.
        // Prepared under a pairing that has changed since its receipt was written: every pairing turns the folder's switch off, so it is not carried out.
        if (forServer || !CHECKPOINT_POSTING || (call.guidanceEpoch !== undefined && requireCore().guidanceEpoch(call.deviceId) !== call.guidanceEpoch)) {
            throw new Error("not_enabled");
        }

        const root: CheckpointRoot = {
            folderId: command.folderId,
            path: command.worktree?.path ?? command.folderPath,
            ...(command.worktree !== undefined && { worktreeId: command.worktree.id }),
        };

        const list = await runRestore(requireCheckpoints(), root, command);

        // A plan's list holds relative paths and stays in memory until signed; an apply's phrase and counts are kept so a redelivery signs them again.
        return command.dryRun ? { list } : { keep: true, list };
    };

    /** What a move and a handoff both take from the app for one call. */
    const carryEnvironment = (call: AppliedCall) => {
        const acp = requireAcp();
        // Loaded with the first name that is judged: a refusal before that keeps its own word where the addon is missing.
        let secretTest: ((relativePath: string) => boolean) | undefined;

        return {
            isSecret: (relativePath: string): boolean => {
                secretTest ??= loadSecretPath();

                return secretTest(relativePath);
            },
            locks: worktreeLocks,
            log: (message: string) => console.error(message),
            // A commit, a restore (which holds the folder's lock), a clone or another move running in the folder; registered like a commit, inside the folder's lock.
            run: (folderPath: string): MoveRun | undefined => {
                if (cloneRuns.isRunningIn(folderPath) || cloneFolders.includes(folderPath)) {
                    return undefined;
                }

                return { end: () => cloneRuns.end(call.callId), signal: beginRun(call.callId, folderPath) };
            },
            sessions: {
                blocker: (sessionId: string) => acp.moveBlocker(sessionId),
                hold: (sessionId: string) => acp.holdForMove(sessionId),
                isOpen: (sessionId: string) => acp.isOpen(sessionId),
                terminals: (sessionId: string) => acp.terminalCount(sessionId),
                threadOf: (sessionId: string) => acp.threadOf(sessionId),
            },
        };
    };

    /**
     * A signed `acp_move`: the uncommitted work of an open thread of an approved folder, planned or carried into a worktree of its own, answered with its
     * closed document (`acp/move/answer.ts`). The core named the folder from its own record of the session; the engine judges everything again.
     */
    const moveCall = async (command: Extract<AcpCommand, { kind: "move" }>, call: AppliedCall, forServer: boolean): Promise<Answered> => {
        // Files are on this computer only, and every pairing ends the sessions the call was judged against.
        if (forServer || pairingMoved(call)) {
            throw new Error("session_gone");
        }

        // Whatever fails before the engine runs (the core or the manager not there) is one fixed word too: the call's answer is signed, stored and sent.
        try {
            const core = requireCore();

            return await runMove(
                command,
                { ...carryEnvironment(call), approvedHooks: (agentKey, folderPath) => requireHookApprovals().get(agentKey, folderPath) !== undefined, core },
                call.expiresAt,
            );
        } catch (error) {
            throw error instanceof MoveRefused ? error : new MoveRefused("failed");
        }
    };

    const keptChats = new KeptChats();

    /** A signed `acp_retire`: one chat of a run is over, its work committed and its worktree removed, or the answer says why the folder stayed (`acp/retire.ts`). */
    const retireCall = async (command: Extract<AcpCommand, { kind: "retire" }>, call: AppliedCall, forServer: boolean): Promise<Answered> => {
        if (forServer || pairingMoved(call)) {
            throw new Error("pairing_changed");
        }

        // Registered like a commit, so a quit asks first and an unpair or a withdrawn approval stops it. Under the shared folder, not the worktree: there it
        // would be the very work its own removal waits for.
        const view = JSON.parse(requireCore().acpView()) as AcpView;
        const signal = beginRun(call.callId, approvalOf(view, command.folderId)?.folderPath);

        try {
            const answer = await retireWorktree(
                command,
                {
                    closeSessions: async (worktree) => state.acp === undefined || (await state.acp.closeSessionsIn(worktree.path, worktree.threadId)),
                    core: requireCore(),
                    isPairingOver: () => pairingMoved(call),
                    log: (message) => console.error(message),
                    signal,
                    sweep: requireSweep(),
                },
                keptChats,
                call.expiresAt,
            );

            // Kept in the receipt: asked again for a lost answer, the computer says the same.
            return { keep: true, list: JSON.stringify(answer) };
        } finally {
            cloneRuns.end(call.callId);
        }
    };

    /** Where a handoff keeps what it makes for one call. */
    const handoffScratch = (): string => path.join(app.getPath("userData"), "handoff");

    /** The account's key for what stands for a repository outside this computer, and the hashes the manifest's offers carry. */
    let repoKeys: RepoKeys | undefined;
    const requireRepoKeys = (): RepoKeys => {
        const core = requireCore();

        repoKeys ??= new RepoKeys({
            deviceId: () => (JSON.parse(core.status()) as { deviceId: string | null }).deviceId ?? undefined,
            endpoint: new URL("hosts/repo-key", backendOrigin()),
            fetch: options.fetch,
            sign: (payload) => core.signTurn(payload),
        });

        return repoKeys;
    };

    let repoKeyOffers: RepoKeyOffers | undefined;
    const requireRepoKeyOffers = (): RepoKeyOffers => {
        repoKeyOffers ??= new RepoKeyOffers({
            consents: () => (JSON.parse(requireCore().acpView()) as AcpView).consents,
            keys: requireRepoKeys(),
            log: (message) => console.error(message),
            onChange: () => {
                for (const site of sites) {
                    send(site, DEVICE_CHANNEL.changed);
                }
            },
            set: (keys) => requireCore().acpSetRepoKeys(JSON.stringify(keys)),
        });

        return repoKeyOffers;
    };

    /**
     * A signed `acp_handoff`: the uncommitted work of an open session, planned or pushed as one branch to the repository's own remote, or that branch taken
     * away again, answered with its closed document (`acp/handoff/answer.ts`).
     */
    const handoffCall = async (command: Extract<AcpCommand, { kind: "handoff" }>, call: AppliedCall, forServer: boolean): Promise<Answered> => {
        if (forServer || pairingMoved(call)) {
            throw new Error("session_gone");
        }

        try {
            return await runHandoff(
                command,
                { ...carryEnvironment(call), key: async () => await requireRepoKeys().key(), pushes: path.join(app.getPath("userData"), "handoff-pushes"), scratch: handoffScratch() },
                call.expiresAt,
            );
        } catch (error) {
            throw error instanceof HandoffRefused ? error : new HandoffRefused("failed");
        }
    };

    /** A `send`: words added to a running turn are acknowledged at once and run apart (`steerInBackground`); any other is sent now or held until its session opens (`acp/early-sends.ts`). */
    const sendCommand = (command: Extract<AcpCommand, { kind: "send" }>, call: AppliedCall, server: Pick<ServerRuntime, "acp" | "early"> | undefined) => {
        if (command.steerTurnId !== undefined) {
            steerInBackground(server?.acp ?? requireAcp(), command.sessionId, command.text, command.steerTurnId, command.steerReport === true ? { callId: call.callId } : undefined);

            return "accepted" as const;
        }

        const outcome = (server?.early ?? requireEarly()).submit(command, call);

        // Sent after a Stop, as "interrupt and send" does: a start still under way goes on for this message.
        if (server === undefined) {
            state.setup?.wanted(command.sessionId, command.turnId);
        }

        return outcome;
    };

    /** Words added to a running turn (`AcpManager.steerRemote`), run apart from the call: the agent's answer can wait for a tool, and the call's own time is shorter. A failure is only logged. */
    const steerInBackground = (manager: Pick<AcpManager, "steerRemote">, sessionId: string, text: string, turnId: string, report?: { callId: string }): void => {
        void (async () => {
            try {
                await manager.steerRemote(sessionId, text, turnId, report);
            } catch (error) {
                console.error(`a message into a running turn was not sent: ${error instanceof Error ? error.message.slice(0, 200) : "failed"}`);
            }
        })();
    };

    /** Stops the turn the backend named, and on this computer what runs beside it. */
    const cancelCommand = (command: Extract<AcpCommand, { kind: "cancel" }>, server: Pick<ServerRuntime, "acp" | "early"> | undefined): void => {
        // The turn may have ended already; that is not a refusal.
        (server?.acp ?? requireAcp()).cancelTurn(command.sessionId, command.turnId, { keepQueue: command.keepQueue === true });
        (server?.early ?? requireEarly()).cancel(command.sessionId, command.turnId);

        // A server has no clones and no worktrees.
        if (server !== undefined) {
            return;
        }

        // A running clone has no turn: the backend names it by its call id, in the turn's place. One registry for both: a commit, like a
        // clone, has no turn and is named by its call id, and a stop that comes first is kept.
        cloneRuns.cancel(command.turnId);

        // A Stop of the thread ends the setup that runs for it, waited for or not, and is kept for a start it overtook. A cancel that keeps the
        // queue leaves it, as a precaution: what waits behind the setup is still to run. So does a Stop that arrives after a later message,
        // which still waits.
        if (command.keepQueue !== true && !requireEarly().holds(command.sessionId)) {
            requireSetup().stop(command.sessionId, command.turnId);
        }
    };

    /** Carries out one command the backend sent, after its receipt is written (`acp/commands.ts`). */
    const applyCommand = (command: AcpCommand, call: AppliedCall): Answered | Promise<Answered | string> | string | typeof HELD => {
        // The core judged the switch when it prepared the call, and the receipt was written since: a switch turned off in between, or an
        // unpair that began, must stop guidance that no sweep of the held sends has seen yet. Before anything is acquired for the send:
        // a server's runtime is not made for a message that is refused.
        if (command.kind === "send" && command.context !== undefined && !guidanceStillAllowed(call)) {
            throw new Error(CONTEXT_OFF);
        }

        const core = requireCore();

        // A command made for one of this computer's servers runs against that server's own agents and holds.
        const server = call.deviceId === undefined ? undefined : requireServers().get(call.deviceId);

        if (server === undefined) {
            // The backend can be reached now. Not awaited on purpose: it never rejects, and the call has its own time.
            void requireSweep().tellWaiting();
        }

        switch (command.kind) {
            case "authStart":
            case "authStatus":
            case "authStep": {
                // The core refused a server and judged the person's switch when it prepared the call; the receipt was written since, so the switch and
                // the pairing are read again, as for guidance: a switch turned off in between, or a new pairing, stops it.
                if (server !== undefined || pairingMoved(call)) {
                    throw new Error(PAIRING_CHANGED);
                }

                if (requireTransport().settingsGet().acpRemoteSignIn !== true) {
                    throw new Error("sign_in_off");
                }

                // The document stays in memory until the core signs it: it may hold a sign-in link.
                return (async () => {
                    return { list: await remoteAuth.answer(command) };
                })();
            }
            case "cancel": {
                cancelCommand(command, server);

                return "accepted";
            }
            case "clone": {
                // The call stays open until the clone ends (the receipt says it was cut off until then): the folder it made is the answer.
                return (async () => {
                    const signal = beginRun(call.callId);

                    cloneFolders.push(command.folderPath);

                    try {
                        await cloneRepo({
                            approvedFolders: (JSON.parse(core.acpView()) as AcpView).consents.map((consent) => consent.folderPath),
                            directory: command.directory,
                            expiresAt: call.expiresAt,
                            folderPath: command.folderPath,
                            signal,
                            stagingRoot: path.join(app.getPath("userData"), "clone-staging"),
                            url: command.url,
                        });
                    } finally {
                        cloneFolders.splice(cloneFolders.indexOf(command.folderPath), 1);
                        cloneRuns.end(call.callId);
                    }

                    return "accepted" as const;
                })();
            }
            case "commit":
            case "commitPlan": {
                // The pairing it was prepared under has changed since its receipt was written (an unpair, or a new pairing): it is not made.
                if (pairingMoved(call)) {
                    throw new Error(PAIRING_CHANGED);
                }

                // The folder was approved when the call was prepared; its approval, or its worktree's switch or registration, may have been withdrawn since,
                // and a withdrawal ends the agent's session, not this. Judged again as the core's view stands now.
                const root = commitFolder(JSON.parse(core.acpView()) as AcpView, command);

                if (root === undefined) {
                    throw new Error(FOLDER_NOT_APPROVED);
                }

                // Like a clone, the call stays open until git ends (the receipt says it was cut off until then): the signed detail is the answer.
                return (async () => {
                    // Kept under the folder git runs in, so taking away that folder's cover (not only the repository's) stops it. Registered inside the root's
                    // lock: a restore, or the finishing or undoing of one, that holds it finishes first, and one that starts later finds this run.
                    const signal = await beginCommitInRoot(
                        worktreeLocks,
                        command,
                        () => JSON.parse(core.acpView()) as AcpView,
                        (folder) => {
                            // Judged again now that the lock is held: a commit that waited behind a restore or another run may have outlived an unpair, which clears
                            // `unpairing` and aborts only the runs already registered, so one registering after it would reach git under a pairing that is gone.
                            if (pairingMoved(call)) {
                                throw new Error(PAIRING_CHANGED);
                            }

                            return beginRun(call.callId, folder);
                        },
                    );

                    if (signal === undefined) {
                        throw new Error(FOLDER_NOT_APPROVED);
                    }

                    try {
                        const target = {
                            expiresAt: call.expiresAt,
                            folderPath: command.folderPath,
                            paths: command.paths,
                            signal,
                            ...(command.worktree !== undefined && { worktree: command.worktree }),
                        };

                        // A plan of several commits reads under the same locks and checks a commit does, and changes nothing.
                        if (command.kind === "commitPlan") {
                            return acceptedWith(planDetailOf(await planCommit(target)));
                        }

                        return acceptedWith(
                            detailOf(await commitAndPush({ ...target, message: command.message, ...(command.planToken !== undefined && { planToken: command.planToken }) })),
                        );
                    } finally {
                        cloneRuns.end(call.callId);
                    }
                })();
            }
            case "handoff": {
                return handoffCall(command, call, server !== undefined);
            }
            case "move": {
                return moveCall(command, call, server !== undefined);
            }
            case "permissionAnswer": {
                core.acpPermissionAnswerRemote(command.sessionId, command.requestId, command.optionId);

                return "accepted";
            }
            case "permissionDecline": {
                core.acpPermissionDeclineRemote(command.sessionId, command.requestId);

                return "accepted";
            }
            case "questionAnswer": {
                // The core judges the answer against the question and throws `already_answered` or a reason naming a field; the answers
                // are written nowhere here: the receipt keeps the call's id and, for a refusal, that short reason.
                core.acpQuestionAnswerRemote(command.sessionId, command.requestId, JSON.stringify(command.answers));

                return "accepted";
            }
            case "questionDecline": {
                core.acpQuestionDeclineRemote(command.sessionId, command.requestId);

                return "accepted";
            }
            case "restore": {
                return restoreCall(command, call, server !== undefined);
            }
            case "retire": {
                return retireCall(command, call, server !== undefined);
            }
            case "send": {
                refuseTurnsFull(call.origin, command.sessionId);

                return sendCommand(command, call, server);
            }
            case "setConfig": {
                // The agent's answer is the confirmation; a change it could not make refuses the call with the reason.
                return (async () => {
                    await (server?.acp ?? requireAcp()).setRemoteOption(command.sessionId, command.optionId, command.valueId);

                    return "accepted" as const;
                })();
            }
            case "start": {
                // The agent takes a while to start. The command is accepted now and stays in the receipt log until the
                // agent has opened (or failed to); the backend learns the session is open from its own `session_open`. It runs up to its
                // first wait here: a message replayed after it finds the session starting, not left behind.
                refuseTurnsFull(call.origin, command.sessionId);
                announceOriginStart(call.origin, command);

                void startRequestedSession(command, call, server);

                return HELD;
            }
            case "usageRead":
            case "usageStop": {
                // The core refused a server when it prepared the call; a pairing that ended since was another account's.
                if (server !== undefined || pairingMoved(call)) {
                    throw new Error(PAIRING_CHANGED);
                }

                return (async () => {
                    try {
                        return {
                            list: command.kind === "usageRead" ? remoteDocument(await usageView(command.view)) : stopDocument(await stopUsage(command)),
                        };
                    } catch (error) {
                        // The words of a failure stay here: they may name a file.
                        console.error(`[usage] ${command.kind}: ${(error as Error).message}`);

                        throw new Error("failed", { cause: error });
                    }
                })();
            }
            default: {
                throw new Error("unknown command");
            }
        }
    };

    const requireCommands = (): HostCommands => {
        state.commands ??= new HostCommands({
            apply: applyCommand,
            core: requireCore(),
            interrupted: (held) => posterOfHeld(held.deviceId)?.endLapsedTurn(held.sessionId, held.turnId, held.threadId, { reason: "interrupted" }),
            lapsed: (held) => posterOfHeld(held.deviceId)?.endLapsedTurn(held.sessionId, held.turnId, held.threadId, { error: NEVER_OPENED, reason: "failed" }),
            log: (message) => console.error(message),
            receiptFile: path.join(app.getPath("userData"), "acp-host-receipts.json"),
            refused: (held, reason) => {
                const originRefusal = originRefusalOf(reason);

                posterOfHeld(held.deviceId)?.endLapsedTurn(held.sessionId, held.turnId, held.threadId, {
                    error: originRefusal === undefined ? `the message was not sent: ${reason}`.slice(0, 1000) : refusalWords(originRefusal, { agentLabel: "The agent" }),
                    reason: "failed",
                    stop: originRefusal,
                });
            },
        });

        return state.commands;
    };

    /**
     * Commands a previous run left unfinished go first, so a turn they own is not ended as `interrupted`; then a turn it
     * was cut off in ends as `interrupted`, whether or not an agent is started this time, and the sessions it left are closed.
     */
    const recoverFromRestart = async (core: DeviceCore): Promise<void> => {
        const host = requireHost(core);
        // Read first: the replay opens channels, and the first of them rewrites the file of running turns. The same goes
        // for each server's file: a held message that fails for a server opens a channel through that server's poster.
        const read = host.readLeftovers();
        const serversRead = requireServers().readLeftovers();
        // The gate goes up now, not once the reads are done: a start delivered meanwhile would be replayed as well. It
        // waits for the servers' files too: a replayed message that fails for a server opens a channel through that
        // server's poster, and the first channel rewrites that server's file, dropping the turns a read had not found yet.
        const recovered = requireCommands().recover(
            (async () => {
                // Each read reports its own failure to the recovery below.
                await Promise.allSettled([read, serversRead]);
            })(),
        );
        let leftovers: Awaited<typeof read>;

        try {
            leftovers = await read;
        } finally {
            // Recovery settles whether or not the read worked.
            await recovered;
        }

        await host.recover(leftovers);
        // The same for what a previous run left on a server, each ended through that server's own poster.
        await requireServers().recover(await serversRead);
    };

    // What the start found left over (the command log, the turns running) is dealt with before guidance can be switched on: a held message
    // replayed under a switch turned on meanwhile would be delivered.
    // Without the pairing every held message would be refused and dropped, and the worktrees kept would be forgotten: all of it waits for a start
    // that can read the settings.
    const recovery: Promise<void> | undefined = state.core === undefined || areSettingsUnread() ? undefined : recoverFromRestart(state.core);

    // Asked on launch (once the restart's own recovery is over), when a session ends (a worktree it held may be free to go) and every few hours.
    let hasQuit = false;
    const startCleanup = async (): Promise<void> => {
        try {
            await recovery;
        } catch {
            // Its own failure is reported where it is awaited; the cleanup does not depend on it.
        }

        try {
            // What an unpair marked as to be deleted and did not finish (the app quit in between) is deleted now.
            await requireSavedSessions().retryPending();
        } catch (error) {
            console.error(`[neore-desktop] the saved sessions marked for deletion could not be read: ${error instanceof Error ? error.message : String(error)}`);
        }

        // `will-quit` stops these two only if they have started by then.
        if (hasQuit) {
            return;
        }

        // Before the worktrees: it only lists what is there, and works through it by itself.
        requireCheckpoints().start();
        quietRuns.start();

        try {
            requireSweep().start();
        } catch (error) {
            console.error(`[neore-desktop] the worktree cleanup did not start: ${error instanceof Error ? error.message : String(error)}`);
        }
    };

    if (recovery !== undefined) {
        const cleaned = startCleanup();

        options.onStartCleanup?.(cleaned);
        // eslint-disable-next-line unicorn/prefer-await -- not awaited on purpose; `startCleanup` never rejects
        cleaned.catch(() => {});
    }

    // What an earlier run of the app was downloading when it stopped. Not waited for: no start uses these folders for anything but its own.
    const launchedAt = Date.now();

    void clearScratch(fetchScratch(), launchedAt);
    void clearScratch(handoffScratch(), launchedAt);

    const reap = setInterval(() => {
        // eslint-disable-next-line unicorn/prefer-await -- a timer is not waited for
        state.transport?.reapIdleServers().catch((error: unknown) => {
            console.error(`[device] reaping idle servers failed: ${(error as Error).message}`);
        });
    }, REAP_INTERVAL_MS);

    reap.unref();
    options.onRunningWork?.(() => {
        const work: string[] = [];

        if (state.acp?.isWorking() === true || state.servers?.isWorking() === true || state.early?.waiting === true) {
            work.push("A coding agent is working or waiting for your approval or your answer.");
        }

        if (inFlight.calls > 0 || cloneRuns.busy) {
            work.push("A task sent to this computer is still running.");
        }

        if ((state.core?.runningShellJobs() ?? 0) > 0) {
            work.push("A shell command is still running in the background.");
        }

        if (inFlight.installs > 0) {
            work.push("A coding agent is being installed.");
        }

        if (state.signIn?.hasRunning() === true) {
            work.push("A coding agent is being signed in.");
        }

        if (state.resets?.isSending === true) {
            work.push("A reset of your ChatGPT plan is being used.");
        }

        return work;
    });

    app.on("will-quit", () => {
        hasQuit = true;
        clearInterval(reap);
        usage.close();
        state.sweep?.stop();
        state.checkpoints?.stop();
        // Synchronous: `will-quit` cannot await, and an agent left behind would outlive the app.
        state.acp?.killAll();
        state.servers?.killAll();

        // What left an agent's group, and the terminals. Without the core nothing was started.
        if (state.core !== undefined) {
            loadAgentRuns().killAll();
        }

        agentUsage?.stop();
        cloneRuns.abortAll();
        fetchRuns.abortAll();
        sleepLock.release();
        lidAwake.stop();
        state.host?.stop();
        state.servers?.stop();
        state.transport?.stop();
    });

    // ─── Relay (site window) ───────────────────────────────────────────────

    const pairAndOpenSessions = async (deviceId: string, secret: string, accountLabel: string): Promise<boolean> =>
        await exclusive(async () => {
            const pairedBefore = requireTransport().status().deviceId;

            // A pairing to another account can no longer sign for the sessions of this one: their tokens are given back first.
            if (pairedBefore !== null && pairedBefore !== undefined && pairedBefore !== deviceId) {
                await (state.acp?.endGatewaySessions() ?? state.gateway?.settleAll());
            }

            const paired = await requireTransport().pair(deviceId, secret, accountLabel);

            agentUsage?.changed();

            // Sessions opened before pairing stayed on this computer; they open on the backend now.
            // A declined pairing keeps the existing one: nothing to open.
            if (paired) {
                // The pairing switched sign-in from other devices off: a sign-in one of them started and that still waits is ended.
                state.signIn?.cancelRemote();
                endAgentsOfOldPairing();

                // A pairing resets the consent for account guidance, for this computer and for the servers it keeps: what was held under
                // the last one is not handed over. The pairing is made; a revocation that could not be written is reported, not undone.
                try {
                    await Promise.all([state.early?.withdrawContext(CONTEXT_SWITCHED_OFF), state.servers?.withdrawAllContext(CONTEXT_SWITCHED_OFF)]);
                } catch (error) {
                    console.error(`[acp-host] a message held with guidance could not be taken out of the command log: ${(error as Error).message}`);
                }

                // A pairing switches every folder's worktrees off: a session working in a worktree ends, as the core no longer covers its folder.
                try {
                    const covered = JSON.parse(requireCore().acpView()) as AcpView;

                    stopUnapprovedCommits(covered);
                    await state.acp?.closeUnapproved(covered);
                } catch (error) {
                    console.error(`[acp-host] a session in a worktree could not be ended after pairing: ${(error as Error).message}`);
                }

                // A pairing to another device ends the first account's: its conversations do not stay on this computer for the next one to find (the servers
                // it kept are gone from the core by now). A pairing again of the same device keeps everything. The marker survives a quit.
                if (pairedBefore !== null && pairedBefore !== undefined && pairedBefore !== deviceId) {
                    usage.forget();

                    const notes = await requireSavedSessions().retireForNewPairing();

                    for (const note of notes) {
                        console.error(`[saved-sessions] ${note}`);
                    }
                }

                state.host?.paired();
                state.gateway?.kick();

                // Last: everything else of the account before has ended by now, however long the browser takes.
                const panelNote = await state.panelCleared;

                if (panelNote !== undefined) {
                    const shown = showNative(undefined, {
                        detail: panelNote,
                        message: "This computer is paired, but the browser panel was not signed out",
                        type: "error",
                    });

                    // eslint-disable-next-line unicorn/prefer-await -- the pairing is made: nobody waits for the person to close it
                    shown.catch(() => {});
                }
            }

            return paired;
        });

    relay(DEVICE_CHANNEL.status, () => requireTransport().status());

    relay(DEVICE_CHANNEL.pair, (_event, pairing) => {
        const { accountLabel, deviceId, secret } = readPairing(pairing);

        return pairAndOpenSessions(deviceId, secret, accountLabel);
    });

    relay(DEVICE_CHANNEL.loadReport, async () => {
        const warnings = await load.sample();

        await usage.beat();

        return requireTransport().loadReport(warnings, await agentLoad(state.acp?.agentProcesses() ?? [], warnings));
    });

    // Asked by the page while it can be seen; only the main window is given the question (`preload.ts`). The page learns session ids and names of programs, never a path or an argument.
    relay(DEVICE_CHANNEL.usage, async (_event, view) => await usageView(readUsageView(view)));

    relay(DEVICE_CHANNEL.usageStop, async (_event, request): Promise<StopOutcome> => await stopUsage(readUsageStop(request)));

    relay(DEVICE_CHANNEL.manifest, async (_event, deviceId, newerKinds) => {
        const target = readOptionalDeviceId(deviceId);

        // A folder's remote can change at any time, and the offers name its repository by a keyed hash: read again beside every manifest, never before it.
        if (target === undefined && state.core !== undefined) {
            requireRepoKeyOffers().refresh();
        }

        // The page comes with the backend, so it knows what that one takes. One from before the simulators says nothing.
        const signed = await requireTransport().manifest(target, Array.isArray(newerKinds) && newerKinds.includes("simulator"));

        // This computer's app version rides beside its own manifest, unsigned and display-only, so it does not drive the update notice.
        // A server's manifest is signed here for software running there, so it carries none.
        return target === undefined ? { ...signed, appVersion: app.getVersion() } : signed;
    });

    // The servers this computer speaks for. The page asks; the connection itself, the host key, the passphrase and the pairing are each
    // decided by the person at the local window, so a page can connect nowhere on its own.
    relay(DEVICE_CHANNEL.hostProbe, async (_event, spec) => requireTransport().hostProbe(readHostSpec(spec)));

    relay(DEVICE_CHANNEL.hostPair, async (_event, pairing) => {
        const { deviceId, secret, spec } = readHostPairing(pairing);

        return requireTransport().hostPair(spec, deviceId, secret);
    });

    relay(DEVICE_CHANNEL.hostConnect, async (_event, deviceId) => requireTransport().hostConnect(readDeviceId(deviceId), false));

    relay(DEVICE_CHANNEL.hostDisconnect, (_event, deviceId) => {
        requireTransport().hostDisconnect(readDeviceId(deviceId));
    });

    // The add-project picker: this computer and the ssh hosts of ~/.ssh/config. The page asks; a connection, a folder
    // created on a server and a folder shared from one each need a native confirmation (`machines.ts`).
    const machines = createAddProjectMachines({
        confirm: async ({ detail, message }) => await askNative({ accept: "OK", detail, message }),
        home: () => homedir(),
        hostBrowse: async (deviceId, folder, after) => requireTransport().hostBrowse(deviceId, folder, after),
        hostConnect: async (deviceId) => requireTransport().hostConnect(deviceId, false),
        hostMakeDir: async (deviceId, folder) => requireTransport().hostMakeDir(deviceId, folder),
        setRoots: (deviceId, roots) => {
            requireTransport().settingsUpdate(JSON.stringify({ host: { deviceId, roots } }));
        },
        settings: () => requireTransport().settingsGet(),
        sshHosts: () => readSshConfig(),
        status: () => requireTransport().status(),
        username: () => userInfo().username,
    });

    relay(DEVICE_CHANNEL.listAddProjectMachines, () => machines.list());

    relay(DEVICE_CHANNEL.connectAddProjectMachine, async (_event, alias) => machines.connect(readSshAlias(alias)));

    /** The machine id and a path of a request; "absolute" means this computer's rule or a server's, so the machine is looked up first. */
    const readMachineCall = (request: unknown, allowEmpty = false): { after: unknown; machineId: string; path: string } => {
        const { after, machineId, path: folder } = readMachineRequest(request);
        const id = readMachineId(machineId);
        const onThisComputer = requireTransport().status().deviceId === id;

        return { after, machineId: id, path: readMachinePath(folder, onThisComputer, allowEmpty) };
    };

    relay(DEVICE_CHANNEL.browseMachineFolders, async (_event, request) => {
        const call = readMachineCall(request, true);

        return machines.browse(call.machineId, call.path, readAfter(call.after));
    });

    relay(DEVICE_CHANNEL.createMachineFolder, async (_event, request) => {
        const call = readMachineCall(request);

        return machines.createFolder(call.machineId, call.path);
    });

    relay(DEVICE_CHANNEL.shareMachineFolder, async (_event, request) => {
        const call = readMachineCall(request);

        return machines.shareFolder(call.machineId, call.path);
    });

    relay(DEVICE_CHANNEL.execute, async (_event, call) => {
        const { envelope, signature } = readSigned(call);

        inFlight.calls += 1;

        try {
            // A coding-agent command is not a device tool: it has no prompt of its own, and its receipt is written here.
            if (isAcpEnvelope(envelope)) {
                return await requireCommands().execute(envelope, signature);
            }

            return await requireTransport().execute(envelope, signature);
        } finally {
            inFlight.calls -= 1;
        }
    });

    // Stopping is all it does, so the page needs no more than the trusted sender every relay channel checks.
    relay(DEVICE_CHANNEL.stopShellJobs, async () => {
        await requireCore().stopShellJobs();
    });

    relay(DEVICE_CHANNEL.shellServers, () => JSON.parse(requireCore().shellServers()) as unknown);

    // It only puts off the end of a server the person allowed, and never past the longest it may live (`jobs.rs`).
    relay(DEVICE_CHANNEL.keepShellServers, (_event, ids) => {
        requireCore().keepShellServers(readServerIds(ids));
    });

    // Signed by the core, which made them; the page only carries them, as it does a call's result.
    relay(DEVICE_CHANNEL.shellWakeReports, () => JSON.parse(requireCore().shellWakeReports()) as unknown);

    relay(DEVICE_CHANNEL.settleShellWakeReport, (_event, id) => {
        const ids = readServerIds([id]);

        for (const jobId of ids) {
            requireCore().settleShellWakeReport(jobId);
        }
    });

    relay(DEVICE_CHANNEL.openSettings, () => {
        openLocalWindow();
    });

    // The page's own question to this computer (not a signed call: no result is stored anywhere). `options.isTrusted` is the
    // main window's top frame; the switch is the person's, in the local window; the ticks happen there too (`mcp-import.ts`).
    relay(DEVICE_CHANNEL.mcpImport, async (event, request) => {
        const checked = readMcpImportRequest(request);
        const { sender } = event;
        // The page that asked closed or loaded another document: nobody is left to take the ticks.
        const gone = (): void => mcpImports.abandon();
        const navigated = (details: { isMainFrame?: boolean; isSameDocument?: boolean }): void => {
            if (details.isMainFrame === true && details.isSameDocument !== true) {
                gone();
            }
        };

        sender.once("destroyed", gone);
        sender.on("did-start-navigation", navigated);

        try {
            return await mcpImports.request(checked);
        } finally {
            sender.removeListener("destroyed", gone);
            sender.removeListener("did-start-navigation", navigated);
        }
    });

    // Which model servers the person offers to their chats: names, models and a loopback address, only while both switches in the
    // local window are on. The chats then go through that address (`inference/door.ts`), never through this channel.
    relay(CHAT_SERVERS_CHANNEL, async () => await inferenceHost.chatServers());

    // The page's own question to this computer about the files of an open thread. `options.isTrusted` is the main window's top frame;
    // the core checks the ticket, the session and the folder's switch, and the person is asked once per folder per app run.
    relay(DEVICE_CHANNEL.hostFiles, async (_event, request) => await hostFiles.request(readHostFilesRequest(request)));

    // When the page last looked at each folder this run, for the switch's row in this window.
    local(LOCAL_CHANNEL.hostFilesLast, () => hostFiles.last());

    // "Delete checkpoints" of a folder: its stores in the app's data go (the folder itself is not touched). The id is read as an id, never a path.
    local(LOCAL_CHANNEL.checkpointsDelete, async (folderId) => await requireCheckpoints().removeFolder(readFolderId(folderId)));

    // The restores the app stopped in, by folder id, and the two ways out of one. Both are this window's alone: the page never reaches them. The person
    // is asked in a native dialog with Cancel as the default; what comes back is a fixed sentence with counts (`checkpoint-resume.ts`).
    local(LOCAL_CHANNEL.checkpointsInterrupted, async () => await interruptedRestores(requireCheckpoints(), JSON.parse(requireCore().acpView()) as AcpView));
    // The folders whose latest copy was too large to make (the switch stays on and the next turn tries again): one top-level name at most, never a path.
    local(LOCAL_CHANNEL.checkpointsTooLarge, () => tooLargeFolders(requireCheckpoints().tooLargeNow(), JSON.parse(requireCore().acpView()) as AcpView));
    local(LOCAL_CHANNEL.checkpointsResume, async (request) => {
        const outcome = await resumeRestore(
            { checkpoints: requireCheckpoints(), confirm: askNative, view: () => JSON.parse(requireCore().acpView()) as AcpView },
            readCheckpointResume(request),
        );

        // The window reads the interrupted restores again, as after any other change.
        send(state.local?.webContents, LOCAL_EVENT.acp);

        return outcome;
    });

    local(LOCAL_CHANNEL.mcpImportCurrent, () => mcpImports.current());
    local(LOCAL_CHANNEL.mcpImportSend, (reviewId, ids) => {
        const ticks = readMcpImportTicks(reviewId, ids);

        mcpImports.send(ticks.reviewId, ticks.ids);
    });
    local(LOCAL_CHANNEL.mcpImportCancel, (reviewId) => mcpImports.cancel(readMcpImportReviewId(reviewId)));

    // Command servers are read and added by the person in this window; the page has no channel to any of these.
    local(LOCAL_CHANNEL.browserGet, () => options.browser?.enabled() === true);
    local(LOCAL_CHANNEL.browserSet, (enabled) => {
        if (typeof enabled !== "boolean") {
            throw new TypeError("the browser panel's switch must be on or off");
        }

        options.browser?.setEnabled(enabled);

        // Without the panel there is nothing for an agent to use, and switching it on again is no word about agents.
        if (!enabled && state.core !== undefined) {
            requireTransport().settingsUpdate(JSON.stringify({ browserTools: false }));
        }

        return options.browser?.enabled() === true;
    });
    local(LOCAL_CHANNEL.simulatorsOpen, () => options.simulators?.open());
    local(LOCAL_CHANNEL.overlayPeers, () => readOverlayPeers());
    options.browser?.recordings.watch(() => send(state.local?.webContents, LOCAL_EVENT.browserRecordings));
    local(LOCAL_CHANNEL.browserRecordings, async () => {
        const { browser } = options;

        return { enabled: browser?.recordings.enabled() === true, recordings: await browser?.recordings.list() ?? [] };
    });
    local(LOCAL_CHANNEL.browserRecordingsSet, (enabled) => {
        if (typeof enabled !== "boolean") {
            throw new TypeError("the switch for recordings must be on or off");
        }

        options.browser?.recordings.setEnabled(enabled);
    });
    local(LOCAL_CHANNEL.browserRecordingsOpen, async (id) => await options.browser?.recordings.open(id));
    local(LOCAL_CHANNEL.browserRecordingsDelete, async (id) => await options.browser?.recordings.remove(id));
    local(LOCAL_CHANNEL.browserProfiles, () => options.browser?.profiles() ?? []);
    local(LOCAL_CHANNEL.browserClearProfile, (profile) => options.browser?.clearProfile(profile));
    local(LOCAL_CHANNEL.browserImportSources, () => options.browser?.importSources() ?? []);
    local(LOCAL_CHANNEL.browserImport, async (request) => await options.browser?.importCookies(request) ?? null);
    local(LOCAL_CHANNEL.mcpCommandsStart, () => mcpCommands.start());
    local(LOCAL_CHANNEL.mcpCommandsCurrent, () => mcpCommands.current());
    local(LOCAL_CHANNEL.mcpCommandsAdd, (reviewId, ids) => {
        const ticks = readMcpImportTicks(reviewId, ids);

        return mcpCommands.add(ticks.reviewId, ticks.ids);
    });
    local(LOCAL_CHANNEL.mcpCommandsCancel, (reviewId) => mcpCommands.cancel(readMcpImportReviewId(reviewId)));

    local(INFERENCE_CHANNEL.view, () => inferenceHost.view());
    local(INFERENCE_CHANNEL.request, async (message) => await handleInferenceRequest({ host: inferenceHost, log: inferenceLog, servers: inference }, readInferenceRequest(message)));
    local(INFERENCE_CHANNEL.find, async (id) => await inference.find(id === undefined ? undefined : readServerId(id)));

    // ─── Local window (approvals, folders, MCP servers, audit) ─────────────

    local(LOCAL_CHANNEL.promptCurrent, () => requireTransport().promptCurrent());

    local(LOCAL_CHANNEL.promptAnswer, (id, answer) => {
        const checked = readPromptAnswer(id, answer);

        requireTransport().promptAnswer(checked.id, checked.answer);
    });

    // The passphrase has a channel of its own: it is not an answer, and nothing on the way logs it.
    local(LOCAL_CHANNEL.promptSecret, (id, secret, keep, save) => {
        const checked = readSecretAnswer(id, secret, keep, save);

        requireTransport().promptSecret(checked.id, checked.secret, checked.keep, checked.save);
    });

    local(LOCAL_CHANNEL.promptTouchId, async (id, keep) => {
        const checked = readTouchIdAnswer(id, keep);

        return await requireTransport().promptTouchId(checked.id, checked.keep);
    });

    local(LOCAL_CHANNEL.hostConnect, async (deviceId) => requireTransport().hostConnect(readDeviceId(deviceId), true));

    local(LOCAL_CHANNEL.hostDisconnect, (deviceId) => {
        requireTransport().hostDisconnect(readDeviceId(deviceId));
    });

    local(LOCAL_CHANNEL.hostForgetKey, (deviceId) => {
        requireTransport().hostForgetKey(readDeviceId(deviceId));
    });

    // Local window only: it puts software on a server and removes its older versions, so a page cannot ask for it.
    local(LOCAL_CHANNEL.hostUpgrade, async (deviceId) => requireTransport().hostUpgrade(readDeviceId(deviceId)));

    // The file tree of a connected server. Local window only, and nothing here reaches the agent: what a server
    // lists or holds is its own word, shown as text.
    local(LOCAL_CHANNEL.hostFilesList, async (deviceId, folder, after) =>
        requireTransport().hostFilesList(readDeviceId(deviceId), readServerPath(folder), readAfter(after)),
    );

    // The coding agents of a server and the folders each may work in: approved here, in the local window, and nowhere else.
    local(LOCAL_CHANNEL.hostAcpUpdate, async (deviceId, update) => {
        const id = readDeviceId(deviceId);
        const result = JSON.parse(requireCore().hostAcpUpdate(id, readAcpUpdate(update))) as Pick<AcpView, "agents" | "consents">;

        // A running agent was started under an approval this update may have taken away.
        await state.servers?.closeUnapproved(id, result);

        return result;
    });

    local(LOCAL_CHANNEL.hostFileRead, async (deviceId, file) => requireTransport().hostFileRead(readDeviceId(deviceId), readServerPath(file)));

    // The destination is chosen here, in a native dialog, and never taken from the window: it is a file this
    // process writes. Resolves `null` when the person cancels.
    local(LOCAL_CHANNEL.hostDownload, async (deviceId, folder) => {
        const id = readDeviceId(deviceId);
        const serverPath = readServerPath(folder);
        const dialogOptions = {
            defaultPath: path.join(app.getPath("downloads"), archiveName(serverPath)),
            filters: [{ extensions: ["tar"], name: "tar archive" }],
        };
        const parent = liveLocal();
        const result = parent === undefined ? await dialog.showSaveDialog(dialogOptions) : await dialog.showSaveDialog(parent, dialogOptions);

        return result.canceled || result.filePath === "" ? null : requireTransport().hostDownload(id, serverPath, result.filePath);
    });

    local(LOCAL_CHANNEL.hostRemove, async (deviceId): Promise<ServerRemoval> => {
        const id = readDeviceId(deviceId);
        const server = pairedServers().find((candidate) => candidate.deviceId === id) ?? { deviceId: id, name: id };
        // Held until the core has forgotten the server, not only while its sessions end: a start the backend sends in between would write a record the delete did not see.
        const releaseServer = requireServers().hold([id]);

        try {
            // The server's sessions end while the core still holds its secret: the end of each live turn is signed with it.
            await state.servers?.remove(id);

            // Then the saved agent sessions this app opened there, best effort over the connection that is up: a server that cannot be reached never stops
            // the removal, and the window says so (`removalNote`).
            const savedSessions = await requireSavedSessions().removeServer(server);

            requireTransport().hostRemove(id);
            requireSavedSessions().forgetServer(id);

            return { savedSessions };
        } finally {
            releaseServer();
        }
    });

    // Neore's own agent's saved sessions: local window only, by the app's session id (the id of a record never comes from the window).
    local(LOCAL_CHANNEL.savedSessionForget, async (sessionId) => await requireSavedSessions().forgetSession(requireAcp().savedRecordOf(readSessionId(sessionId))));

    local(LOCAL_CHANNEL.savedSessionsForget, async () => await requireSavedSessions().forgetAllHere());

    local(LOCAL_CHANNEL.hostSavedSessionsForget, async (deviceId) => {
        const id = readDeviceId(deviceId);

        return await requireSavedSessions().forgetAllOn(pairedServers().find((candidate) => candidate.deviceId === id) ?? { deviceId: id, name: id });
    });

    local(LOCAL_CHANNEL.loadWarnings, () => load.current());

    local(LOCAL_CHANNEL.lidAwakeGet, () => lidAwake.view());
    local(LOCAL_CHANNEL.lidAwakeSet, async (isOn) => {
        if (typeof isOn !== "boolean") {
            throw new TypeError("device: the switch for the closed lid must be on or off");
        }

        await lidAwake.set(isOn);
    });

    local(LOCAL_CHANNEL.usageMeasuringGet, () => isMeasuring.get());
    local(LOCAL_CHANNEL.usageMeasuringSet, (isOn) => {
        if (typeof isOn !== "boolean") {
            throw new TypeError("device: the switch for measuring must be on or off");
        }

        isMeasuring.set(isOn);
        usage.setOn(isOn);
    });

    local(LOCAL_CHANNEL.agentUsageGet, (): AgentUsageView => agentUsage?.view() ?? { isDeleting: false, isOn: false, isRunning: false, sources: [] });
    local(LOCAL_CHANNEL.agentUsageSend, async () => await agentUsage?.sendNow());

    local(LOCAL_CHANNEL.settingsGet, () => settingsView());

    /**
     * Ends the sessions of Neore's own agent whose launch policy moved with a settings update (`shellPolicyChange`): a running one keeps the policy it
     * started with, so a change of "Require sandbox" or the network tier, for this computer or a server, ends it. The computer's and the servers' go in parallel.
     */
    const endOutdatedFirstParty = async (before: SettingsView, after: SettingsView): Promise<void> => {
        const moved = shellPolicyChange(before, after);
        const computer = async (): Promise<void> => {
            const view = JSON.parse(requireCore().acpView()) as AcpView;

            await state.acp?.closeFirstParty(view);
        };

        await Promise.all([moved.computer ? computer() : undefined, ...moved.servers.map(async (deviceId) => await state.servers?.closeFirstParty(deviceId))]);
    };

    /**
     * The saved agent sessions of an unpair (`saved-sessions.ts`), kept apart from `apply`: after the servers' sessions ended and before the core forgets
     * them, each server's own ids are deleted over its live connection (best effort); this computer's are written down as pending directly before the
     * unpair and, once it has happened, deleted, the computer's first-party sessions having ended first.
     */
    const removeSavedOnServers = async (): Promise<KeptServer[]> => await requireSavedSessions().removeServers(pairedServers());

    const finishSavedUnpair = async (kept: ReadonlyArray<KeptServer>): Promise<string[]> => await requireSavedSessions().finishUnpair(kept);

    /** An unpair that threw: if it happened, the saved sessions are deleted all the same and the error says what became of them; if not, they are listed again. */
    const savedUnpairFailed = async (error: unknown, unpaired: boolean, kept: ReadonlyArray<KeptServer>): Promise<unknown> => {
        if (state.saved === undefined) {
            return error;
        }

        if (!unpaired) {
            state.saved.cancelUnpair();

            return error;
        }

        // Said either way: a person who reads an error after an unpair should not have to wonder what became of the conversations on this computer.
        const notes = await state.saved.finishUnpair(kept);

        const said = notes.length === 0 ? "Saved agent sessions on this computer were deleted." : notes.join(" ");

        return error instanceof Error ? new Error(`${error.message} ${said}`, { cause: error }) : error;
    };

    /** What else the person has to be told of an unpair that happened and then failed: sign-ins that are still in the browser panel. */
    const withPanelNote = async (failure: unknown, unpaired: boolean): Promise<unknown> => {
        const note = unpaired ? await state.panelCleared : undefined;

        return note !== undefined && failure instanceof Error ? new Error(`${failure.message} ${note}`, { cause: failure }) : failure;
    };

    local(LOCAL_CHANNEL.stopKeyTurns, () => stopOriginWork("api_key"));
    local(LOCAL_CHANNEL.unattendedWork, (agentKey, folderId) => originWork("unattended", sessionsOf(readAgentKey(agentKey), readFolderId(folderId))).length);
    local(LOCAL_CHANNEL.stopUnattendedWork, (agentKey, folderId) => stopOriginWork("unattended", sessionsOf(readAgentKey(agentKey), readFolderId(folderId))));

    local(LOCAL_CHANNEL.settingsUpdate, async (update) => {
        const asked = JSON.parse(readSettingsUpdate(update)) as {
            acpContext?: unknown;
            folderFeatures?: unknown;
            host?: { acpContext?: unknown };
            unattended?: { agentKey?: unknown };
            unpair?: unknown;
        };
        const { acpContext, folderFeatures, host, unattended, unpair } = asked;
        // Which rules an agent can have goes by the name it gave when it started, and only this process heard it.
        const json = JSON.stringify(
            typeof unattended?.agentKey === "string" ? { ...asked, unattended: { ...unattended, agentName: state.acp?.nameOf(unattended.agentKey) } } : asked,
        );
        const enabling = acpContext === true || host?.acpContext === true;

        const apply = async (): Promise<SettingsView> => {
            // The saved agent sessions an unpair could not delete on the servers (`beginSavedUnpair`), whether the unpair has happened, and the guard on the servers.
            let keptOnServers: KeptServer[] = [];
            let unpaired = false;
            let releaseServers = (): void => {};
            let takeBackPanel = (): void => {};
            // What the update answers, and what the cleanup after it has to say: said once the servers are released, outside the handling of a failure.
            let current: SettingsView;
            let notes: string[];

            // Before the first wait of the sweep below: from here no guided message is accepted or released until the unpair has ended.
            if (unpair === true) {
                unpairing = true;
                // A clone or a commit asked under the pairing that is going away is stopped: it must not reach its push once the pairing is gone.
                cloneRuns.abortAll();
                fetchRuns.abortAll();
            }

            try {
                // Unpairing forgets every server and its secret: their sessions end first, while the end of each turn can be signed. Messages
                // held with guidance fail first of all, so their ends are queued while the posters can still sign them, and get time to go out,
                // and a withdrawal that could not be written before is written first: if it cannot be, nothing is cleared and the error says so.
                if (unpair === true) {
                    await Promise.all([state.early?.withdrawContext(CONTEXT_SWITCHED_OFF), state.servers?.withdrawAllContext(CONTEXT_SWITCHED_OFF)]);
                    await state.commands?.settleRevocations();
                    // The computer's own sessions on the organization's model route end and give their tokens back while the core can still sign the revokes;
                    // a session on the person's own keys, and another agent's, keeps running.
                    await (state.acp?.endGatewaySessions() ?? state.gateway?.settleAll());
                    // Held from here to the core's forgetting of the servers, with no await in between (the ends of the withdrawn turns above still need a runtime):
                    // a start accepted after their sessions end would write a record the delete did not see.
                    releaseServers = requireServers().hold();
                    await state.servers?.removeAll();
                    keptOnServers = await removeSavedOnServers();
                    await flushHost();
                }

                // What the shell policy was before: a session of Neore's own agent was started under it.
                const shellBefore = requireTransport().settingsGet();

                // The marker for this computer's saved sessions goes down directly before the unpair, no await in between: an app that quits before it
                // is paired still, and one that quits after it deletes at its next start.
                if (unpair === true) {
                    // What this computer shares was for the account's devices: ended while the core can still sign that it is.
                    state.acp?.unshareAll();
                    requireSavedSessions().beginUnpair();
                    takeBackPanel = options.browser?.owePairing() ?? takeBackPanel;
                }

                // The core emits `changed` itself, so the site resends its manifest (this computer's and each server's, which reports `acpContext`).
                const view = requireTransport().settingsUpdate(json);

                agentUsage?.changed();
                unpaired = unpair === true;

                if (unpaired) {
                    usage.forget();
                }

                // The core knows of no pairing that ended, so nothing is owed.
                if (unpaired && !endAgentsOfOldPairing()) {
                    takeBackPanel();
                }

                // Nobody may finish a sign-in another device started once the person turned that off (or an unpair did).
                if (view.acpRemoteSignIn !== true) {
                    state.signIn?.cancelRemote();
                }

                try {
                    // Guidance off for this computer or a server (switched off, or reset by an unpair): a message still held for its session with
                    // guidance in it is removed and fails, rather than reaching the agent later, and its envelope leaves the command log before
                    // this answers (a write that fails is thrown, so the window says so, and is tried again with the next update). Read from the
                    // settings the core now holds, not from what was asked. What was already handed to a session ran under the setting it was
                    // accepted with (`acp/commands.ts#outcomeOf`).
                    await Promise.all([
                        view.acpContext === true ? undefined : state.early?.withdrawContext(CONTEXT_SWITCHED_OFF),
                        ...view.hosts.map(async (server) =>
                            server.acpContext === true ? undefined : await state.servers?.withdrawContext(server.deviceId, CONTEXT_SWITCHED_OFF),
                        ),
                    ]);
                    await state.commands?.settleRevocations();
                } finally {
                    // Their own work: neither waits for the other, and a failure of one does not skip the other.
                    await Promise.all([
                        endOutdatedFirstParty(shellBefore, view),
                        (async () => {
                            // A folder's worktrees switch was turned off, or an unpair switched them all off: the sessions that work in a worktree
                            // end first, as the core no longer covers their folder.
                            if (folderFeatures !== undefined || unpair === true) {
                                const covered = JSON.parse(requireCore().acpView()) as AcpView;

                                // A commit under way in such a worktree stops with them: its later git steps do not start.
                                stopUnapprovedCommits(covered);
                                await state.acp?.closeUnapproved(covered);

                                // An unpair keeps the consents but ends the account's: all copies go. A folder's switch withdraws no approval.
                                if (unpair === true) {
                                    await dropCheckpointStores(new Set());
                                }
                            }

                            // A server's shared folders may have shrunk, and the core dropped the approvals outside them: the agents that were started
                            // under those approvals stop. The settings are saved, so this does not wait on the command log being written.
                            await state.servers?.reviewApprovals();
                        })(),
                    ]);
                }

                // The answer is read again: the one the update returned is from before the cleanup above, which can have taken long
                // enough for a pairing or another update to change a switch, and the window draws what this says.
                current = settingsView();

                // What the unpair could not clean up: the checkpoint copies, and the saved agent sessions (`finishSavedUnpair`).
                notes = [takeCheckpointNote(), ...unpair === true ? [await state.panelCleared, ...await finishSavedUnpair(keptOnServers)] : []].filter((note) => note !== undefined);
            } catch (error) {
                if (!unpaired) {
                    takeBackPanel();
                }

                // Whatever failed after the marker, this computer's saved sessions have an owner: deleted if the unpair happened, listed again if not.
                throw await withPanelNote(await savedUnpairFailed(error, unpaired, keptOnServers), unpaired);
            } finally {
                releaseServers();

                if (unpair === true) {
                    options.quotas?.clear();
                    unpairing = false;
                }

                // Again: the sessions of that pairing have ended only now.
                if (unpaired) {
                    usage.forget();
                    // A computer that is still paired goes on from its sums: without them, what follows would look like a whole session's.
                    options.estimates?.clear();
                }
            }

            if (notes.length > 0) {
                throw new Error(notes.join(" "));
            }

            return current;
        };

        // An unpair does not overlap a pairing: it drains first, so it cannot clear the pairing that lands meanwhile, and that one waits.
        if (unpair === true) {
            return await exclusive(apply);
        }

        // Guidance is not switched on while a withdrawn message could still be replayed from the command log: a withdrawal that could not be
        // written is written again first, and the check and the switch run in turn with the pairings, an unpair and the other switches.
        const enable = async (): Promise<SettingsView> => {
            try {
                await recovery;
                await state.commands?.verifyLog();
                await state.commands?.settleRevocations();
            } catch (error) {
                throw new Error(
                    `guidance stays off until the command log has been recovered and a message that was withdrawn is removed from it: ${(error as Error).message}`,
                    {
                        cause: error,
                    },
                );
            }

            return await apply();
        };

        return enabling ? await exclusive(enable) : await apply();
    });

    local(LOCAL_CHANNEL.pickFolder, async () => {
        const dialogOptions = { properties: ["openDirectory" as const] };
        const parent = liveLocal();
        const result = parent === undefined ? await dialog.showOpenDialog(dialogOptions) : await dialog.showOpenDialog(parent, dialogOptions);

        return result.canceled ? null : (result.filePaths[0] ?? null);
    });

    // A native dialog, so the page cannot draw a confirmation that looks like one.
    local(LOCAL_CHANNEL.confirm, async (message) => {
        // A message that is not shown whole is not confirmed: an empty dialog with OK as the default would approve nothing readable.
        if (typeof message !== "string" || message.length > 1000) {
            return false;
        }

        const dialogOptions = { buttons: ["Cancel", "OK"], cancelId: 0, defaultId: 1, message, type: "question" as const };
        const result = await showNative(liveLocal(), dialogOptions);

        return result.response === 1;
    });

    local(LOCAL_CHANNEL.auditTail, () => requireTransport().auditTail());

    // ─── Coding agents (ACP): registered, started and driven from this window only ─────

    local(LOCAL_CHANNEL.acpView, () => JSON.parse(requireCore().acpView()) as AcpView);

    /** The person's word on a project, or `false` when they declined. */
    const askToTrust = async (question: MessageBoxOptions | TrustQuestion): Promise<boolean> => {
        const { response } = await showNative(liveLocal(), question);

        return response === 1;
    };

    /** `look` is what the person was shown: that, and nothing that came after it, is what a yes covers for what nobody typed. */
    const trustProject = (folderId: string, look: ProjectLook | false): AcpView => {
        const update: TrustProjectUpdate = {
            ...look !== false && look.files && { files: look.files },
            folderId,
            op: "trustProject",
            trusted: look !== false,
        };

        return JSON.parse(requireCore().acpUpdate(JSON.stringify(update))) as AcpView;
    };

    /** All that the core finds in an approved folder now. It walks the whole project, which can take a while. */
    const lookAtProject = async (folderId: string): Promise<ProjectLook> => JSON.parse(await requireCore().acpProjectLookAsync(folderId)) as ProjectLook;

    /** Whether work that nobody typed may come to this folder: from an API key, or while the person is away. */
    const takesUntyped = (folderId: string): boolean => {
        const { keyStarts } = JSON.parse(requireCore().settingsGet()) as SettingsView;
        const { consents } = JSON.parse(requireCore().acpView()) as AcpView;

        return keyStarts || consents.some((consent) => consent.folderId === folderId && consent.startsUnattended !== undefined);
    };

    /**
     * What the question about a project names, and what a yes to it trusts. Files are kept for what nobody typed alone, so while nothing of the kind may come here the
     * question is made of what a start is refused for, which is known at once.
     */
    const lookToAsk = async (folderId: string): Promise<ProjectLook> =>
        (takesUntyped(folderId) ? await lookAtProject(folderId) : { places: JSON.parse(await requireCore().acpProjectSettingsAsync(folderId)) as string[] });

    const questionAbout = (folder: string, { files, places }: ProjectLook): TrustQuestion =>
        trustQuestion(folder, places.join(", "), files === undefined ? {} : { forOrigins: files === null ? "unread" : "kept" });

    /** The same for a server; "" as well when it is not connected or is too old to say, and the question is then worded without them. */
    const serverFiles = async (deviceId: string, folderId: string): Promise<string> => {
        try {
            return (JSON.parse(await requireCore().hostProjectSettings(deviceId, folderId)) as string[]).join(", ");
        } catch {
            return "";
        }
    };

    /**
     * Runs `start` in an approved folder; when the core refuses it because the project is not trusted, asks once and starts again. Without the
     * person's yes the refusal stands.
     */
    const withTrust = async <Result>(folder: string, start: () => Promise<Result>): Promise<Result> => {
        try {
            return await start();
        } catch (error) {
            const consent = isRefusedHere(error) ? (JSON.parse(requireCore().acpView()) as AcpView).consents.find((candidate) => candidate.folderPath === folder) : undefined;

            if (consent === undefined) {
                throw error;
            }

            // The refusal's own names, for a project that cannot be looked at or changed meanwhile.
            const refused: ProjectLook = { places: [refusedFiles(error)] };
            let look = refused;

            try {
                const found = await lookToAsk(consent.folderId);

                look = found.places.length > 0 ? found : { ...found, ...refused };
            } catch (error_) {
                console.error("[neore-desktop] a project could not be looked at for the question about it:", (error_ as Error).message);
            }

            if (!(await askToTrust(questionAbout(consent.folderPath, look)))) {
                throw error;
            }

            trustProject(consent.folderId, look);

            return await start();
        }
    };

    /** Trusts a project of this computer after the question, or takes it back. One that is trusted already is asked about by what is new. Answers whether it is trusted now. */
    const trustHere = async (id: string, trusted: boolean): Promise<boolean> => {
        const view = JSON.parse(requireCore().acpView()) as AcpView;
        const consent = view.consents.find((candidate) => candidate.folderId === id);

        if (consent === undefined) {
            throw new Error("that folder is not approved for any agent");
        }

        if (!trusted) {
            trustProject(id, false);

            return false;
        }

        const wasTrusted = view.folderFeatures?.[id]?.agentSettings === true;
        const look = wasTrusted ? await lookAtProject(id) : await lookToAsk(id);

        if (wasTrusted && look.files !== null && (look.news ?? look.places).length === 0) {
            await askToTrust({ buttons: ["OK"], detail: consent.folderPath, message: NOTHING_NEW, type: "info" });

            return true;
        }

        const question = look.news === undefined || look.news.length === 0 ? questionAbout(consent.folderPath, look) : changesQuestion(consent.folderPath, look.news, look.files !== null);

        // Declining leaves it as it was.
        if (await askToTrust(question)) {
            trustProject(id, look);

            return true;
        }

        return wasTrusted;
    };

    local(LOCAL_CHANNEL.acpTrustProject, async (folderId, trusted, deviceId) => {
        if (typeof trusted !== "boolean") {
            throw new TypeError("device: trust is invalid");
        }

        const id = readFolderId(folderId);

        if (deviceId === undefined) {
            return await trustHere(id, trusted);
        }

        const server = readDeviceId(deviceId);
        const host = requireTransport().settingsGet().hosts.find((candidate) => candidate.deviceId === server);
        const consent = host?.acpConsents.find((candidate) => candidate.folderId === id);

        if (host === undefined || consent === undefined) {
            throw new Error("that folder is not approved for any agent on this server");
        }

        const isTrusted = trusted && (await askToTrust(trustQuestion(consent.folderPath, await serverFiles(server, id), { server: host.name })));
        const update: TrustProjectUpdate = { folderId: id, op: "trustProject", trusted: isTrusted };

        requireCore().hostAcpUpdate(server, JSON.stringify(update));

        return isTrusted;
    });

    const updateAcp = async (update: string): Promise<AcpView> => {
        const parsed = JSON.parse(update) as AcpUpdate;
        const { agentKey, key, op } = parsed as { agentKey?: string; key?: string; op?: string };

        // Refused before anything is saved: a sign-out is checking the account on the command or variables it would change.
        state.acp?.refuseUpdateWhileSigningOut(parsed);

        const viewBefore = JSON.parse(requireCore().acpView()) as AcpView;
        const view = JSON.parse(requireCore().acpUpdate(update)) as AcpView;

        stopUnapprovedCommits(view);

        // A plan in flight holds the variables as they were.
        if (op === "setEnv" || op === "removeEnv") {
            state.acp?.environmentChanged(agentKey);
        }

        // What an agent reported says nothing about a different program.
        if (key !== undefined && (op === "saveAgent" || op === "removeAgent")) {
            state.acp?.forgetReport(key);
            options.quotas?.forget(key);
        }

        // A running agent was started under an approval this update may have taken away.
        await state.acp?.closeUnapproved(view);
        // The cleanup card lists only worktrees of approved folders: the window reads it again.
        send(state.local?.webContents, LOCAL_EVENT.acp);

        // A folder that was approved or had a worktree before, and has neither now, loses its copies: a revoke, a removed agent. A folder an agent's
        // update took the approval of, and that still has worktrees, waits to be approved again (the core keeps them), so its copies stay.
        await dropWithdrawnStores(foldersInUse(viewBefore), foldersInUse(view));

        // The variables for every agent reach a server's agents as well, and the core drops their approvals the same way.
        await state.servers?.reviewApprovals();
        raiseCheckpointCleanupFailure();

        return view;
    };

    /** An update from the window, and the question about the project's own agent settings that follows a folder's first approval. */
    const updateAndAsk = async (update: string): Promise<AcpView> => {
        const known = new Set((JSON.parse(requireCore().acpView()) as AcpView).consents.map((consent) => consent.folderId));
        const view = await updateAcp(update);
        // Asked right after a folder's first approval, while the person has it in mind, and not first when a start from elsewhere is refused.
        const added = view.consents.find((consent) => !known.has(consent.folderId));

        if (added === undefined) {
            return view;
        }

        try {
            const look = await lookToAsk(added.folderId);

            return look.places.length > 0 && (await askToTrust(questionAbout(added.folderPath, look))) ? trustProject(added.folderId, look) : view;
        } catch (error) {
            // The approval is saved whatever became of the question, which a start asks again.
            console.error("[neore-desktop] a project's agent settings could not be asked about:", (error as Error).message);

            return view;
        }
    };

    local(LOCAL_CHANNEL.acpUpdate, (update) => updateAndAsk(readAcpUpdate(update)));

    // A registered worktree, by the folder's id and its own: the path, the repository and the container are the core's, never the window's.
    local(LOCAL_CHANNEL.acpWorktreeOpen, async (folderId, id) => {
        const worktree = registeredWorktree(JSON.parse(requireCore().acpView()) as AcpView, readFolderId(folderId), readWorktreeId(id));

        if (worktree === undefined) {
            throw new Error("That worktree is not registered.");
        }

        await revealFolder(worktree.path, (folder) => shell.showItemInFolder(folder));
    });

    // Removed through the cleanup's own path: inside the worktree's lock, only while nothing runs there, and the backend is told what became of it.
    local(LOCAL_CHANNEL.acpWorktreeRemove, async (folderId, id) => await requireSweep().removeNow(readFolderId(folderId), readWorktreeId(id)));

    /** What the window shows of the cleanup: worktrees kept for unsaved work, and those no chat is known for. `dev` says the development build, which can move the cleanup's clock. */
    local(LOCAL_CHANNEL.acpWorktreeCleanup, () => {
        return { ...requireSweep().view(), dev: !app.isPackaged };
    });

    // "Keep": the person's word that a worktree stays. The window names the ids; nothing else.
    local(LOCAL_CHANNEL.acpWorktreeKeep, async (folderId, id) => {
        await requireSweep().keep(readFolderId(folderId), readWorktreeId(id));
    });

    // A native dialog worded here from the core's own list (the branch), so the page cannot draw one that says something else.
    local(LOCAL_CHANNEL.acpWorktreeCommitRemove, async (folderId, id) => {
        const wanted = registeredWorktree(JSON.parse(requireCore().acpView()) as AcpView, readFolderId(folderId), readWorktreeId(id));

        if (wanted === undefined) {
            return { message: "That worktree is not registered.", status: "refused" };
        }

        const dialogOptions = {
            buttons: ["Cancel", "Commit and remove"],
            cancelId: 0,
            defaultId: 0,
            detail: "Everything that changed or is new in it, except files the repository ignores, is committed to that branch, and the folder is removed. The repository's own commit hooks run, as for any commit here. Nothing is pushed. If the commit is refused, or a file the repository ignores is left outside installed packages and marked caches, the folder stays.",
            message: `Commit the work in the worktree on branch ${wanted.branch} and remove it?`,
            noLink: true,
            type: "question" as const,
        };
        const answered = await showNative(liveLocal(), dialogOptions);

        return answered.response === 1 ? await requireSweep().commitAndRemove(wanted.folderId, wanted.id) : { message: "Cancelled.", status: "refused" };
    });

    // Development builds only: the cleanup as if it were `asOf`, to see a removal that is a week away. The signed time stays the real one.
    local(LOCAL_CHANNEL.acpWorktreeRunCleanup, async (asOf) => {
        if (app.isPackaged) {
            throw new Error("device: not available in this build");
        }

        await requireSweep().run({ asOf: readCleanupClock(asOf) });

        return { ...requireSweep().view(), dev: true };
    });

    // The registry is read when the window searches, never otherwise: there is no timer and no check of installed
    // agents against it, so nothing updates an agent but an install the user confirms again.
    const requireRegistry = (): AgentRegistry => {
        state.registry ??= new AgentRegistry({ fetch: options.fetch, hasNpmTools: () => findNodeTools() !== undefined, hasUv: () => findUv() !== undefined, supported: acpSupported });

        return state.registry;
    };

    local(LOCAL_CHANNEL.acpRegistrySearch, (query) => requireRegistry().search(readSearchQuery(query)));

    local(LOCAL_CHANNEL.acpRegistryInstall, async (id, version) => {
        state.installer ??= new AgentInstaller({
            // A native dialog worded here from the registry entry, not by the window.
            confirm: async ({ detail, message }) => await askNative({ accept: "Install", detail, message }),
            core: requireCore,
            fetch: options.fetch,
            registry: requireRegistry(),
        });

        const key = readAgentKey(id);
        const { installer } = state;
        const install = async (): Promise<AcpView | null> => await installer.install(key, readAgentVersion(version));
        // An install changes the program a sign-out checks the account of: refused during one, and one waits for it. Always
        // through the manager, even before anything else made it, or a sign-out started meanwhile would not see the install.
        let view: AcpView | null;

        inFlight.installs += 1;

        try {
            view = await requireAcp().usingAgent(key, install);
        } finally {
            inFlight.installs -= 1;
        }

        if (view !== null) {
            state.acp?.forgetReport(key);
            // A reinstall drops the folder approvals of the old version; a running session was started under them.
            stopUnapprovedCommits(view);
            await state.acp?.closeUnapproved(view);
            // Only now, with nothing running from it, does the old version's folder go.
            requireCore().acpInstallPrune(key);
            // The cleanup card lists only worktrees of approved folders: the window reads it again.
            send(state.local?.webContents, LOCAL_EVENT.acp);
        }

        return view;
    });

    local(LOCAL_CHANNEL.acpProbe, (agentKey) => requireAcp().probe(readAgentKey(agentKey)));

    const requireSignIn = (): AgentSignIn => {
        const { terminal } = options;

        state.signIn ??= new AgentSignIn({
            agents: requireAcp(),
            folder: path.join(app.getPath("userData"), "acp-sign-in"),
            onChange: () => send(state.local?.webContents, LOCAL_EVENT.acp),
            openLink: options.openLink,
            // The agent's own login command runs in the app's terminal, where this computer has one.
            terminal: terminal?.availability.available === true ? { open: async (login) => await terminal.openLogin(login) } : undefined,
        });

        return state.signIn;
    };

    const remoteAuth = new RemoteAuth(requireSignIn);

    local(LOCAL_CHANNEL.acpSignInStatus, (agentKey) => requireSignIn().status(readAgentKey(agentKey)));

    local(LOCAL_CHANNEL.acpSignOut, async (agentKey) => {
        const key = readAgentKey(agentKey);

        try {
            return await requireSignIn().signOut(key);
        } finally {
            // Last, once the agent's sessions are closed: one of them could still report the old account's plan until then.
            options.quotas?.forget(key);
        }
    });

    // The sign-in link is the agent's word: the window names an agent and a method, never a link, and main opens only the link it holds.
    local(LOCAL_CHANNEL.acpSignInStart, (agentKey, methodId) => {
        const key = readAgentKey(agentKey);

        // The account it signs in to may be another one: what the last one used says nothing about it.
        options.quotas?.forget(key);

        return requireSignIn().start(key, readSignInMethodId(methodId));
    });

    local(LOCAL_CHANNEL.acpSignInAttempts, () => requireSignIn().attemptsNow());

    local(LOCAL_CHANNEL.acpSignInCancel, (agentKey) => requireSignIn().cancel(readAgentKey(agentKey)));

    local(LOCAL_CHANNEL.acpSignInOpen, (agentKey) => {
        requireSignIn().open(readAgentKey(agentKey));
    });

    local(LOCAL_CHANNEL.acpReports, () => requireAcp().allReports());
    local(LOCAL_CHANNEL.unattendedRules, (agentKey) => {
        const key = readAgentKey(agentKey);

        return JSON.parse(requireCore().unattendedRulesOf(key, requireAcp().nameOf(key) ?? null)) as UnavailableRules;
    });

    local(LOCAL_CHANNEL.acpImportList, (agentKey, folder) => {
        const [key, cwd] = [readAgentKey(agentKey), readFolder(folder)];

        return withTrust(cwd, async () => await requireImporter().list(key, cwd));
    });

    local(LOCAL_CHANNEL.acpImport, (agentKey, folder, nativeSessionId, title) => {
        const [key, cwd, saved, named] = [readAgentKey(agentKey), readFolder(folder), readNativeSessionId(nativeSessionId), readSessionTitle(title)];

        return withTrust(cwd, async () => await requireImporter().import(key, cwd, saved, named));
    });

    local(LOCAL_CHANNEL.acpStart, async (agentKey, folder) => {
        const key = readAgentKey(agentKey);
        const agent = (JSON.parse(requireCore().acpView()) as AcpView).agents.find((candidate) => candidate.key === key);

        if (agent === undefined) {
            throw new Error("that agent is not registered");
        }

        const cwd = readFolder(folder);

        return await withTrust(cwd, async () => await requireAcp().startSession(key, agent.label, cwd));
    });

    local(LOCAL_CHANNEL.acpPermissions, () => JSON.parse(requireCore().acpPermissions()) as PermissionView[]);

    // Rust decides what an answer may be: the agent's own allow-once or reject-once option, for a request still
    // waiting. Nothing here, and nothing the window sends, can choose an "always" option.
    local(LOCAL_CHANNEL.acpPermissionAnswer, (id, optionId) => requireCore().acpPermissionAnswer(readRequestId(id), readOptionId(optionId)));

    local(LOCAL_CHANNEL.acpPermissionDecline, (id) => requireCore().acpPermissionDecline(readRequestId(id)));

    local(LOCAL_CHANNEL.acpPermissionAnswerBatch, (ids) => requireCore().acpPermissionAnswerBatch(readRequestIds(ids)));

    local(LOCAL_CHANNEL.acpQuestions, () => JSON.parse(requireCore().acpQuestions()) as QuestionView[]);

    // Rust checks every answer against the question that is still waiting; the first one wins, from this window or from the web.
    local(LOCAL_CHANNEL.acpQuestionAnswer, (id, answers) => requireCore().acpQuestionAnswer(readRequestId(id), JSON.stringify(readQuestionAnswers(answers))));

    local(LOCAL_CHANNEL.acpQuestionDecline, (id) => requireCore().acpQuestionDecline(readRequestId(id)));

    local(LOCAL_CHANNEL.acpSessions, () => requireAcp().summaries());

    // Local window only, like the approvals: no page, backend call or ACP command can list or stop a session's servers.
    local(LOCAL_CHANNEL.acpPorts, (id) => requireAcp().ports(readSessionId(id)));

    local(LOCAL_CHANNEL.acpPortStop, (id, pid, startedAt, name) => requireAcp().stopPort(readSessionId(id), readPortTarget(pid, startedAt, name)));

    // Local window only, like the ports: the background processes of Neore's own agent (its `s4b` arm). The window names a session and a
    // process handle the agent gave it; the manager asks the agent itself, so no page, backend call or ACP command can list or stop one.
    local(LOCAL_CHANNEL.acpProcesses, (id) => requireAcp().backgroundProcesses(readSessionId(id)));

    local(LOCAL_CHANNEL.acpProcessStop, (id, process) => requireAcp().stopBackgroundProcess(readSessionId(id), readProcessHandle(process)));

    // Local window only, like the ports list: no page, backend call or ACP command can open a preview. The request names a process and
    // a port; the manager re-checks both and builds the address itself.
    local(LOCAL_CHANNEL.acpPreviewOpen, async (id, pid, startedAt, name, port) => await requireAcp().openPreview(readSessionId(id), readPreviewRequest(pid, startedAt, name, port)));

    local(LOCAL_CHANNEL.acpPreviewClose, (id) => requireAcp().closePreview(readSessionId(id)));

    // Sharing an open preview: this window only, like opening it, and a question of the system's on top (`sharePreview`).
    // `null` in a build without a relay, where there is nothing to switch.
    local(LOCAL_CHANNEL.previewDirectGet, () => (previewDomain() === undefined ? null : options.directPreviews?.get() === true));
    local(LOCAL_CHANNEL.previewDirectSet, (isOn) => {
        if (typeof isOn !== "boolean") {
            throw new TypeError("the switch for direct connections must be on or off");
        }

        options.directPreviews?.set(isOn);
        // Not waited for: what is shared now changes at once, and the switch is saved either way.
        state.acp?.directPreviewsChanged();
    });
    local(LOCAL_CHANNEL.acpPreviewShareOffered, () => requireAcp().canSharePreviews);
    local(LOCAL_CHANNEL.acpPreviewShare, async (id) => await requireAcp().sharePreview(readSessionId(id)));
    local(LOCAL_CHANNEL.acpPreviewUnshare, (id) => requireAcp().unsharePreview(readSessionId(id)));

    local(LOCAL_CHANNEL.acpSession, (id) => requireAcp().snapshot(readSessionId(id)));
    // The one way to change an agent's mode: from this window. The web and the phone are refused (`AgentSession.setRemoteOption`).
    local(LOCAL_CHANNEL.acpSessionMode, async (id, mode) => {
        await requireAcp().pickMode(readSessionId(id), readModeId(mode));
    });

    // A prompt typed in this window waits for the backend's word on a fork of the chat (`AcpManager.sendLocal`); the page sees the refusal's own words.
    // One that holds words from elsewhere (given back from the web, say) is no more the person's than the same words sent from there: the agent takes it as written.
    local(LOCAL_CHANNEL.acpSend, async (id, prompt, typed) => await requireAcp().sendLocal(readSessionId(id), readPrompt(prompt), { typed: typed === true }));

    local(LOCAL_CHANNEL.acpCancel, (id) => {
        const sessionId = readSessionId(id);

        state.setup?.stop(sessionId);
        requireAcp().cancel(sessionId);
    });

    local(LOCAL_CHANNEL.acpClose, async (id) => {
        const sessionId = readSessionId(id);

        state.setup?.stop(sessionId);
        await requireAcp().close(sessionId);
    });

    local(LOCAL_CHANNEL.acpForget, (id) => requireAcp().remove(readSessionId(id)));

    // Hooks are repository content: only this window reads them in full, approves one file (by its hash) or runs a manual one.
    local(LOCAL_CHANNEL.acpHooks, (id) => requireAcp().hooks(readSessionId(id)));

    local(LOCAL_CHANNEL.acpHooksApprove, (id, hash) => requireAcp().approveHooks(readSessionId(id), readHooksHash(hash)));

    local(LOCAL_CHANNEL.acpHooksRevoke, (id) => requireAcp().revokeHooks(readSessionId(id)));

    // As for hooks: the setup script is repository content, so only this window reads it in full and approves one version by its hash.
    local(LOCAL_CHANNEL.acpSetup, async (folderId) => await requireSetup().view(setupFolderOf(folderId)));

    local(LOCAL_CHANNEL.acpSetupApprove, async (folderId, hash) => {
        // The hash first: what is no hash is refused before the folder is even looked up.
        const shownHash = readSetupHash(hash);

        await requireSetup().approve(setupFolderOf(folderId), shownHash);
    });

    local(LOCAL_CHANNEL.acpSetupRevoke, async (folderId) => await requireSetup().revoke(setupFolderOf(folderId)));

    local(LOCAL_CHANNEL.acpSetupHold, (folderId, hold) => {
        if (typeof hold !== "boolean") {
            throw new TypeError("device: the choice to wait must be on or off");
        }

        requireSetup().setHold(setupFolderOf(folderId), hold);
    });

    local(LOCAL_CHANNEL.acpHookRun, (id, hookId, hash) => requireAcp().runHook(readSessionId(id), readHookId(hookId), readHooksHash(hash)));

    // The terminal is the user's own shell, opened by a click in this window. The folder is checked by the terminal module.
    local(LOCAL_CHANNEL.terminalAvailability, () => options.terminal?.availability ?? { available: false, reason: "The terminal is not available." });
    local(LOCAL_CHANNEL.terminalSshAvailability, () => options.terminal?.sshAvailability ?? { available: false, reason: "The terminal is not available." });

    local(LOCAL_CHANNEL.openTerminal, async (folder) => {
        if (options.terminal === undefined) {
            throw new Error("The terminal is not available.");
        }

        if (folder !== null && typeof folder !== "string") {
            throw new Error("device: folder is invalid");
        }

        await options.terminal.open(folder);
    });

    // The text goes to the clipboard only from this window, built from an allow-list (see diagnostics.ts).
    local(LOCAL_CHANNEL.filesGoOnWithout, () => goOnWithout());
    local(LOCAL_CHANNEL.copyDiagnostics, async (deviceId) => {
        const view = requireTransport().settingsGet();
        const context = {
            appVersion: app.getVersion(),
            arch: arch(),
            electronVersion: process.versions.electron,
            home: homedir(),
            now: new Date(),
            osRelease: release(),
            platform: platform(),
        };
        const text = deviceId === undefined ? deviceDiagnostics(view, context) : serverDiagnostics(view, readDeviceId(deviceId), context);

        if (text === null) {
            throw new Error("That server is not on this computer.");
        }

        // Awaited: a copy that failed must reach the window that asked, not be reported as done.
        await clipboard.writeText(text);
    });

    // A shell on a paired server: connecting it first is what asks to trust its key, so a server that is not trusted
    // gets no window. The shell itself is the terminal module's, and rides the connection this opens.
    local(LOCAL_CHANNEL.openHostTerminal, async (deviceId) => {
        if (options.terminal === undefined) {
            throw new Error("The terminal is not available.");
        }

        const id = readDeviceId(deviceId);
        const host = requireTransport()
            .settingsGet()
            .hosts.find((candidate) => candidate.deviceId === id);

        if (host === undefined) {
            throw new Error("device: that server is not paired with this computer");
        }

        await options.terminal.openSsh({
            args: () => requireTransport().hostTerminal(id),
            attach: () => requireTransport().hostTerminalAttach(id),
            closeForwards: async () => await requireTransport().hostForwardClose(id),
            deviceId: id,
            forward: async (port) => await requireTransport().hostForward(id, port),
            label: `${host.user}@${host.address}`,
        });
    });

    return state.transport !== undefined;
};

/** The one line a notification shows for a prompt. */
const promptSummary = ({ body }: Prompt): string => {
    switch (body.kind) {
        case "call": {
            if (isSettingsRequest(body.tool)) {
                return promptHeading(body.tool, body.host);
            }

            return `${body.tool}${body.host === undefined ? "" : ` on ${body.host}`} — ${body.threadTitle}`;
        }
        case "hostConnect": {
            return `Connect to ${body.user}@${body.address}?`;
        }
        case "hostKey": {
            return `Trust the key of ${body.host}?`;
        }
        case "hostKeyChanged": {
            return `The key of ${body.host} changed`;
        }
        case "hostPairing": {
            return `Add the server ${body.name}`;
        }
        case "passphrase": {
            return `A key passphrase for ${body.host}`;
        }
        case "sudo": {
            return `${body.agent} asks for your password`;
        }
        default: {
            return "Confirm pairing this computer";
        }
    }
};

export interface DeviceIpcOptions {
    /** The makers' price list, which the count of what coding agents used needs (`agent-usage/sender.ts`). Without it nothing is counted. */
    agentPrices?: Pick<AgentPrices, "list">;
    /** The browser panel, whose switch is in the device window. Absent in tests that do not cover it. */
    browser?: Pick<Browser, "agent" | "clearProfile" | "enabled" | "forgetPairing" | "importCookies" | "importSources" | "owePairing" | "ownedBy" | "profiles" | "recordings" | "setEnabled">;
    /** Whether this computer and the person's others connect directly for a shared preview. */
    directPreviews?: DirectSetting;
    /** About what the sessions of agents that name no cost cost (`acp/cost-estimate.ts`). */
    estimates?: CostEstimates;
    /** Replaces `fetch` for the registry and its downloads; tests only. */
    fetch?: typeof fetch;
    /** True when the sender is the site's main window (see `trust.ts`). */
    isTrusted: (event: IpcMainInvokeEvent) => boolean;
    /** Shows one of the shell's own notices (`notifier.ts`); a click runs `open`. Absent in tests that do not cover it. */
    notify?: (title: string, body: string, open: () => void) => void;
    /** Called once the core has loaded, with what the shell knows of this computer's shared folders (`open-folder.ts`). */
    onFolders?: (folders: LocalFolders) => void;
    /** Called once the core has loaded, with the resets of the Codex agents here (`acp/codex-resets.ts`). Needs `quotas`. */
    onResets?: (resets: CodexResets) => void;
    /** Called once the core has loaded, with what a quit would stop right now, in words for the person (`quit-guard.ts`). */
    onRunningWork?: (running: () => string[]) => void;
    /** Called with the promise of the start-up cleanup (the retry of marked deletes, then the worktree sweep's start), which never rejects; tests only. */
    onStartCleanup?: (cleaned: Promise<void>) => void;
    /** Called once the core has loaded, with what the coding agents used here in their five hours (`agent-usage/window.ts`). */
    onUsageWindow?: (usageWindow: AgentUsageWindow) => void;
    /** Opens an agent's sign-in link in the system browser, after the person clicked Open. It must take `https` only and log nothing of the link. Absent in tests that do not cover it. */
    openLink?: (url: string) => void;
    /** Electron's `powerMonitor`. When the computer wakes from sleep the agents' posts go at once, not after their timers. Absent in tests that do not cover it. */
    power?: Pick<PowerMonitor, "isOnBatteryPower" | "on">;
    /** Keeps what the agents say is used of their plans (`acp/quota.ts`). Absent in tests that do not cover it. */
    quotas?: AgentQuotas;
    /** The simulator window, opened from the device window. Absent in tests that do not cover it. */
    simulators?: Pick<SimulatorPanel, "agent" | "forgetAgents" | "open">;
    /** Opens a terminal from the device window. Absent in tests that do not cover it. */
    terminal?: TerminalOpener;
}
