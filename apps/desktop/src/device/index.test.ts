/**
 * The device IPC boundary, through the real `registerDeviceIpc` with `electron`
 * and the addon mocked. The cases are the security decisions: who may call the
 * relay, who may call the local window's commands, where events go, and what
 * happens to a prompt when its window closes.
 */
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { CostEstimates } from "../acp/cost-estimate";
import { LEFT_BEHIND } from "../acp/early-sends";
import type { LoginLaunch, SshTerminal } from "../terminal/index";
import { isTrustedUrl } from "../trust.js";
import type { DeviceIpcOptions } from "./index";

type Frame = { url: string };
type WebContents = {
    destroy: () => void;
    destroyed: boolean;
    isDestroyed: () => boolean;
    mainFrame: Frame;
    on: (event: string, listener: (...args: never[]) => void) => void;
    once: (event: string, listener: () => void) => void;
    removeListener: (event: string, listener: (...args: never[]) => void) => void;
    send: ReturnType<typeof vi.fn>;
};
type IpcEvent = { sender: WebContents; senderFrame: Frame | null };

const fake = vi.hoisted(() => {
    return {
        appListeners: new Map<string, (() => void)[]>(),
        clipboardWrite: vi.fn(async (_text: string) => {}),
        coreEmit: undefined as undefined | ((json: string) => void),
        coreImpl: undefined as undefined | Record<string, ReturnType<typeof vi.fn>>,
        coreThrows: false,
        handlers: new Map<string, (...args: unknown[]) => unknown>(),
        notifications: [] as { body?: string; title: string }[],
        /** `app.isPackaged`: a development build can move the worktree cleanup's clock, a packaged one cannot. */
        packaged: false,
        /** Makes the command log's next temporary file refuse to open, so its write fails. */
        refuseReceiptWrites: false,
        /** `app.getPath("userData")`: a real folder, since coding-agent commands write their receipts there. */
        userData: "",
        windows: [] as { close: () => void; webContents: WebContents }[],
    };
});

vi.mock("node:fs/promises", async (importOriginal) => {
    const original = await importOriginal<typeof import("node:fs/promises")>();

    return {
        ...original,
        open: (async (...arguments_: Parameters<typeof original.open>) => {
            if (fake.refuseReceiptWrites && String(arguments_[0]).includes("acp-host-receipts.json") && String(arguments_[0]).endsWith(".tmp")) {
                throw new Error("ENOSPC");
            }

            return await original.open(...arguments_);
        }) as typeof original.open,
    };
});

vi.mock("electron", () => {
    const contentsOf = (): WebContents => {
        const contents: WebContents = {
            destroy: () => {},
            destroyed: false,
            isDestroyed: () => contents.destroyed,
            mainFrame: { url: "file:///app/device.html" },
            on: () => {},
            once: () => {},
            removeListener: () => {},
            send: vi.fn(),
        };

        return contents;
    };

    // A constructor function returning an object hands that object back as the instance.
    const BrowserWindow = function () {
        const listeners = new Map<string, () => void>();
        const win = {
            close() {
                win.destroyed = true;
                listeners.get("closed")?.();
            },
            destroyed: false,
            focus: (): void => {},
            isDestroyed: (): boolean => win.destroyed,
            isMinimized: (): boolean => false,
            loadFile: (): Promise<void> => Promise.resolve(),
            on: (event: string, listener: () => void): void => {
                listeners.set(event, listener);
            },
            restore: (): void => {},
            show: (): void => {},
            webContents: Object.assign(contentsOf(), { on: vi.fn(), setWindowOpenHandler: vi.fn() }),
        };

        fake.windows.push(win);

        return win;
    };

    const NotificationStub = function (options: { body?: string; title: string }) {
        fake.notifications.push(options);

        return { options, show: () => {} };
    };

    return {
        app: {
            getPath: () => fake.userData,
            getVersion: () => "1.2.3",
            get isPackaged() {
                return fake.packaged;
            },
            on: (event: string, listener: () => void) => fake.appListeners.set(event, [...(fake.appListeners.get(event) ?? []), listener]),
        },
        BrowserWindow,
        clipboard: { writeText: (text: string) => fake.clipboardWrite(text) },
        dialog: {
            showMessageBox: vi.fn(async (..._args: unknown[]) => {
                return { checkboxChecked: false, response: 1 };
            }),
            showOpenDialog: vi.fn(async () => {
                return { canceled: false, filePaths: ["/shared/picked"] };
            }),
            showSaveDialog: vi.fn(async (..._args: unknown[]) => {
                return { canceled: false, filePath: "/home/me/Downloads/app.tar" };
            }),
        },
        ipcMain: {
            handle: (channel: string, handler: (...args: unknown[]) => unknown) => fake.handlers.set(channel, handler),
        },
        Notification: Object.assign(NotificationStub, { isSupported: () => true }),
        powerSaveBlocker: {},
        safeStorage: { isEncryptionAvailable: () => false },
    };
});

const agentRunsKill = vi.hoisted(() => vi.fn());

vi.mock("./addon", () => {
    const CoreStub = function (_dataDirectory: string, onEvent: (json: string) => void) {
        fake.coreEmit = onEvent;

        return fake.coreImpl as never;
    };

    return {
        loadAgentRuns: () => {
            return { end: async () => {}, killAll: agentRunsKill, mark: () => null, watch: () => {} };
        },
        loadDeviceCore: () => {
            if (fake.coreThrows) {
                throw new Error("Cannot find module '@neore/device-core-node'");
            }

            return CoreStub;
        },
        loadLowPowerMode: () => () => false,
        loadProcessStop: () => () => "refused",
        loadProcessUsage: () => async () => [],
        loadToolIdentity: () => (file: string) => `identity of ${file}`,
    };
});

// Only the config reader is replaced; `sshHostStandsFor` stays real, since the add-project machines and the open-folder branch both match through it.
vi.mock("./ssh-config", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("./ssh-config")>()),
        readSshConfig: () => [{ alias: "build", disabledReason: null, hostName: "build.example.com", identityFile: null, port: null, user: "deploy" }],
    };
});

const spawnAgent = vi.hoisted(() => vi.fn());

vi.mock("../acp/process", () => {
    return { acpSupported: true, agentSpawner: () => spawnAgent };
});

/** No unit test asks the machine's systemd for scopes. */
vi.mock("../acp/agent-scope", () => {
    return { agentScopes: { current: () => undefined, start: async () => {} } };
});

/** Both run as they are, unless a test holds one open. */
vi.mock("../acp/clone", async (importOriginal) => {
    const original = await importOriginal<typeof import("../acp/clone")>();

    return { ...original, cloneRepo: vi.fn(original.cloneRepo) };
});

vi.mock("../acp/commit", async (importOriginal) => {
    const original = await importOriginal<typeof import("../acp/commit")>();

    return { ...original, commitAndPush: vi.fn(original.commitAndPush) };
});

// The folders of these starts are no repositories, and nothing is to be looked for on a network.
vi.mock("../acp/base/fetch", () => {
    return { fetchBase: vi.fn(async () => undefined) };
});

/** As it is, unless a test stands in for the checkout a start makes. */
vi.mock("../acp/worktree-start", async (importOriginal) => {
    const original = await importOriginal<typeof import("../acp/worktree-start")>();

    return { ...original, startFolderOf: vi.fn(original.startFolderOf) };
});

const registryFetch = vi.hoisted(() => vi.fn());

const { registerDeviceIpc } = await import("./index");
const { SESSION_CHECK_MS } = await import("../acp/ingest");
const { AgentSignIn } = await import("../acp/sign-in");
const { cloneRepo } = await import("../acp/clone");
const { startFolderOf } = await import("../acp/worktree-start");
const { fetchBase } = await import("../acp/base/fetch");
const { stubProcess } = await import("../acp/testing/stub-process");
const { commitAndPush } = await import("../acp/commit");
const { WorktreeLocks } = await import("../acp/worktree-locks");
const { HostCommands } = await import("../acp/commands");
const { ServerAgents } = await import("../acp/servers");
const manager = await import("../acp/manager");
const { SETUP_NOTES, SETUP_OPEN_WAIT_MS } = await import("../acp/setup/worktree-setup");
const { CONTEXT_SWITCHED_OFF } = await import("../acp/early-sends");
const { dialog } = await import("electron");
const { REGISTRY_FIXTURE, SHA } = await import("../acp/fixtures/registry");
const { Scratch } = await import("../acp/testing/harness");
const { REGISTRY_URL } = await import("../acp/registry");
const { Checkpoints } = await import("../acp/checkpoints");
const { DEVICE_CHANNEL, LOCAL_CHANNEL, LOCAL_EVENT } = await import("./channels");
const { CHAT_SERVERS_CHANNEL, INFERENCE_CHANNEL } = await import("../inference/channels");

const SITE_ORIGIN = new URL("https://neore.example");
/** The start-up cleanup of every instance a test registered (`onStartCleanup`): awaited by a test that must not race it. */
const startCleanups: Promise<void>[] = [];
const forgetCosts = vi.fn();

const options: DeviceIpcOptions = {
    estimates: { add: async () => undefined, clear: forgetCosts } as unknown as CostEstimates,
    fetch: registryFetch as unknown as typeof fetch,
    isTrusted: (event) => isTrustedUrl(SITE_ORIGIN, event.senderFrame?.url),
    onStartCleanup: (cleaned) => {
        startCleanups.push(cleaned);
    },
};

const siteWebContents = (url: string): WebContents => {
    const listeners = new Map<string, (...args: never[]) => void>();

    return {
        destroy: () => (listeners.get("destroyed") as (() => void) | undefined)?.(),
        destroyed: false,
        isDestroyed: () => false,
        mainFrame: { url },
        on: (event, listener) => {
            listeners.set(event, listener);
        },
        once: (event, listener) => {
            listeners.set(event, listener);
        },
        removeListener: (event, listener) => {
            if (listeners.get(event) === listener) {
                listeners.delete(event);
            }
        },
        send: vi.fn(),
    };
};

let siteContents: WebContents;
const siteEvent = (): IpcEvent => {
    return { sender: siteContents, senderFrame: { url: "https://neore.example/chat" } };
};
const foreignEvent = (): IpcEvent => {
    return {
        sender: { ...siteContents, send: vi.fn() },
        senderFrame: { url: "https://evil.example/" },
    };
};
const deviceWindow = (): { close: () => void; webContents: WebContents } => {
    const win = fake.windows[0];

    if (win === undefined) {
        throw new Error("the device window was never opened");
    }

    return win;
};
// The page the window loads, as `index.ts` computes it.
const LOCAL_PAGE_URL = pathToFileURL(path.join(__dirname, "device-window", "device.html")).href;

const localEvent = (): IpcEvent => {
    const win = deviceWindow();

    win.webContents.mainFrame.url = LOCAL_PAGE_URL;

    return { sender: win.webContents, senderFrame: win.webContents.mainFrame };
};

const invoke = (channel: string, event: IpcEvent, ...args: unknown[]): unknown => {
    const handler = fake.handlers.get(channel);

    if (handler === undefined) {
        throw new Error(`no handler for ${channel}`);
    }

    return handler(event, ...args);
};

const makeCore = () => {
    return {
        acpContextAllowed: vi.fn((_deviceId?: string) => false),
        acpHostSpawnPlan: vi.fn((_deviceId: string, _agentKey: string, folder: string): string =>
            JSON.stringify({ args: ["--acp"], command: "/opt/agent", cwd: folder, env: {}, scratch: false, secretNames: [] }),
        ),
        acpInstall: vi.fn((_request: string) => JSON.stringify({ agents: [], consents: [], envNames: [] })),
        acpInstallNpm: vi.fn(async (_request: string) => JSON.stringify({ agents: [], consents: [], envNames: [] })),
        acpInstallPrune: vi.fn(),
        acpInstallStage: vi.fn(() => mkdtempSync(path.join(fake.userData, "stage-"))),
        acpPermissionAnswer: vi.fn(),
        acpPermissionAnswerBatch: vi.fn(() => 2),
        acpPermissionAnswerRemote: vi.fn(),
        acpPermissionAsk: vi.fn(async () => '{"outcome":"cancelled"}'),
        acpPermissionCancel: vi.fn(() => true),
        acpPermissionCancelSession: vi.fn(),
        acpPermissionDecline: vi.fn(),
        acpPermissionDeclineRemote: vi.fn(),
        acpPermissions: vi.fn(() => "[]"),
        acpPrepare: vi.fn((_envelope?: string, _signature?: string): string =>
            JSON.stringify({ callId: "c1", command: null, expiresAt: Date.now() + 60_000, refusal: "not approved on this computer" }),
        ),
        acpProjectAloneAsync: vi.fn(async (_agentKey: string, _folder: string) => "null"),
        acpProjectLookAsync: vi.fn(async (_folderId: string) => '{"files":{},"places":[]}'),
        acpProjectSettingsAsync: vi.fn(async (_folderId: string) => "[]"),
        acpProjectStandingAsync: vi.fn(async (_agentKey: string, _folder: string) => "none"),
        acpQuestionCancelSession: vi.fn(),
        acpReadMedia: vi.fn(async () => {
            return { kind: "", mime: "", name: "", size: 0, status: "refused" };
        }),
        acpSessionClosed: vi.fn(),
        acpSessionOpened: vi.fn(() => false),
        acpSessionRoot: vi.fn((): string => {
            throw new Error("not approved on this computer");
        }),
        acpSetRepoKeys: vi.fn((_keys: string): boolean => false),
        acpSetupEnvAsync: vi.fn(async (_folder: string) => JSON.stringify({ PATH: "/usr/bin:/bin" })),
        acpSign: vi.fn((_envelope: string, _signature: string, outcome: string) =>
            JSON.stringify({ payload: JSON.stringify({ outcome }), signature: "signed" }),
        ),
        acpSignList: vi.fn((_envelope: string, _signature: string, body: string) =>
            JSON.stringify({ payload: JSON.stringify({ list: body, outcome: "accepted" }), signature: "signed" }),
        ),
        acpSpawnPlanAsync: vi.fn(async (_agentKey?: string, _folder?: string | null, _gatewayToken?: string | null, _gatewayUrl?: string | null): Promise<string> => {
            throw new Error("that folder is not allowed");
        }),
        acpTerminalAvailable: vi.fn((_folder: string) => false),
        acpUpdate: vi.fn((_update: string) => JSON.stringify({ agents: [], consents: [], envNames: [] })),
        acpView: vi.fn(() =>
            JSON.stringify({ agents: [{ args: [], command: "agent", envNames: [], install: null, key: "alpha", label: "Alpha" }], consents: [], envNames: [] }),
        ),
        acpWorktreeRegister: vi.fn((_request: string) => "{}"),
        acpWorktreeRemoving: vi.fn((_folderId: string, _id: string, _isRemoving: boolean) => true),
        acpWorktreeUnregister: vi.fn((_folderId: string, _id: string) => true),
        agentSessionsForget: vi.fn(async (_ids: string[]) => 0),
        agentSessionsForgetAll: vi.fn(async () => 0),
        agentUsageCancel: vi.fn(),
        agentUsageRead: vi.fn(async (_request: string) => JSON.stringify({ days: [], unreadFiles: 0, unreadLines: 0 })),
        agentUsageSettled: vi.fn((_deviceId: string, _source: string | null, _removed: boolean) => {}),
        agentUsageStatus: vi.fn(() => JSON.stringify({ deviceId: null, owed: [], since: null, sources: {} })),
        agentUsageUnsettled: vi.fn((_deviceId: string, _source: string | null, _isUnknown?: boolean) => false),
        agentUsageWindows: vi.fn(async (_request: string) => JSON.stringify({ claude: null, codex: null })),
        auditTail: vi.fn(() => ["{}"]),
        denyPrompts: vi.fn(),
        execute: vi.fn(async () => JSON.stringify({ payload: "{}", signature: "s" })),
        folderFiles: vi.fn(async (_payload: string, _signature: string, _request: string) => {
            return { bytes: new Uint8Array([104, 105]), meta: JSON.stringify({ kind: "text", reason: null, size: 2, truncated: false }) };
        }),
        folderFilesCheck: vi.fn((_payload: string, _signature: string) => JSON.stringify({ folderId: "f1", folderLabel: "neore" })),
        guidanceEpoch: vi.fn((): number => 0),
        hostAcpUpdate: vi.fn((_deviceId: string, _update: string) => JSON.stringify({ agents: [], consents: [] })),
        hostAgentCheckAsync: vi.fn(async (_deviceId: string, _agentKey: string, _folder: string): Promise<string> => ""),
        hostAgentStart: vi.fn((_deviceId: string, _handle: number, _agentKey: string, _folder: string, _gatewayToken?: string | null, _gatewayUrl?: string | null): string => {
            throw new Error("this computer is not connected to build-box");
        }),
        hostAgentStop: vi.fn(),
        hostAgentWrite: vi.fn(),
        hostBrowse: vi.fn(async (_deviceId: string, folder: string, _after?: string) =>
            JSON.stringify({ entries: [{ name: "app" }], host: "build-box", next: null, parent: "/", path: folder, refusedRoot: false }),
        ),
        hostConnect: vi.fn(async () => JSON.stringify({ platform: "linux" })),
        hostDisconnect: vi.fn(),
        hostDownload: vi.fn(async (_deviceId: string, _path: string, _destination: string) =>
            JSON.stringify({ bytes: 5, files: 1, folders: 1, host: "build-box", skipped: 0 }),
        ),
        hostFileRead: vi.fn(async (_deviceId: string, _path: string) => JSON.stringify({ host: "build-box", path: "a.txt", text: "hi", truncated: false })),
        hostFilesList: vi.fn(async (_deviceId: string, _path: string, _after?: string) =>
            JSON.stringify({ entries: [], host: "build-box", next: null, path: "/srv/app", truncated: false }),
        ),
        hostForgetAllSessions: vi.fn(async (_deviceId: string) => 0),
        hostForgetKey: vi.fn(),
        hostForgetSessions: vi.fn(async (_deviceId: string, _ids: string[]) => 0),
        hostForward: vi.fn(async (_deviceId: string, port: number) => port),
        hostForwardClose: vi.fn(async (_deviceId: string) => {}),
        hostMakeDir: vi.fn(async (_deviceId: string, folder: string) => JSON.stringify({ created: true, path: folder })),
        hostPair: vi.fn(async (_spec: string, _deviceId: string, _secret: string) => true),
        hostProbe: vi.fn(async (_spec: string) => JSON.stringify({ platform: "linux", sandboxAvailable: true, sandboxDetail: "Landlock", version: "0.1.0" })),
        hostProjectSettings: vi.fn(async (_deviceId: string, _folderId: string): Promise<string> => {
            throw new Error("not connected");
        }),
        hostRemove: vi.fn(),
        hostTerminal: vi.fn(async (_deviceId: string) => JSON.stringify(["-t", "--", "build.example.com"])),
        hostTerminalAttach: vi.fn(async (_deviceId: string) => JSON.stringify(["-t", "--", "build.example.com"])),
        hostUpgrade: vi.fn(async (_deviceId: string) => JSON.stringify({ alreadyCurrent: false, version: "0.1.0" })),
        keepShellServers: vi.fn(),
        manifest: vi.fn(async (_deviceId?: string, _takesSimulators?: boolean) => JSON.stringify({ payload: "{}", signature: "m" })),
        mcpCommandsAdd: vi.fn(async (_id: number, ids: string[]) => JSON.stringify({ added: ids.map(() => "tool"), skipped: [] })),
        mcpCommandsDiscard: vi.fn(),
        mcpCommandsPlan: vi.fn(async (_tools: string[]) => JSON.stringify({ detail: "  /home/me/.cursor/mcp.json", id: 3 })),
        mcpCommandsRun: vi.fn(async (_id: number) =>
            JSON.stringify([
                { entries: [{ args: ["--serve"], command: "/usr/bin/tool", envNames: ["KEY"], id: "0:0", issues: [], name: "tool", network: "off", networkGap: null, offered: true, sandboxed: true, skips: [] }], reason: null, status: "read", tool: "cursor" },
            ]),
        ),
        mcpImportAllowed: vi.fn(() => true),
        mcpImportDiscard: vi.fn(),
        mcpImportPlan: vi.fn(async () => JSON.stringify({ detail: "  /home/me/.cursor/mcp.json", id: 1 })),
        mcpImportRun: vi.fn(async () =>
            JSON.stringify([
                {
                    entries: [
                        { envNames: [], headerNames: ["Authorization"], id: "0", issues: [], kind: "remote", name: "alpha", protocol: "http", url: "https://alpha.example/mcp" },
                        { envNames: [], headerNames: [], id: "1", issues: [], kind: "remote", name: "beta", protocol: "sse", url: "https://beta.example/mcp" },
                    ],
                    fileHash: "f".repeat(64),
                    folderLabel: null,
                    reason: null,
                    scope: "user",
                    status: "read",
                    tool: "cursor",
                },
            ]),
        ),
        originPromptLeaves: vi.fn((_origin: string, _session: { agentKey: string; callId: string; folder: string; nativeSessionId: string; sessionId: string }): string | null => null),
        originRefusal: vi.fn((_origin: string, _callId: string, _agentKey: string, _folder: string): string | null => null),
        originSessionOpened: vi.fn((_nativeSessionId: string, _byKey: boolean, _from: string | undefined, _isFork: boolean): boolean => false),
        originSessionStarted: vi.fn((_nativeSessionId: string): boolean => false),
        pair: vi.fn(async () => true),
        pairingEpoch: vi.fn((): number => 0),
        promptAnswer: vi.fn(),
        promptCurrent: vi.fn(() => null),
        promptSecret: vi.fn(),
        promptTouchId: vi.fn(async () => JSON.stringify({ again: false, answered: true, text: null })),
        reapIdleServers: vi.fn(async () => false),
        removalNoticeHolds: vi.fn((_deviceId: string, _payload: string, _signature: string) => false),
        runningShellJobs: vi.fn(() => 0),
        settingsGet: vi.fn(() => JSON.stringify({ hosts: [], paired: false, roots: [] })),
        settingsUpdate: vi.fn(() => JSON.stringify({ acpContext: false, hosts: [], paired: false, roots: ["/x"] })),
        settleShellWakeReport: vi.fn(),
        shellServers: vi.fn(() => '[{"id":"job-1","threadId":"t1"}]'),
        shellWakeReports: vi.fn(() => '[{"jobId":"job-1a-2","payload":"{}","signature":"s"}]'),
        signAgentUsage: vi.fn((payload: string) => `au:${String(payload.length)}`),
        signTurn: vi.fn((payload: string) => `sig:${String(payload.length)}`),
        signWorktreeState: vi.fn((payload: string) => `wt:${String(payload.length)}`),
        status: vi.fn(() => JSON.stringify({ accountLabel: null, deviceId: null, platform: "macos" })),
        stop: vi.fn(),
        stopShellJobs: vi.fn(async () => true),
        sudoSessionEnded: vi.fn(),
        sudoSessionStarted: vi.fn(),
        unattendedAllowsAsync: vi.fn(async (_sessionId: string, _callId: string, _params: string): Promise<string | null> => null),
        unattendedGitAsync: vi.fn(async (_sessionId: string, _callId: string | null, _git: unknown) => {}),
        unattendedGitPathAsync: vi.fn(async (_sessionId: string): Promise<string | null> => null),
        unattendedGrantStands: vi.fn((_sessionId: string, _callId: string) => true),
        unattendedRulesEnd: vi.fn((_sessionId: string) => {}),
        unattendedRulesOf: vi.fn((_agentKey: string, _agentName: string | null) => '{"changeFiles":null,"readPullRequest":"no","runCommands":"no"}'),
    };
};

let core: ReturnType<typeof makeCore>;

beforeEach(() => {
    fake.userData = mkdtempSync(path.join(tmpdir(), "neore-device-index-"));
    fake.handlers.clear();
    fake.windows.length = 0;
    fake.notifications.length = 0;
    fake.appListeners.clear();
    fake.coreEmit = undefined;
    fake.coreThrows = false;
    startCleanups.length = 0;
    forgetCosts.mockClear();
    core = makeCore();
    fake.coreImpl = core;
    siteContents = siteWebContents("https://neore.example/chat");
    registerDeviceIpc(options);
});

/** Every listener the module instances registered for `event`, in order: a test that registers again adds a second instance. */
const emitApp = (event: string): void => {
    const listeners = fake.appListeners.get(event) ?? [];

    for (const listener of listeners) {
        listener();
    }
};

afterEach(() => {
    // Quit every module instance the test registered, so a host it left posting or writing cannot reach into the next test.
    emitApp("will-quit");
    vi.unstubAllGlobals();
    // A state file still being replaced (written, synced, renamed) can put its temporary file back into the folder being removed.
    rmSync(fake.userData, { force: true, maxRetries: 5, recursive: true, retryDelay: 20 });
});

const rejectionOf = async (work: unknown): Promise<string> => {
    try {
        await (work as Promise<unknown>);

        return "";
    } catch (error) {
        return (error as Error).message;
    }
};

const OLDER_HOST = /build-box.*older than this app/su;
const KEPT_ON_BOTH =
    "Saved agent sessions on this computer could not all be deleted; Neore tries again the next time it starts. build-box: its saved agent sessions were not deleted, because the server could not be reached.";
const DELETE_ERROR_TEXT = /saved sessions could not be deleted|not connected/u;
const ACP_ENVELOPE = JSON.stringify({ callId: "c1", tool: "acp_permission_answer" });
const ACP_SIGNATURE = "a".repeat(64);

describe("what coding agents used on this computer", () => {
    const usage = { deviceId: "dev1" as string | null, owed: [] as { deviceId: string; source: string | null }[], since: null as number | null, sources: {} };
    let posted: { agents?: string[]; deviceId: string; op: string }[];

    beforeEach(() => {
        Object.assign(usage, { deviceId: "dev1", owed: [], since: null, sources: {} });
        posted = [];
        core.agentUsageStatus.mockImplementation(() => JSON.stringify(usage));
        core.agentUsageSettled.mockImplementation((deviceId) => {
            usage.owed = usage.owed.filter((owed) => owed.deviceId !== deviceId);
        });
        core.status.mockImplementation(() => JSON.stringify({ accountLabel: "a", deviceId: usage.deviceId, platform: "linux" }));
        vi.stubGlobal(
            "fetch",
            vi.fn(async (url: unknown, init?: { body?: string }) => {
                if (!String(url).endsWith("/hosts/agent-usage")) {
                    return Response.json({}, { status: 503 });
                }

                const { payload } = JSON.parse(String(init?.body)) as { payload: string };

                posted.push(JSON.parse(payload) as (typeof posted)[number]);

                return Response.json({ cleared: true });
            }),
        );
    });

    it("has no way in from the site", () => {
        for (const channel of [LOCAL_CHANNEL.agentUsageSend, LOCAL_CHANNEL.agentUsageGet, LOCAL_CHANNEL.settingsUpdate]) {
            expect(() => invoke(channel, siteEvent(), { agentUsage: true })).toThrow("device: not the device window");
        }

        // `neore:device:usage` is the Diagnostics page's: processor time and memory.
        expect(Object.values(DEVICE_CHANNEL).filter((channel) => channel.includes("agent-usage"))).toEqual([]);
        expect(core.settingsUpdate).not.toHaveBeenCalled();
        expect(core.agentUsageRead).not.toHaveBeenCalled();
    });

    it.each([
        ["a switch-off", { agentUsage: false }, { owed: [{ deviceId: "dev1", source: null }], since: null, sources: {} }, undefined],
        ["a tick that was taken off", { agentUsageSources: { pi: false } }, { owed: [{ deviceId: "dev1", source: "pi" }], sources: { claude_codex: 1 } }, ["pi"]],
    ])("tells the backend of %s as soon as it is saved", async (_name, change, after, agents) => {
        core.settingsUpdate.mockImplementation(() => {
            Object.assign(usage, after);

            return JSON.stringify({ acpContext: false, hosts: [], paired: true, roots: [] });
        });
        Object.assign(usage, { since: 1, sources: { claude_codex: 1, pi: 1 } });
        await invoke(DEVICE_CHANNEL.openSettings, siteEvent());
        await invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), change);
        await vi.waitFor(() => expect(core.agentUsageSettled).toHaveBeenCalledWith("dev1", agents?.[0] ?? null, false));

        expect(posted.map((post) => [post.deviceId, post.op, post.agents])).toEqual([["dev1", "clear", agents]]);
    });

    it("tells the backend at the next start what an earlier run could not", async () => {
        // An unpair the backend never heard of.
        Object.assign(usage, { deviceId: null, owed: [{ deviceId: "dev0", source: null }] });
        registerDeviceIpc(options);
        await vi.waitFor(() => expect(core.agentUsageSettled).toHaveBeenCalledWith("dev0", null, false));

        expect(posted).toMatchObject([{ deviceId: "dev0", op: "clear" }]);
        expect(core.agentUsageRead).not.toHaveBeenCalled();
    });

    it.each([
        ["this one, and ends the pairing", "dev1", true],
        ["an earlier pairing, and leaves this one alone", "dev0", false],
    ])("notes the proven removal of %s, once", async (_name, removedDevice, isRemoved) => {
        Object.assign(usage, { owed: [{ deviceId: removedDevice, source: null }] });
        core.removalNoticeHolds.mockReturnValue(true);
        core.settingsGet.mockReturnValue(JSON.stringify({ hosts: [], paired: true, roots: [] }));
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => Response.json({ error: "device_removed", payload: "notice", signature: "signature" }, { status: 401 })),
        );
        registerDeviceIpc(options);
        await vi.waitFor(() => expect(core.agentUsageSettled).toHaveBeenCalled());
        await invoke(DEVICE_CHANNEL.openSettings, siteEvent());

        expect(core.agentUsageSettled.mock.calls).toEqual([[removedDevice, null, true]]);
        expect(core.stopShellJobs).toHaveBeenCalledTimes(isRemoved ? 1 : 0);
        expect(((await invoke(LOCAL_CHANNEL.settingsGet, localEvent())) as { isRemoved?: boolean }).isRemoved).toBe(isRemoved || undefined);
    });
});

describe("relay channels (the site window)", () => {
    it("refuse every sender but the site", () => {
        for (const channel of [
            DEVICE_CHANNEL.status,
            DEVICE_CHANNEL.manifest,
            DEVICE_CHANNEL.openSettings,
            DEVICE_CHANNEL.shellServers,
            DEVICE_CHANNEL.keepShellServers,
            DEVICE_CHANNEL.shellWakeReports,
            DEVICE_CHANNEL.settleShellWakeReport,
        ]) {
            expect(() => invoke(channel, foreignEvent())).toThrow("device: untrusted sender");
        }

        expect(() => invoke(DEVICE_CHANNEL.pair, foreignEvent(), {})).toThrow("device: untrusted sender");
        expect(() => invoke(DEVICE_CHANNEL.execute, foreignEvent(), {})).toThrow("device: untrusted sender");
        expect(core.execute).not.toHaveBeenCalled();
        expect(core.pair).not.toHaveBeenCalled();
    });

    it("hand the site the command ends the core signed, and settle only an id of one", async () => {
        expect(await invoke(DEVICE_CHANNEL.shellWakeReports, siteEvent())).toEqual([{ jobId: "job-1a-2", payload: "{}", signature: "s" }]);

        await invoke(DEVICE_CHANNEL.settleShellWakeReport, siteEvent(), "../job");
        await invoke(DEVICE_CHANNEL.settleShellWakeReport, siteEvent(), "job-1a-2");

        expect(core.settleShellWakeReport.mock.calls).toEqual([["job-1a-2"]]);
    });

    it("pass a trusted call to the core unchanged", async () => {
        const result = await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: "{}", signature: "a".repeat(64) });

        expect(core.execute).toHaveBeenCalledWith("{}", "a".repeat(64));
        expect(result).toEqual({ payload: "{}", signature: "s" });
    });

    it("route a coding-agent command to its own steps, never to the tool runner", async () => {
        const result = await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: ACP_ENVELOPE, signature: ACP_SIGNATURE });

        expect(core.execute).not.toHaveBeenCalled();
        expect(core.acpPrepare).toHaveBeenCalledWith(ACP_ENVELOPE, ACP_SIGNATURE);
        // The core would not allow it: nothing is acted on, and the refusal is what gets signed.
        expect(core.acpSign).toHaveBeenCalledWith(ACP_ENVELOPE, ACP_SIGNATURE, "not approved on this computer");
        expect(result).toEqual({ payload: JSON.stringify({ outcome: "not approved on this computer" }), signature: "signed" });
    });

    describe("a restore of a computer's files", () => {
        const restoreCommand = { checkpointId: `ckpt_${"e".repeat(40)}`, dryRun: true, folderId: "f1", folderLabel: "neore", folderPath: "/work", kind: "restore", selected: [] };
        const prepared = (callId: string, extra: Record<string, unknown> = {}) =>
            JSON.stringify({ callId, command: restoreCommand, expiresAt: Date.now() + 60_000, refusal: null, ...extra });
        const withSwitch = (on: boolean) =>
            core.acpView.mockReturnValue(
                JSON.stringify({ agents: [], consents: [], envNames: [], ...(on && { folderFeatures: { f1: { checkpoints: true, worktrees: false } } }) }),
            );

        it("is refused with a fixed word while the folder's switch is off, and never reaches a store", async () => {
            withSwitch(false);
            core.acpPrepare.mockReturnValue(prepared("r1"));

            await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: ACP_ENVELOPE, signature: ACP_SIGNATURE });

            expect(core.acpSign).toHaveBeenLastCalledWith(ACP_ENVELOPE, ACP_SIGNATURE, "not_enabled");
            expect(core.acpSignList).not.toHaveBeenCalled();
        });

        it("is refused with a fixed word for a checkpoint this computer does not have, with the switch on", async () => {
            withSwitch(true);
            core.acpPrepare.mockReturnValue(prepared("r2"));

            await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: ACP_ENVELOPE, signature: ACP_SIGNATURE });

            expect(core.acpSign).toHaveBeenLastCalledWith(ACP_ENVELOPE, ACP_SIGNATURE, "checkpoint_gone");
        });

        it("is not carried out under a pairing that has changed since the call was prepared", async () => {
            withSwitch(true);
            core.guidanceEpoch.mockReturnValue(2);
            core.acpPrepare.mockReturnValue(prepared("r3", { guidanceEpoch: 1 }));

            await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: ACP_ENVELOPE, signature: ACP_SIGNATURE });

            expect(core.acpSign).toHaveBeenLastCalledWith(ACP_ENVELOPE, ACP_SIGNATURE, "not_enabled");
        });
    });

    describe("a handoff of a thread's work to another computer", () => {
        const command = { folderId: "f1", folderPath: "/work", kind: "handoff", mode: "plan", repoKey: "0a".repeat(16), sessionId: "s1" };

        it.each([
            ["a session this computer has no record of", {}],
            ["a pairing that has changed since the call was prepared", { guidanceEpoch: 1 }],
        ])("is refused with a fixed word for %s, and signs no document", async (_name, extra) => {
            core.guidanceEpoch.mockReturnValue(2);
            const prepared = { callId: "guidanceEpoch" in extra ? "ho2" : "ho1", command, expiresAt: Date.now() + 60_000, refusal: null, ...extra };

            core.acpPrepare.mockReturnValue(JSON.stringify(prepared));

            await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: ACP_ENVELOPE, signature: ACP_SIGNATURE });

            expect(core.acpSign).toHaveBeenLastCalledWith(ACP_ENVELOPE, ACP_SIGNATURE, "session_gone");
            expect(core.acpSignList).not.toHaveBeenCalled();
        });
    });

    describe("a chat that is given up for another one of its message", () => {
        const command = {
            folderId: "f1",
            keptThreadId: "t1",
            kind: "retire",
            runId: "11111111-2222-4333-8444-555555555555",
            threadId: "t2",
            worktreeId: "0a1b2c3d",
        };
        const envelope = JSON.stringify({ tool: "acp_retire" });
        const deliver = async (callId: string, extra: Record<string, unknown> = {}): Promise<void> => {
            core.acpPrepare.mockReturnValue(JSON.stringify({ callId, command, expiresAt: Date.now() + 60_000, refusal: null, ...extra }));
            await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope, signature: ACP_SIGNATURE });
        };

        it("is answered with the closed document, and touches nothing the core does not list", async () => {
            await deliver("rt1");

            expect(core.acpSignList).toHaveBeenLastCalledWith(envelope, ACP_SIGNATURE, JSON.stringify({ phrase: "stayed", reason: "not_registered" }));
            expect(core.acpWorktreeUnregister).not.toHaveBeenCalled();
        });

        it("has what the backend was not told of earlier ones told again, since it can be reached now", async () => {
            const { WorktreeSweep } = await import("../acp/worktree-sweep");
            // A pass does it too: none runs here, so what is seen is the call's.
            const passing = vi.spyOn(WorktreeSweep.prototype, "run").mockResolvedValue();

            await Promise.all(startCleanups);

            const telling = vi.spyOn(WorktreeSweep.prototype, "tellWaiting").mockResolvedValue();

            try {
                await deliver("rt3");
                expect(telling).toHaveBeenCalledOnce();
            } finally {
                telling.mockRestore();
                passing.mockRestore();
            }
        });

        it("is not carried out under a pairing that has changed since the call was prepared", async () => {
            core.guidanceEpoch.mockReturnValue(2);
            await deliver("rt2", { guidanceEpoch: 1 });

            expect(core.acpSign).toHaveBeenLastCalledWith(envelope, ACP_SIGNATURE, "pairing_changed");
            expect(core.acpSignList).not.toHaveBeenCalled();
        });
    });

    describe("a move of a thread's files into a worktree", () => {
        const moveCommand = { agentKey: "alpha", folderId: "f1", folderLabel: "neore", folderPath: "/work", kind: "move", mode: "plan", sessionId: "s1" };
        const prepared = (callId: string, extra: Record<string, unknown> = {}) => JSON.stringify({ callId, command: moveCommand, expiresAt: Date.now() + 60_000, refusal: null, ...extra });

        it("is refused with a fixed word for a session this computer has no record of, and signs no document", async () => {
            core.acpPrepare.mockReturnValue(prepared("mv1"));

            await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: ACP_ENVELOPE, signature: ACP_SIGNATURE });

            expect(core.acpSign).toHaveBeenLastCalledWith(ACP_ENVELOPE, ACP_SIGNATURE, "session_gone");
            expect(core.acpSignList).not.toHaveBeenCalled();
        });

        it("is not carried out under a pairing that has changed since the call was prepared", async () => {
            const { AcpManager } = await import("../acp/manager");
            // A session this computer has no record of is `session_gone` either way, so what tells the guard apart is that the manager is never asked.
            const asked = vi.spyOn(AcpManager.prototype, "isOpen");

            try {
                core.acpPrepare.mockReturnValue(prepared("mv1b"));
                await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: ACP_ENVELOPE, signature: ACP_SIGNATURE });
                expect(asked).toHaveBeenCalled();

                asked.mockClear();
                core.guidanceEpoch.mockReturnValue(2);
                core.acpPrepare.mockReturnValue(prepared("mv2", { guidanceEpoch: 1 }));

                await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: ACP_ENVELOPE, signature: ACP_SIGNATURE });

                expect(core.acpSign).toHaveBeenLastCalledWith(ACP_ENVELOPE, ACP_SIGNATURE, "session_gone");
                expect(asked).not.toHaveBeenCalled();
            } finally {
                asked.mockRestore();
            }
        });
    });

    it("answer a coding-agent request from the web through the core, and report a request that is gone", async () => {
        const command = { kind: "permissionAnswer", optionId: "allow", requestId: "r1", sessionId: "s1" };

        core.acpPrepare.mockReturnValue(JSON.stringify({ callId: "c2", command, expiresAt: Date.now() + 60_000, refusal: null }));

        await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: ACP_ENVELOPE, signature: ACP_SIGNATURE });

        expect(core.acpPermissionAnswerRemote).toHaveBeenCalledWith("s1", "r1", "allow");
        expect(core.acpSign).toHaveBeenLastCalledWith(ACP_ENVELOPE, ACP_SIGNATURE, "accepted");

        // Another delivery of the same call is acknowledged, not answered twice.
        await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: ACP_ENVELOPE, signature: ACP_SIGNATURE });
        expect(core.acpPermissionAnswerRemote).toHaveBeenCalledTimes(1);

        core.acpPrepare.mockReturnValue(JSON.stringify({ callId: "c3", command, expiresAt: Date.now() + 60_000, refusal: null }));
        core.acpPermissionAnswerRemote.mockImplementation(() => {
            throw new Error("already_answered");
        });
        await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: ACP_ENVELOPE, signature: ACP_SIGNATURE });
        expect(core.acpSign).toHaveBeenLastCalledWith(ACP_ENVELOPE, ACP_SIGNATURE, "already_answered");
    });

    it("decline a coding-agent request from the web through the core, naming no option, and report a request that is gone", async () => {
        const command = { kind: "permissionDecline", requestId: "r1", sessionId: "s1" };

        core.acpPrepare.mockReturnValue(JSON.stringify({ callId: "c4", command, expiresAt: Date.now() + 60_000, refusal: null }));

        await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: ACP_ENVELOPE, signature: ACP_SIGNATURE });

        expect(core.acpPermissionDeclineRemote).toHaveBeenCalledWith("s1", "r1");
        expect(core.acpPermissionAnswerRemote).not.toHaveBeenCalled();
        expect(core.acpSign).toHaveBeenLastCalledWith(ACP_ENVELOPE, ACP_SIGNATURE, "accepted");

        core.acpPrepare.mockReturnValue(JSON.stringify({ callId: "c5", command, expiresAt: Date.now() + 60_000, refusal: null }));
        core.acpPermissionDeclineRemote.mockImplementation(() => {
            throw new Error("already_answered");
        });
        await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: ACP_ENVELOPE, signature: ACP_SIGNATURE });
        expect(core.acpSign).toHaveBeenLastCalledWith(ACP_ENVELOPE, ACP_SIGNATURE, "already_answered");
    });

    it("change an option of a coding agent's session and sign the agent's answer, or the reason it could not be changed", async () => {
        const { AcpManager } = await import("../acp/manager");
        const command = { kind: "setConfig", optionId: "model", sessionId: "s1", valueId: "deep" };
        const change = vi.spyOn(AcpManager.prototype, "setRemoteOption");

        try {
            core.acpPrepare.mockReturnValue(JSON.stringify({ callId: "c10", command, expiresAt: Date.now() + 60_000, refusal: null }));
            change.mockResolvedValueOnce(undefined);
            await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: ACP_ENVELOPE, signature: ACP_SIGNATURE });

            expect(change).toHaveBeenCalledWith("s1", "model", "deep");
            expect(core.acpSign).toHaveBeenLastCalledWith(ACP_ENVELOPE, ACP_SIGNATURE, "accepted");

            core.acpPrepare.mockReturnValue(JSON.stringify({ callId: "c11", command, expiresAt: Date.now() + 60_000, refusal: null }));
            change.mockRejectedValueOnce(new Error("the agent does not offer that choice"));
            await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: ACP_ENVELOPE, signature: ACP_SIGNATURE });

            expect(core.acpSign).toHaveBeenLastCalledWith(ACP_ENVELOPE, ACP_SIGNATURE, "the agent does not offer that choice");
        } finally {
            change.mockRestore();
        }
    });

    it("refuse an option change for a session that is no longer open, without touching an agent", async () => {
        core.acpPrepare.mockReturnValue(
            JSON.stringify({
                callId: "c12",
                command: { kind: "setConfig", sessionId: "gone", valueId: "code" },
                expiresAt: Date.now() + 60_000,
                refusal: null,
            }),
        );
        await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: ACP_ENVELOPE, signature: ACP_SIGNATURE });

        expect(core.acpSign).toHaveBeenLastCalledWith(ACP_ENVELOPE, ACP_SIGNATURE, "that session no longer exists");
        expect(spawnAgent).not.toHaveBeenCalled();
    });

    it("close the device window's prompt list when a remote answer takes a request", () => {
        fake.coreEmit?.(JSON.stringify({ agent: "Claude", tool: "Run tests", type: "acpPermission" }));
        deviceWindow().webContents.send.mockClear();
        fake.coreEmit?.(JSON.stringify({ type: "acpPermissionsChanged" }));

        expect(deviceWindow().webContents.send).toHaveBeenCalledWith(LOCAL_EVENT.acp, undefined);
    });

    it("pass the pairing through and reject a malformed one before the core", async () => {
        await invoke(DEVICE_CHANNEL.pair, siteEvent(), { accountLabel: "me", deviceId: "dev_1", secret: "b".repeat(64) });

        expect(core.pair).toHaveBeenCalledWith("dev_1", "b".repeat(64), "me");
        expect(() => invoke(DEVICE_CHANNEL.pair, siteEvent(), { deviceId: 7, secret: "x" })).toThrow("device: deviceId is invalid");
    });

    it("finish a pairing even when the sessions in worktrees cannot be listed afterwards", async () => {
        invoke(DEVICE_CHANNEL.openSettings, siteEvent());
        // Opens the manager, so the pairing has sessions to look at.
        await invoke(LOCAL_CHANNEL.acpSessions, localEvent());
        core.pair.mockResolvedValue(true);
        core.acpView.mockImplementation(() => {
            throw new Error("unreadable");
        });

        await expect(invoke(DEVICE_CHANNEL.pair, siteEvent(), { accountLabel: "me", deviceId: "dev_1", secret: "b".repeat(64) })).resolves.toBe(true);
    });

    it("reject a malformed or oversized call before it reaches the core", async () => {
        await expect(invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: 42, signature: "x" })).rejects.toThrow("device: envelope is invalid");
        await expect(invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: "x".repeat(300_000), signature: "x" })).rejects.toThrow(
            "device: envelope is invalid",
        );
        expect(core.execute).not.toHaveBeenCalled();
    });

    it("refuse the approval and settings commands from the site", () => {
        expect(() => invoke(LOCAL_CHANNEL.promptAnswer, siteEvent(), 1, "once")).toThrow("device: not the device window");
        expect(() => invoke(LOCAL_CHANNEL.settingsGet, siteEvent())).toThrow("device: not the device window");
        expect(() => invoke(LOCAL_CHANNEL.pickFolder, siteEvent())).toThrow("device: not the device window");
        expect(() => invoke(LOCAL_CHANNEL.copyDiagnostics, siteEvent(), "dev_1")).toThrow("device: not the device window");
        expect(core.promptAnswer).not.toHaveBeenCalled();
    });

    it("refuse the worktree commands from the site, and take only ids from the window", async () => {
        invoke(DEVICE_CHANNEL.openSettings, siteEvent());

        for (const channel of [
            LOCAL_CHANNEL.acpWorktreeOpen,
            LOCAL_CHANNEL.acpWorktreeRemove,
            LOCAL_CHANNEL.acpWorktreeCleanup,
            LOCAL_CHANNEL.acpWorktreeKeep,
            LOCAL_CHANNEL.acpWorktreeCommitRemove,
            LOCAL_CHANNEL.acpWorktreeRunCleanup,
        ]) {
            expect(() => invoke(channel, siteEvent(), "0123456789abcdef", "0a1b2c3d")).toThrow("device: not the device window");
        }

        // A path or any other text is not an id: it never reaches the core's list.
        await expect(invoke(LOCAL_CHANNEL.acpWorktreeRemove, localEvent(), "/home/me/repo", "0a1b2c3d")).rejects.toThrow("device: folder is invalid");
        await expect(invoke(LOCAL_CHANNEL.acpWorktreeRemove, localEvent(), "0123456789abcdef", "../../etc")).rejects.toThrow("device: worktree is invalid");
        // Ids the core does not list are refused, and nothing is forgotten.
        core.acpView.mockReturnValue(JSON.stringify({ agents: [], consents: [], envNames: [], folderFeatures: {}, worktrees: [] }));
        await expect(invoke(LOCAL_CHANNEL.acpWorktreeRemove, localEvent(), "0123456789abcdef", "0a1b2c3d")).resolves.toMatchObject({ status: "refused" });
        expect(core.acpWorktreeUnregister).not.toHaveBeenCalled();
    });

    it("take the setup script's approval from the device window alone, by ids and a hash", async () => {
        invoke(DEVICE_CHANNEL.openSettings, siteEvent());

        for (const channel of [LOCAL_CHANNEL.acpSetup, LOCAL_CHANNEL.acpSetupApprove, LOCAL_CHANNEL.acpSetupHold, LOCAL_CHANNEL.acpSetupRevoke]) {
            expect(() => invoke(channel, siteEvent(), "0123456789abcdef", "a".repeat(64))).toThrow("device: not the device window");
        }

        core.acpView.mockReturnValue(JSON.stringify({ agents: [], consents: [], envNames: [], folderFeatures: {}, worktrees: [] }));

        // A path is not an id, a word is not a hash, and a folder nobody approved has no script to approve.
        await expect(invoke(LOCAL_CHANNEL.acpSetup, localEvent(), "/home/me/repo")).rejects.toThrow("device: folder is invalid");
        await expect(invoke(LOCAL_CHANNEL.acpSetupApprove, localEvent(), "0123456789abcdef", "yes")).rejects.toThrow("device: setup script hash is invalid");
        await expect(invoke(LOCAL_CHANNEL.acpSetupApprove, localEvent(), "0123456789abcdef", "a".repeat(64))).rejects.toThrow("not approved on this computer");
        await expect(invoke(LOCAL_CHANNEL.acpSetup, localEvent(), "0123456789abcdef")).rejects.toThrow("not approved on this computer");
    });

    describe("the worktree cleanup", () => {
        const FOLDER = "0123456789abcdef";
        const registered = {
            agents: [],
            consents: [{ agentKey: "claude", folderId: FOLDER, folderLabel: "repo", folderPath: "/code/repo" }],
            envNames: [],
            folderFeatures: { [FOLDER]: { worktrees: true } },
            worktrees: [
                {
                    branch: "neore/0a1b2c3d",
                    containerDev: "1",
                    containerIno: "2",
                    createdAt: 1,
                    folderId: FOLDER,
                    id: "0a1b2c3d",
                    path: "/code/repo.neore-worktrees/0a1b2c3d",
                    threadId: "t1",
                },
            ],
        };

        beforeEach(() => {
            invoke(DEVICE_CHANNEL.openSettings, siteEvent());
            core.acpView.mockReturnValue(JSON.stringify(registered));
            fake.packaged = false;
        });

        afterEach(() => {
            fake.packaged = false;
        });

        it("asks the backend about its worktrees once the app is up, signed by the core, and sends it nothing but their ids", async () => {
            const asked: Record<string, unknown>[] = [];

            // The instance `beforeEach` registered asks too once the device is paired; it must not reach a network.
            vi.stubGlobal("fetch", vi.fn(async () => Response.json({ answers: [] })));
            core.status.mockReturnValue(JSON.stringify({ accountLabel: "a", deviceId: "dev1", platform: "linux" }));
            registerDeviceIpc({
                ...options,
                fetch: vi.fn(async (_url: unknown, init?: { body?: string }) => {
                    const { payload } = JSON.parse(String(init?.body)) as { payload: string };

                    asked.push(JSON.parse(payload) as Record<string, unknown>);

                    return Response.json({ answers: [{ id: "0a1b2c3d", state: "active" }] });
                }) as never,
            });

            await vi.waitFor(() => expect(asked).toHaveLength(1));

            expect(asked[0]).toMatchObject({ deviceId: "dev1", ids: ["0a1b2c3d"], kind: "worktree_state", v: 1 });
            expect(Object.keys(asked[0] ?? {}).toSorted((a, b) => a.localeCompare(b))).toEqual(["deviceId", "ids", "issuedAt", "kind", "v"]);
            expect(core.signWorktreeState).toHaveBeenCalled();
        });

        it("hands the open-folder feature the paired servers and the ssh config, read when it asks", () => {
            let folders: Parameters<NonNullable<typeof options.onFolders>>[0] | undefined;
            const host = { acpConsents: [{ folderId: "a1".repeat(8), folderPath: "/srv/app" }], address: "build.example.com", deviceId: "k57server", identityFile: null, port: 22, user: "deploy" };

            core.settingsGet.mockReturnValue(JSON.stringify({ hosts: [host], paired: true, roots: [] }));
            registerDeviceIpc({
                ...options,
                onFolders: (given) => {
                    folders = given;
                },
            });

            expect(folders?.servers?.hosts()).toStrictEqual([host]);
            expect(folders?.servers?.sshHosts().map((entry) => entry.alias)).toStrictEqual(["build"]);
            expect(typeof folders?.servers?.username()).toBe("string");
        });

        it("shows the window what is held back, and that it is a development build", async () => {
            expect(await invoke(LOCAL_CHANNEL.acpWorktreeCleanup, localEvent())).toEqual({ dev: true, kept: [], unlinked: [] });

            fake.packaged = true;
            expect(await invoke(LOCAL_CHANNEL.acpWorktreeCleanup, localEvent())).toMatchObject({ dev: false });
        });

        it.each([LOCAL_CHANNEL.acpWorktreeKeep, LOCAL_CHANNEL.acpWorktreeCommitRemove])("takes only ids for %s, never a path", async (channel) => {
            await expect(invoke(channel, localEvent(), "/home/me/repo", "0a1b2c3d")).rejects.toThrow("device: folder is invalid");
            await expect(invoke(channel, localEvent(), FOLDER, "../../etc")).rejects.toThrow("device: worktree is invalid");
        });

        it("asks in a native dialog worded from the core's own list, with Cancel the default, and commits nothing when it is cancelled", async () => {
            vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ checkboxChecked: false, response: 0 });

            await expect(invoke(LOCAL_CHANNEL.acpWorktreeCommitRemove, localEvent(), FOLDER, "0a1b2c3d")).resolves.toEqual({ message: "Cancelled.", status: "refused" });

            const [shown] = vi.mocked(dialog.showMessageBox).mock.calls.at(-1)?.slice(-1) as [{ buttons: string[]; defaultId: number; detail: string; message: string }];

            expect(shown.message).toContain("neore/0a1b2c3d");
            expect(shown.buttons[shown.defaultId]).toBe("Cancel");
            expect(shown.detail).toContain("commit hooks run");
            expect(shown.detail).toContain("Nothing is pushed");
            expect(shown.message + shown.detail).not.toContain("/code");
            expect(core.acpWorktreeUnregister).not.toHaveBeenCalled();
        });

        it("refuses the commit for ids the core does not list, without a dialog", async () => {
            vi.mocked(dialog.showMessageBox).mockClear();

            await expect(invoke(LOCAL_CHANNEL.acpWorktreeCommitRemove, localEvent(), FOLDER, "ffffffff")).resolves.toMatchObject({ message: "That worktree is not registered.", status: "refused" });
            expect(dialog.showMessageBox).not.toHaveBeenCalled();
        });

        it.each(["2027-01-05", NaN, -1, Date.UTC(2200, 0, 1), undefined])("refuses %j as the time to run the cleanup as of", async (bad) => {
            await expect(invoke(LOCAL_CHANNEL.acpWorktreeRunCleanup, localEvent(), bad)).rejects.toThrow("device: time is invalid");
        });

        it("runs the cleanup as of a day only in a development build", async () => {
            const asOf = Date.UTC(2027, 0, 5);

            await expect(invoke(LOCAL_CHANNEL.acpWorktreeRunCleanup, localEvent(), asOf)).resolves.toMatchObject({ dev: true });

            fake.packaged = true;
            await expect(invoke(LOCAL_CHANNEL.acpWorktreeRunCleanup, localEvent(), asOf)).rejects.toThrow("device: not available in this build");
        });
    });

    it("refuse a settings write from the site, so the page can never add a server or change its network tier", () => {
        const update = JSON.stringify({ mcpServers: [{ command: "x", name: "lan", network: "on" }] });

        expect(() => invoke(LOCAL_CHANNEL.settingsUpdate, siteEvent(), update)).toThrow("device: not the device window");
        expect(core.settingsUpdate).not.toHaveBeenCalled();
    });
});

describe("add-project machines (the site window)", () => {
    const PAIRED = {
        hosts: [{ address: "build.example.com", connected: true, deviceId: "srv-1", name: "build-box", port: 22, roots: ["/srv/app"], user: "deploy" }],
        paired: true,
        roots: [],
    };
    const call = [DEVICE_CHANNEL.browseMachineFolders, DEVICE_CHANNEL.createMachineFolder, DEVICE_CHANNEL.shareMachineFolder] as const;

    beforeEach(() => {
        core.settingsGet.mockReturnValue(JSON.stringify(PAIRED));
        core.status.mockReturnValue(JSON.stringify({ accountLabel: null, deviceId: "desk-1", platform: "macos" }));
        vi.mocked(dialog.showMessageBox).mockClear();
    });

    it("refuse every sender but the site", () => {
        for (const channel of [DEVICE_CHANNEL.listAddProjectMachines, DEVICE_CHANNEL.connectAddProjectMachine, ...call]) {
            expect(() => invoke(channel, foreignEvent(), {})).toThrow("device: untrusted sender");
        }

        expect(core.hostMakeDir).not.toHaveBeenCalled();
        expect(core.hostProbe).not.toHaveBeenCalled();
    });

    it("are not reachable from the device window's channels", () => {
        expect(Object.values(LOCAL_CHANNEL)).not.toContain(DEVICE_CHANNEL.createMachineFolder);
    });

    it("list this computer and the ssh host as the paired server", async () => {
        const rows = (await invoke(DEVICE_CHANNEL.listAddProjectMachines, siteEvent())) as { id: string | null; status: string }[];

        expect(rows.map((row) => [row.id, row.status])).toEqual([
            ["desk-1", "this-computer"],
            ["srv-1", "connected"],
        ]);
    });

    it("validate arguments in the main process before anything reaches the core", async () => {
        await expect(invoke(DEVICE_CHANNEL.createMachineFolder, siteEvent(), { machineId: "srv-1", path: "relative" })).rejects.toThrow("must be absolute");
        await expect(invoke(DEVICE_CHANNEL.createMachineFolder, siteEvent(), { machineId: "srv-1", path: "/a\0b" })).rejects.toThrow("device: path is invalid");
        await expect(invoke(DEVICE_CHANNEL.createMachineFolder, siteEvent(), { machineId: "srv-x", path: "/srv/new" })).rejects.toThrow("unknown machine");
        await expect(invoke(DEVICE_CHANNEL.connectAddProjectMachine, siteEvent(), "not-in-config")).rejects.toThrow("not in ~/.ssh/config");
        await expect(invoke(DEVICE_CHANNEL.browseMachineFolders, siteEvent(), "nope")).rejects.toThrow("device: request is invalid");
        expect(core.hostMakeDir).not.toHaveBeenCalled();
        expect(core.hostProbe).not.toHaveBeenCalled();
    });

    it("browse a connected server through the host", async () => {
        const page = await invoke(DEVICE_CHANNEL.browseMachineFolders, siteEvent(), { machineId: "srv-1", path: "/srv" });

        expect(core.hostBrowse).toHaveBeenCalledWith("srv-1", "/srv", undefined);
        expect(page).toMatchObject({ entries: [{ name: "app" }], path: "/srv" });
    });

    it("create a folder on a server only after the person confirms, and not when they decline", async () => {
        await invoke(DEVICE_CHANNEL.createMachineFolder, siteEvent(), { machineId: "srv-1", path: "/srv/new" });

        const [shown] = vi.mocked(dialog.showMessageBox).mock.calls.at(-1)?.slice(-1) as [{ detail: string; message: string }];

        expect(shown.message).toContain("build-box");
        expect(shown.detail).toContain("/srv/new");
        expect(core.hostMakeDir).toHaveBeenCalledWith("srv-1", "/srv/new");

        core.hostMakeDir.mockClear();
        vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ checkboxChecked: false, response: 0 });
        await expect(invoke(DEVICE_CHANNEL.createMachineFolder, siteEvent(), { machineId: "srv-1", path: "/srv/other" })).rejects.toThrow("declined");
        expect(core.hostMakeDir).not.toHaveBeenCalled();
    });

    it("share a folder only after the person confirms, and not when they decline", async () => {
        vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ checkboxChecked: false, response: 0 });
        await expect(invoke(DEVICE_CHANNEL.shareMachineFolder, siteEvent(), { machineId: "srv-1", path: "/data/p" })).rejects.toThrow("declined");
        expect(core.settingsUpdate).not.toHaveBeenCalled();

        await invoke(DEVICE_CHANNEL.shareMachineFolder, siteEvent(), { machineId: "srv-1", path: "/data/p" });
        expect(core.settingsUpdate).toHaveBeenCalledWith(JSON.stringify({ host: { deviceId: "srv-1", roots: ["/srv/app", "/data/p"] } }));
    });

    it("refuses to connect an ssh host that is not paired yet, and probes nothing", async () => {
        core.settingsGet.mockReturnValue(JSON.stringify({ hosts: [], paired: true, roots: [] }));

        await expect(invoke(DEVICE_CHANNEL.connectAddProjectMachine, siteEvent(), "build")).rejects.toThrow("pair this server first");
        expect(core.hostProbe).not.toHaveBeenCalled();
    });
});

describe("the figures for the Diagnostics page", () => {
    it("are for the site's main window alone, and only the views there are", async () => {
        await expect(invoke(DEVICE_CHANNEL.usage, siteEvent(), "/etc")).rejects.toThrow("that view of the figures does not exist");
        expect(() => invoke(DEVICE_CHANNEL.usage, foreignEvent(), "now")).toThrow("device: untrusted sender");
        await expect(invoke(DEVICE_CHANNEL.usage, siteEvent(), "day")).resolves.toMatchObject({ isKept: true, kind: "past", slow: [] });
    });

    it("take a Stop from there alone, by the id of a session, and signal nothing when there is nothing", async () => {
        expect(() => invoke(DEVICE_CHANNEL.usageStop, foreignEvent(), { force: false })).toThrow("device: untrusted sender");
        await expect(invoke(DEVICE_CHANNEL.usageStop, siteEvent(), { pid: 1 })).rejects.toThrow("a stop says whether it is forced");
        await expect(invoke(DEVICE_CHANNEL.usageStop, siteEvent(), { force: true, sessionId: 1 })).rejects.toThrow("session");
        await expect(invoke(DEVICE_CHANNEL.usageStop, siteEvent(), { force: true, sessionId: "web-nobody" })).resolves.toBe("gone");
    });
});

describe("the week of figures of what the agents used", () => {
    const history = (): string => path.join(fake.userData, "usage-history.json");

    /** Nothing is being written here, so a delete that was queued has its turn, and is done, before the next turn of the event loop. */
    const queueIsPast = async (): Promise<void> => {
        await new Promise((resolve) => {
            setImmediate(resolve);
        });
    };

    beforeEach(() => {
        writeFileSync(history(), "{}");
        invoke(DEVICE_CHANNEL.openSettings, siteEvent());
    });

    it("offers the closed-lid switch to the device window alone, off until somebody switches it on", async () => {
        expect(invoke(LOCAL_CHANNEL.lidAwakeGet, localEvent())).toMatchObject({ isHolding: false, isOn: false });
        expect(() => invoke(LOCAL_CHANNEL.lidAwakeGet, siteEvent())).toThrow("device: not the device window");
        expect(() => invoke(LOCAL_CHANNEL.lidAwakeSet, siteEvent(), true)).toThrow("device: not the device window");
        await expect(invoke(LOCAL_CHANNEL.lidAwakeSet, localEvent(), "yes")).rejects.toThrow("must be on or off");
    });

    it("is kept unless it is switched off in the device window, which deletes it and is remembered", async () => {
        expect(invoke(LOCAL_CHANNEL.usageMeasuringGet, localEvent())).toBe(true);
        expect(() => invoke(LOCAL_CHANNEL.usageMeasuringSet, siteEvent(), false)).toThrow("device: not the device window");
        expect(() => invoke(LOCAL_CHANNEL.usageMeasuringSet, localEvent(), "no")).toThrow("must be on or off");
        expect(existsSync(history())).toBe(true);

        invoke(LOCAL_CHANNEL.usageMeasuringSet, localEvent(), false);
        await vi.waitFor(() => expect(existsSync(history())).toBe(false));

        fake.handlers.clear();
        fake.windows.length = 0;
        registerDeviceIpc(options);
        invoke(DEVICE_CHANNEL.openSettings, siteEvent());

        expect(invoke(LOCAL_CHANNEL.usageMeasuringGet, localEvent())).toBe(false);
    });

    it("stays when the switch cannot be read, though nothing is measured then", async () => {
        writeFileSync(path.join(fake.userData, "usage-measuring.json"), "{broken");
        fake.handlers.clear();
        fake.windows.length = 0;
        registerDeviceIpc(options);
        invoke(DEVICE_CHANNEL.openSettings, siteEvent());
        await queueIsPast();

        expect(invoke(LOCAL_CHANNEL.usageMeasuringGet, localEvent())).toBe(false);
        expect(existsSync(history())).toBe(true);
    });

    it("goes with an unpair", async () => {
        await invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { unpair: true });

        await vi.waitFor(() => expect(existsSync(history())).toBe(false));
    });

    it.each([
        ["goes with a pairing to another device", "dev-old", false],
        ["stays when the same device is paired again", "dev-new", true],
    ])("%s", async (_case, before, stays) => {
        core.status.mockReturnValue(JSON.stringify({ accountLabel: null, deviceId: before, platform: "macos" }));
        core.pair.mockResolvedValue(true);
        await invoke(DEVICE_CHANNEL.pair, siteEvent(), { accountLabel: "me", deviceId: "dev-new", secret: "a".repeat(64) });
        await queueIsPast();

        expect(existsSync(history())).toBe(stays);
    });
});

describe("copy diagnostics", () => {
    const VIEW = {
        hosts: [
            {
                acpAgents: [],
                acpConsents: [],
                acpContext: false,
                address: "build.example.com",
                agentsSupported: true,
                allowShellNetwork: false,
                alternates: [],
                connected: true,
                deviceId: "srv-1",
                forwardAgent: false,
                guidanceEpoch: 0,
                identityFile: null,
                multiplexed: true,
                name: "build-box",
                platform: "linux",
                port: 22,
                reconnect: null,
                requireShellSandbox: true,
                roots: [],
                route: null,
                sandboxDetail: "Landlock ABI 5",
                user: "deploy",
            },
        ],
        mcpServers: [],
        mcpStatus: [],
        paired: true,
        requireShellSandbox: true,
        roots: [],
        sandboxUnavailable: null,
        shellNetwork: "off",
    };

    beforeEach(() => {
        fake.clipboardWrite.mockClear();
        core.settingsGet.mockReturnValue(JSON.stringify(VIEW));
        invoke(DEVICE_CHANNEL.openSettings, siteEvent());
    });

    it("writes the server's diagnostics to the clipboard for the device window", () => {
        invoke(LOCAL_CHANNEL.copyDiagnostics, localEvent(), "srv-1");

        expect(fake.clipboardWrite).toHaveBeenCalledTimes(1);

        const text = String(fake.clipboardWrite.mock.calls[0]?.[0]);

        expect(text).toContain("Neore diagnostics: server build-box");
        expect(text).toContain("Neore: 1.2.3");
        expect(text).toContain("Route: deploy@build.example.com:22");
        expect(text).toContain("Shell sandbox: landlock");
    });

    it("writes the diagnostics of this computer when no server is named, and refuses an unknown server", async () => {
        await invoke(LOCAL_CHANNEL.copyDiagnostics, localEvent());

        expect(String(fake.clipboardWrite.mock.calls[0]?.[0])).toContain("Neore diagnostics: this computer");
        await expect(invoke(LOCAL_CHANNEL.copyDiagnostics, localEvent(), "nope")).rejects.toThrow("That server is not on this computer.");
        expect(fake.clipboardWrite).toHaveBeenCalledTimes(1);
    });

    it("writes nothing for the site", () => {
        expect(() => invoke(LOCAL_CHANNEL.copyDiagnostics, siteEvent(), "srv-1")).toThrow("device: not the device window");
        expect(fake.clipboardWrite).not.toHaveBeenCalled();
    });
});

describe("servers over SSH", () => {
    const spec = { address: "build.example.com", name: "build-box", port: 2222, user: "deploy" };

    it("refuse every sender but the site", () => {
        for (const channel of [DEVICE_CHANNEL.hostProbe, DEVICE_CHANNEL.hostConnect, DEVICE_CHANNEL.hostDisconnect]) {
            expect(() => invoke(channel, foreignEvent(), spec)).toThrow("device: untrusted sender");
        }

        expect(() => invoke(DEVICE_CHANNEL.hostPair, foreignEvent(), {})).toThrow("device: untrusted sender");
        expect(core.hostProbe).not.toHaveBeenCalled();
        expect(core.hostPair).not.toHaveBeenCalled();
    });

    it("pass a validated server and its secret to the core as JSON", async () => {
        await expect(invoke(DEVICE_CHANNEL.hostProbe, siteEvent(), spec)).resolves.toMatchObject({ platform: "linux" });
        expect(JSON.parse(core.hostProbe.mock.calls[0]?.[0] as string)).toEqual(spec);

        // Agent forwarding is not the page's to ask for: it never reaches the core.
        await invoke(DEVICE_CHANNEL.hostProbe, siteEvent(), { ...spec, forwardAgent: true });

        expect(core.hostProbe.mock.calls[1]?.[0]).not.toContain("forwardAgent");

        await invoke(DEVICE_CHANNEL.hostPair, siteEvent(), { deviceId: "host-1", secret: "c".repeat(64), spec: { ...spec, identityFile: "/home/me/.ssh/id" } });

        expect(core.hostPair).toHaveBeenCalledWith(expect.stringContaining('"identityFile":"/home/me/.ssh/id"'), "host-1", "c".repeat(64));
    });

    it("reject a malformed server before the core", async () => {
        await expect(invoke(DEVICE_CHANNEL.hostProbe, siteEvent(), { ...spec, port: 70_000 })).rejects.toThrow("device: port is invalid");
        await expect(invoke(DEVICE_CHANNEL.hostProbe, siteEvent(), { ...spec, address: "" })).rejects.toThrow("device: address is invalid");
        await expect(invoke(DEVICE_CHANNEL.hostProbe, siteEvent(), { ...spec, user: 7 })).rejects.toThrow("device: user is invalid");
        await expect(invoke(DEVICE_CHANNEL.hostProbe, siteEvent(), { ...spec, name: "prod\n\nApprove?" })).rejects.toThrow("device: name is invalid");
        await expect(invoke(DEVICE_CHANNEL.hostProbe, siteEvent(), "build-box")).rejects.toThrow("device: server is invalid");
        await expect(invoke(DEVICE_CHANNEL.hostPair, siteEvent(), { deviceId: "host-1", secret: "x", spec: {} })).rejects.toThrow("is invalid");
        expect(core.hostProbe).not.toHaveBeenCalled();
    });

    it("ask the core for a server's own manifest by its device id", async () => {
        await invoke(DEVICE_CHANNEL.manifest, siteEvent(), "host-1");
        await invoke(DEVICE_CHANNEL.manifest, siteEvent());

        // The simulators are a kind an older backend refuses: only a page that names it gets them.
        await invoke(DEVICE_CHANNEL.manifest, siteEvent(), undefined, ["simulator"]);
        await invoke(DEVICE_CHANNEL.manifest, siteEvent(), undefined, "simulator");

        expect(core.manifest.mock.calls).toEqual([
            ["host-1", false],
            [undefined, false],
            [undefined, true],
            [undefined, false],
        ]);
        await expect(invoke(DEVICE_CHANNEL.manifest, siteEvent(), 7)).rejects.toThrow("device: deviceId is invalid");
    });

    it("sends this computer's manifest at once, whatever becomes of its repositories' hashes", async () => {
        const consents = Array.from({ length: 60 }, (_unused, index) => {
            return { agentKey: "alpha", folderId: `f${String(index)}`, folderPath: `/f${String(index)}` };
        });

        core.acpView.mockReturnValue(JSON.stringify({ agents: [], consents, envNames: [] }));
        core.acpSetRepoKeys.mockImplementation(() => {
            throw new Error("a repository key is not of the right shape");
        });

        await expect(invoke(DEVICE_CHANNEL.manifest, siteEvent())).resolves.toBeDefined();
        expect(core.acpSetRepoKeys).not.toHaveBeenCalled();
    });

    it("report the app version with this computer's manifest only", async () => {
        const own = (await invoke(DEVICE_CHANNEL.manifest, siteEvent())) as Record<string, unknown>;
        const server = (await invoke(DEVICE_CHANNEL.manifest, siteEvent(), "host-1")) as Record<string, unknown>;

        expect(own.appVersion).toBe("1.2.3");
        expect(server).not.toHaveProperty("appVersion");
    });

    it("keep removing a server and forgetting its key out of the page's reach", () => {
        for (const channel of [
            LOCAL_CHANNEL.hostRemove,
            LOCAL_CHANNEL.hostForgetKey,
            LOCAL_CHANNEL.hostConnect,
            LOCAL_CHANNEL.hostDisconnect,
            LOCAL_CHANNEL.hostUpgrade,
        ]) {
            expect(() => invoke(channel, siteEvent(), "host-1")).toThrow("device: not the device window");
        }

        expect(core.hostRemove).not.toHaveBeenCalled();
        expect(core.hostForgetKey).not.toHaveBeenCalled();
        expect(core.hostUpgrade).not.toHaveBeenCalled();
    });

    it("let only the device window install a server's host software, for a valid device id", async () => {
        invoke(DEVICE_CHANNEL.openSettings, siteEvent());

        await expect(invoke(LOCAL_CHANNEL.hostUpgrade, localEvent(), "host-1")).resolves.toStrictEqual({ alreadyCurrent: false, version: "0.1.0" });
        expect(core.hostUpgrade).toHaveBeenCalledWith("host-1");

        await expect(invoke(LOCAL_CHANNEL.hostUpgrade, localEvent(), 7)).rejects.toThrow("device: deviceId is invalid");
        expect(core.hostUpgrade).toHaveBeenCalledTimes(1);
    });

    it("keep a server's files out of the page's reach and validate what the device window asks for", async () => {
        for (const channel of [LOCAL_CHANNEL.hostFilesList, LOCAL_CHANNEL.hostFileRead, LOCAL_CHANNEL.hostDownload]) {
            expect(() => invoke(channel, siteEvent(), "host-1", "/srv/app")).toThrow("device: not the device window");
        }

        invoke(DEVICE_CHANNEL.openSettings, siteEvent());

        await expect(invoke(LOCAL_CHANNEL.hostFilesList, localEvent(), "host-1", "", undefined)).resolves.toMatchObject({ host: "build-box", next: null });
        await invoke(LOCAL_CHANNEL.hostFilesList, localEvent(), "host-1", "/srv/app", "m");
        await invoke(LOCAL_CHANNEL.hostFileRead, localEvent(), "host-1", "/srv/app/a.txt");

        expect(core.hostFilesList.mock.calls).toEqual([
            ["host-1", "", undefined],
            ["host-1", "/srv/app", "m"],
        ]);
        expect(core.hostFileRead).toHaveBeenCalledWith("host-1", "/srv/app/a.txt");

        await expect(invoke(LOCAL_CHANNEL.hostFilesList, localEvent(), 7, "")).rejects.toThrow("device: deviceId is invalid");
        await expect(invoke(LOCAL_CHANNEL.hostFilesList, localEvent(), "host-1", 3)).rejects.toThrow("device: path is invalid");
        await expect(invoke(LOCAL_CHANNEL.hostFileRead, localEvent(), "host-1", 7)).rejects.toThrow("device: path is invalid");
        expect(core.hostFilesList).toHaveBeenCalledTimes(2);
    });

    it("download a folder only into a file the person picks in a native dialog", async () => {
        invoke(DEVICE_CHANNEL.openSettings, siteEvent());

        // The window names the folder; it has no way to name where the archive goes.
        await expect(invoke(LOCAL_CHANNEL.hostDownload, localEvent(), "host-1", "/srv/app/my:src", "/etc/passwd")).resolves.toMatchObject({ files: 1 });
        expect(core.hostDownload).toHaveBeenCalledWith("host-1", "/srv/app/my:src", "/home/me/Downloads/app.tar");
        expect(vi.mocked(dialog.showSaveDialog).mock.calls[0]?.at(-1)).toMatchObject({ defaultPath: path.join(fake.userData, "my_src.tar") });

        vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: true, filePath: "" });

        await expect(invoke(LOCAL_CHANNEL.hostDownload, localEvent(), "host-1", "/srv/app")).resolves.toBeNull();
        expect(core.hostDownload).toHaveBeenCalledTimes(1);

        await expect(invoke(LOCAL_CHANNEL.hostDownload, localEvent(), "host-1", "")).resolves.toMatchObject({ files: 1 });
        expect(vi.mocked(dialog.showSaveDialog).mock.calls.at(-1)?.at(-1)).toMatchObject({ defaultPath: path.join(fake.userData, "folder.tar") });
    });

    it("let the device window manage a server", async () => {
        invoke(DEVICE_CHANNEL.openSettings, siteEvent());
        invoke(LOCAL_CHANNEL.hostForgetKey, localEvent(), "host-1");
        await invoke(LOCAL_CHANNEL.hostRemove, localEvent(), "host-1");
        invoke(LOCAL_CHANNEL.hostDisconnect, localEvent(), "host-1");
        await invoke(LOCAL_CHANNEL.hostConnect, localEvent(), "host-1");

        expect(core.hostForgetKey).toHaveBeenCalledWith("host-1");
        expect(core.hostRemove).toHaveBeenCalledWith("host-1");
        expect(core.hostDisconnect).toHaveBeenCalledWith("host-1");
        expect(core.hostConnect).toHaveBeenCalledWith("host-1", true);
    });

    it("let only the device window's Retry start the reconnect attempts over", async () => {
        await invoke(DEVICE_CHANNEL.hostConnect, siteEvent(), "host-1");

        expect(core.hostConnect).toHaveBeenLastCalledWith("host-1", false);
    });
});

describe("coding agents on a server", () => {
    const START = {
        agentKey: "claude",
        agentLabel: "Claude on build-box",
        folderId: "f1",
        folderLabel: "app",
        folderPath: "/srv/app",
        kind: "start",
        sessionId: "s9",
        threadId: "t9",
    };
    const prepared = (extra: Record<string, unknown>): string =>
        JSON.stringify({ callId: "c9", command: START, expiresAt: Date.now() + 60_000, refusal: null, ...extra });
    const SERVER_VIEW = {
        hosts: [
            {
                acpAgents: [{ args: [], command: "/opt/agent", envNames: [], install: null, key: "claude", label: "Claude" }],
                acpConsents: [{ agentKey: "claude", folderId: "f1", folderLabel: "app", folderPath: "/srv/app" }],
                deviceId: "srv-1",
                name: "build-box",
            },
        ],
        paired: true,
        roots: [],
    };

    it("starts a command for a server through that server's host and never as a process of this computer", async () => {
        core.settingsGet.mockReturnValue(JSON.stringify(SERVER_VIEW));
        core.acpPrepare.mockReturnValue(prepared({ deviceId: "srv-1", server: "build-box" }));

        await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: ACP_ENVELOPE, signature: ACP_SIGNATURE });

        // Planned by the core for the server (not for this computer), and handed to the server's host.
        await vi.waitFor(() => expect(core.hostAgentStart).toHaveBeenCalledWith("srv-1", 1, "claude", "/srv/app"));
        expect(core.acpHostSpawnPlan).toHaveBeenCalledWith("srv-1", "claude", "/srv/app");
        expect(core.acpSpawnPlanAsync).not.toHaveBeenCalled();
        expect(spawnAgent).not.toHaveBeenCalled();
        expect(core.acpSign).toHaveBeenLastCalledWith(ACP_ENVELOPE, ACP_SIGNATURE, "accepted");
    });

    it("starts a command for this computer as a process of its own and asks the core for nothing about a server", async () => {
        core.acpPrepare.mockReturnValue(prepared({ deviceId: "desk-1", server: null }));
        core.acpSpawnPlanAsync.mockImplementation(() => {
            throw new Error("that folder is not allowed");
        });

        await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: ACP_ENVELOPE, signature: ACP_SIGNATURE });

        await vi.waitFor(() => expect(core.acpSpawnPlanAsync).toHaveBeenCalledWith("claude", "/srv/app"));
        expect(core.acpHostSpawnPlan).not.toHaveBeenCalled();
        expect(core.hostAgentStart).not.toHaveBeenCalled();
    });

    describe("a web-started session on the gateway route", () => {
        /** Obviously fake. */
        const TOKEN = "gk_test_planted";
        /** The build's gateway address: no `NEORE_GATEWAY_URL` is defined for a test, so it is the development default. */
        const GATEWAY = "http://localhost:8787";
        const OWN_PLAN = JSON.stringify({ args: [], command: "agent", cwd: "/srv/app", env: {}, firstParty: true, gatewayRoute: true, scratch: false, secretNames: [] });
        /** What the ingest answers from now on, when the test sets it. */
        let answerIngest: (() => Response) | undefined;
        let backendPosts: { check?: string; deviceId?: string; folderId?: string; sessionId?: string; url: string }[];

        beforeEach(() => {
            backendPosts = [];
            answerIngest = undefined;
            vi.stubGlobal(
                "fetch",
                vi.fn(async (url: unknown, init?: { body?: string }) => {
                    const { payload } = JSON.parse(String(init?.body)) as { payload: string };

                    backendPosts.push({ ...(JSON.parse(payload) as object), url: String(url) });

                    if (String(url).endsWith("/hosts/gateway-token")) {
                        return Response.json({ budget: 5, expiresAt: 1, token: TOKEN });
                    }

                    if (answerIngest !== undefined && String(url).endsWith("/hosts/ingest")) {
                        return answerIngest();
                    }

                    return Response.json(String(url).endsWith("/revoke") ? { revoked: 1 } : { ended: false, next: 0, threadId: "thread-1" });
                }),
            );
            core.status.mockReturnValue(JSON.stringify({ accountLabel: null, deviceId: "desk-1", platform: "macos" }));
            invoke(DEVICE_CHANNEL.openSettings, siteEvent());
        });

        const mintAndRevoke = (): { check?: string; deviceId?: string; folderId?: string; sessionId?: string }[] =>
            backendPosts.filter((post) => post.url.endsWith("/hosts/gateway-token") || post.url.endsWith("/hosts/gateway-token/revoke"));

        describe("with the session still running when the pairing goes", () => {
            let scratch: InstanceType<typeof Scratch>;
            /** How many requests had reached the backend when the core was asked to change the pairing. */
            let postsWhenPairingChanged: number | undefined;

            beforeEach(async () => {
                scratch = new Scratch();
                postsWhenPairingChanged = undefined;

                const actual = await vi.importActual<typeof import("../acp/process")>("../acp/process");
                // A plan as the core makes it for Neore's own agent: the scripted agent stands in for it, and takes the first stdin line (the keys) the plan names.
                const plan = JSON.stringify({
                    ...scratch.plan({ FAKE_AGENT_KEYS_ON_STDIN: "1" }, scratch.work),
                    firstParty: true,
                    gatewayRoute: true,
                    secretNames: [],
                    secrets: {},
                    secretsLine: "{}\n",
                });

                core.acpPrepare.mockReturnValue(prepared({ deviceId: "desk-1", server: null }));
                core.acpSpawnPlanAsync.mockImplementation(async () => plan);
                // The session is open once the real child process has started and answered the handshake: the test waits for that event itself,
                // not for a polling window, which a loaded runner outlasts (a start spawns a Node process).
                const opened = new Promise<void>((resolve) => {
                    core.acpSessionOpened.mockImplementation((...args: unknown[]) => {
                        if (args[0] === "s9") {
                            resolve();
                        }

                        return true;
                    });
                });

                core.settingsGet.mockReturnValue(JSON.stringify({ hosts: [], paired: true, roots: [] }));
                core.settingsUpdate.mockImplementation(() => {
                    postsWhenPairingChanged = backendPosts.length;

                    return JSON.stringify({ acpContext: false, hosts: [], paired: false, roots: [] });
                });
                core.pair.mockImplementation(async () => {
                    postsWhenPairingChanged = backendPosts.length;

                    return true;
                });
                spawnAgent.mockImplementationOnce((plan_, key) => actual.spawnAgent(plan_, key));
                await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: ACP_ENVELOPE, signature: ACP_SIGNATURE });
                await opened;
                expect(mintAndRevoke().map((post) => post.check)).toEqual(["gateway_mint"]);
            });

            afterEach(async () => {
                await invoke(LOCAL_CHANNEL.acpSessions, localEvent());
                scratch.dispose();
            });

            it("is ended and its token given back, signed, before an unpair clears the pairing", async () => {
                await invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { unpair: true });

                // The revoke reached the backend before the core was asked to forget the pairing, and the session is over.
                expect(mintAndRevoke().map((post) => post.check)).toEqual(["gateway_mint", "gateway_revoke"]);
                expect(backendPosts.indexOf(mintAndRevoke()[1] as never)).toBeLessThan(postsWhenPairingChanged ?? -1);
                expect(mintAndRevoke()[1]).toMatchObject({ deviceId: "desk-1", sessionId: "s9" });
                await vi.waitFor(() => expect(core.acpSessionClosed).toHaveBeenCalledWith("s9"));
            });

            describe("because the account removed this computer", () => {
                const approve = () =>
                    core.acpView.mockReturnValue(
                        JSON.stringify({
                            agents: [{ args: [], command: "/opt/agent", envNames: [], install: null, key: "claude", label: "Claude" }],
                            consents: [{ agentKey: "claude", folderId: "f1", folderLabel: "app", folderPath: scratch.work }],
                        }),
                    );
                /** Something a test holds open until it says so. */
                const latch = () => {
                    let open!: () => void;
                    // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
                    const opened = new Promise<void>((resolve) => {
                        open = resolve;
                    });

                    return { open, opened };
                };
                const deliver = (callId: string, command: object) => {
                    approve();
                    core.acpPrepare.mockReturnValue(
                        prepared({ callId, command: { folderId: "f1", folderLabel: "app", folderPath: scratch.work, ...command }, deviceId: "desk-1", server: null }),
                    );

                    return invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: ACP_ENVELOPE, signature: ACP_SIGNATURE });
                };

                /** A second session opened in an approved folder, idle: its question of the minute is all this computer tells the backend. */
                const contact = async (): Promise<void> => {
                    const actual = await vi.importActual<typeof import("../acp/process")>("../acp/process");
                    const every = vi.spyOn(globalThis, "setInterval");

                    approve();
                    core.acpPrepare.mockReturnValue(prepared({ callId: "c10", command: { ...START, sessionId: "s10", threadId: "t10" }, deviceId: "desk-1", server: null }));
                    spawnAgent.mockImplementationOnce((plan_, key) => actual.spawnAgent(plan_, key));
                    await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: ACP_ENVELOPE, signature: ACP_SIGNATURE });
                    await vi.waitFor(() => expect(backendPosts.some((post) => post.sessionId === "s10" && post.url.endsWith("/hosts/ingest"))).toBe(true), 5000);

                    const ask = every.mock.calls.find(([, ms]) => ms === SESSION_CHECK_MS)?.[0] as () => void;

                    every.mockRestore();
                    answerIngest = () => Response.json({ error: "device_removed", payload: "notice", signature: "signature" }, { status: 401 });
                    // Asked only once the session's chat is known here, a moment after its open was answered.
                    await vi.waitFor(() => {
                        ask();
                        expect(core.removalNoticeHolds).toHaveBeenCalledWith("desk-1", "notice", "signature");
                    }, 5000);
                };

                it("is ended whatever the person approved, says so in the window, and starts none until the pairing changes", async () => {
                    const cancelRemote = vi.spyOn(AgentSignIn.prototype, "cancelRemote");

                    await invoke(LOCAL_CHANNEL.acpSignInAttempts, localEvent());
                    core.removalNoticeHolds.mockReturnValue(true);
                    await contact();

                    await vi.waitFor(() => {
                        expect(core.acpSessionClosed).toHaveBeenCalledWith("s9");
                        expect(core.acpSessionClosed).toHaveBeenCalledWith("s10");
                    });
                    expect(core.agentUsageSettled.mock.calls).toEqual([["desk-1", null, true]]);
                    expect(cancelRemote).toHaveBeenCalledOnce();
                    expect(core.stopShellJobs).toHaveBeenCalledOnce();
                    // Nothing of the person's is cleared from afar: the pairing stands until they unpair here.
                    expect(core.settingsUpdate).not.toHaveBeenCalled();
                    expect(await invoke(LOCAL_CHANNEL.settingsGet, localEvent())).toMatchObject({ isRemoved: true, paired: true });
                    await expect(invoke(LOCAL_CHANNEL.acpStart, localEvent(), "claude", "/srv/app")).rejects.toThrow("removed from your account");
                });

                it.each([
                    ["stops a clone that is running", true],
                    ["leaves a clone running when the notice does not hold", false],
                ])("%s", async (_name, isHolding) => {
                    const clone = latch();

                    vi.mocked(cloneRepo).mockClear();
                    vi.mocked(cloneRepo).mockImplementationOnce(async () => await clone.opened);

                    const cloning = deliver("c11", { directory: "repo", kind: "clone", url: "https://example.com/repo.git" });

                    await vi.waitFor(() => expect(cloneRepo).toHaveBeenCalledOnce());
                    core.removalNoticeHolds.mockReturnValue(isHolding);
                    await contact();

                    expect(vi.mocked(cloneRepo).mock.calls[0]?.[0].signal?.aborted).toBe(isHolding);

                    clone.open();
                    await cloning;
                });

                it("stops a commit that waited for its folder's lock and gets it only afterwards", async () => {
                    const folder = latch();
                    const lock = vi.spyOn(WorktreeLocks.prototype, "run").mockImplementationOnce(async (_key, work) => {
                        await folder.opened;

                        return await work();
                    });

                    vi.mocked(commitAndPush).mockClear();

                    const committing = deliver("c12", { kind: "commit", message: "work", paths: ["a.txt"] });

                    await vi.waitFor(() => expect(lock).toHaveBeenCalledOnce());
                    lock.mockRestore();
                    core.removalNoticeHolds.mockReturnValue(true);
                    await contact();
                    expect(commitAndPush).not.toHaveBeenCalled();

                    folder.open();
                    await committing;

                    expect(vi.mocked(commitAndPush).mock.calls[0]?.[0].signal?.aborted).toBe(true);
                });

                it("refuses a restore that waited for its root's lock and gets it only afterwards", async () => {
                    const folder = latch();
                    const lock = vi.spyOn(WorktreeLocks.prototype, "run").mockImplementationOnce(async (_key, work) => {
                        await folder.opened;

                        return await work();
                    });
                    const restoring = deliver("c13", { checkpointId: `ckpt_${"e".repeat(40)}`, dryRun: false, kind: "restore", planToken: "a".repeat(64), selected: [0] });

                    await vi.waitFor(() => expect(lock).toHaveBeenCalledOnce());
                    lock.mockRestore();
                    core.removalNoticeHolds.mockReturnValue(true);
                    await contact();
                    // The folder's switch is on: without the removal the answer is that the checkpoint is not there.
                    const approved = JSON.parse(core.acpView()) as object;

                    core.acpView.mockReturnValue(JSON.stringify({ ...approved, folderFeatures: { f1: { checkpoints: true } } }));

                    folder.open();
                    await restoring;

                    expect(core.acpSign).toHaveBeenLastCalledWith(ACP_ENVELOPE, ACP_SIGNATURE, "not_enabled");
                });

                it("is left running when the notice does not hold", async () => {
                    core.removalNoticeHolds.mockReturnValue(false);
                    await contact();

                    expect(core.acpSessionClosed).not.toHaveBeenCalledWith("s9");
                    expect(await invoke(LOCAL_CHANNEL.settingsGet, localEvent())).not.toHaveProperty("isRemoved");
                });
            });

            it("is left alone by a pairing of the same device: the account does not change, so nothing is revoked by the time the core is asked to pair", async () => {
                await invoke(DEVICE_CHANNEL.pair, siteEvent(), { accountLabel: "me", deviceId: "desk-1", secret: "b".repeat(64) });

                expect(postsWhenPairingChanged).toBe(1);
            });

            it("is ended and its token given back before a pairing to another account is made", async () => {
                // Another account: its token is the old account's, and the new pairing cannot revoke it.
                await invoke(DEVICE_CHANNEL.pair, siteEvent(), { accountLabel: "other", deviceId: "desk-2", secret: "c".repeat(64) });
                expect(mintAndRevoke().map((post) => post.check)).toEqual(["gateway_mint", "gateway_revoke"]);
                expect(backendPosts.indexOf(mintAndRevoke()[1] as never)).toBeLessThan(postsWhenPairingChanged ?? -1);
                expect(mintAndRevoke()[1]).toMatchObject({ deviceId: "desk-1", sessionId: "s9" });
                await vi.waitFor(() => expect(core.acpSessionClosed).toHaveBeenCalledWith("s9"));
            });
        });

        it("on this computer asks for a token, makes the core's plan with it and the build's gateway address, and gives it back when the start fails", async () => {
            core.acpPrepare.mockReturnValue(prepared({ deviceId: "desk-1", server: null }));
            core.acpSpawnPlanAsync.mockImplementation(async () => OWN_PLAN);
            // The process cannot start (no real agent here): the start fails after the plan, which is when the token is owed back.
            spawnAgent.mockImplementationOnce(() => {
                throw new Error("could not start");
            });

            await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: ACP_ENVELOPE, signature: ACP_SIGNATURE });

            await vi.waitFor(() => expect(core.acpSpawnPlanAsync).toHaveBeenCalledWith("claude", "/srv/app", TOKEN, GATEWAY));
            // The first plan is made without a token: it is what says the route was chosen.
            expect(core.acpSpawnPlanAsync).toHaveBeenNthCalledWith(1, "claude", "/srv/app");
            // Signed by the core for this computer, naming the session and the folder the backend sent.
            expect(core.signTurn).toHaveBeenCalledWith(expect.stringContaining('"check":"gateway_mint"'));
            await vi.waitFor(() => expect(mintAndRevoke().map((post) => post.check)).toEqual(["gateway_mint", "gateway_revoke"]));
            expect(mintAndRevoke()[0]).toMatchObject({ deviceId: "desk-1", folderId: "f1", sessionId: "s9" });
            expect(mintAndRevoke()[1]).toMatchObject({ deviceId: "desk-1", sessionId: "s9" });
        });

        it("on a server hands the token and address to the host in the start's own arguments, signed as that server", async () => {
            core.settingsGet.mockReturnValue(JSON.stringify(SERVER_VIEW));
            core.acpPrepare.mockReturnValue(prepared({ deviceId: "srv-1", server: "build-box" }));
            core.acpHostSpawnPlan.mockReturnValue(OWN_PLAN);

            await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: ACP_ENVELOPE, signature: ACP_SIGNATURE });

            await vi.waitFor(() => expect(core.hostAgentStart).toHaveBeenCalledWith("srv-1", 1, "claude", "/srv/app", TOKEN, GATEWAY));
            expect(core.acpSpawnPlanAsync).not.toHaveBeenCalled();
            await vi.waitFor(() => expect(mintAndRevoke().map((post) => post.check)).toEqual(["gateway_mint", "gateway_revoke"]));
            expect(mintAndRevoke()[0]).toMatchObject({ deviceId: "srv-1", folderId: "f1", sessionId: "s9" });
        });
    });

    describe("messages of API keys", () => {
        const arrives = async (id: string, isOfKey = true, sessionId = `s-${id}`): Promise<void> => {
            const envelope = JSON.stringify({ callId: id, threadId: `t-${id}`, tool: "acp_send" });

            core.acpPrepare.mockReturnValue(
                JSON.stringify({ callId: id, command: { kind: "send", sessionId, text: "go", turnId: `u-${id}` }, deviceId: "desk-1", expiresAt: Date.now() + 60_000, ...isOfKey && { origin: { kind: "api_key", name: "CI", startsChat: false, switchId: "on-1" } }, refusal: null, server: null }),
            );
            await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope, signature: ACP_SIGNATURE });
        };
        const outcome = (): unknown => core.acpSign.mock.lastCall?.[2];
        const posted = (): string => vi.mocked(fetch).mock.calls.map(([, init]) => (typeof init?.body === "string" ? init.body : "")).join("\n");

        beforeEach(() => {
            vi.stubGlobal("fetch", vi.fn(async () => Response.json({ ended: false, next: 0, threadId: "thread-1" })));
            core.status.mockReturnValue(JSON.stringify({ accountLabel: null, deviceId: "desk-1", platform: "macos" }));
            invoke(DEVICE_CHANNEL.openSettings, siteEvent());
        });

        it("leave Continue to the person, whose signed call reaches the agent's session with all it says", async () => {
            const { AcpManager } = await import("../acp/manager");
            const status = vi.spyOn(AcpManager.prototype, "statusOf").mockReturnValue("idle");
            const toAgent = vi.spyOn(AcpManager.prototype, "send").mockReturnValue({ status: "started" });

            onTestFinished(() => {
                status.mockRestore();
                toAgent.mockRestore();
            });
            spawnAgent.mockImplementationOnce(() => {
                throw new Error("no agent in this test");
            });
            // The first start makes the manager.
            await requestStart(true);
            core.acpPrepare.mockReturnValue(
                JSON.stringify({ callId: "c1", command: { holdToAsking: true, keepStanding: true, keyWords: true, kind: "send", sessionId: "s1", text: "go", turnId: "u1" }, deviceId: "desk-1", expiresAt: Date.now() + 60_000, refusal: null, server: null }),
            );
            await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: JSON.stringify({ callId: "c1", threadId: "t1", tool: "acp_send" }), signature: ACP_SIGNATURE });

            expect(toAgent).toHaveBeenCalledExactlyOnceWith("s1", "go", expect.objectContaining({ holdToAsking: true, keepStanding: true, keyWords: true, origin: undefined, turnId: "u1" }));
        });

        it("takes three at once, the person's own beside them, and more once those are stopped", async () => {
            for (const id of ["k1", "k2", "k3"]) {
                // eslint-disable-next-line no-await-in-loop -- one after the other, as they arrive
                await arrives(id);
                expect(outcome()).toBe("accepted");
            }

            await arrives("k4");
            expect(outcome()).toBe("key_turns_full");

            await arrives("own", false);
            expect(outcome()).toBe("accepted");
            expect(invoke(LOCAL_CHANNEL.settingsGet, localEvent())).toMatchObject({ keyTurns: 3 });

            expect(await invoke(LOCAL_CHANNEL.stopKeyTurns, localEvent())).toBe(3);
            await arrives("k5");
            expect(outcome()).toBe("accepted");
        });

        it("count what an agent goes on with by itself, but not against a message for that very session", async () => {
            const { AcpManager } = await import("../acp/manager");
            const own = vi.spyOn(AcpManager.prototype, "originOwnTurns").mockImplementation((kind) => (kind === "api_key" ? [{ sessionId: "s-own", turnId: "own" }] : []));

            onTestFinished(() => own.mockRestore());
            spawnAgent.mockImplementationOnce(() => {
                throw new Error("no agent in this test");
            });
            await requestStart(true);
            await arrives("k5");
            await arrives("k6");

            await arrives("k7");
            expect(outcome()).toBe("key_turns_full");
            await arrives("k8", true, "s-own");
            expect(outcome()).toBe("accepted");
        });

        it("are stopped from the device window alone", () => {
            expect(() => invoke(LOCAL_CHANNEL.stopKeyTurns, siteEvent())).toThrow();
        });

        it("tell the person that a key starts an agent, and a click opens this window", async () => {
            const notify = vi.fn();
            const before = fake.windows.length;

            fake.handlers.clear();
            registerDeviceIpc({ ...options, notify });
            core.acpPrepare.mockReturnValue(
                JSON.stringify({
                    callId: "s1",
                    command: { agentKey: "claude", agentLabel: "Claude", folderId: "f1", folderLabel: "neore", folderPath: "/work", kind: "start", sessionId: "s1", threadId: "t1" },
                    deviceId: "desk-1",
                    expiresAt: Date.now() + 60_000,
                    origin: { kind: "api_key", name: "CI", startsChat: true, switchId: "on-1" },
                    refusal: null,
                    server: null,
                }),
            );
            await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: JSON.stringify({ callId: "s1", threadId: "t1", tool: "acp_start" }), signature: ACP_SIGNATURE });

            expect(notify).toHaveBeenCalledExactlyOnceWith("Started by the API key “CI”", expect.stringContaining("Claude works in neore"), expect.any(Function));
            (notify.mock.lastCall?.[2] as () => void)();
            expect(fake.windows).toHaveLength(before + 1);
        });

        const requestStart = async (startsChat: boolean): Promise<void> => {
            const command = { agentKey: "claude", agentLabel: "Claude", folderId: "f1", folderLabel: "neore", folderPath: "/work", kind: "start", sessionId: "s-k1", threadId: "t-k1" };

            core.acpSpawnPlanAsync.mockResolvedValue(JSON.stringify({ args: [], command: "claude-agent-acp", cwd: "/work", env: {}, firstParty: false, secretNames: [], secrets: {} }));
            core.acpPrepare.mockReturnValue(
                JSON.stringify({ callId: "start", command, deviceId: "desk-1", expiresAt: Date.now() + 60_000, origin: { kind: "api_key", name: "CI", startsChat, switchId: "on-1" }, refusal: null, server: null }),
            );
            await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: JSON.stringify({ callId: "start", threadId: "t-k1", tool: "acp_start" }), signature: ACP_SIGNATURE });
        };

        // Of a chat the key makes with an agent that cannot go without the project's settings, and of one it writes to whose agent has to start again.
        it.each([
            [true, "changed", "are not as you last saw them. Choose “Look again”"],
            [false, "changed", "are not as you last saw them. Choose “Look again”"],
            [false, "untrusted", "are not trusted yet"],
            [false, "unknown", "could not all be looked at"],
        ])("start no agent in a project the person did not accept, and are told why (makes the chat: %s, %s)", async (startsChat, standing, words) => {
            core.acpProjectStandingAsync.mockResolvedValue(standing);
            await arrives("k1");
            await requestStart(startsChat);

            await vi.waitFor(() => expect(posted()).toContain("start_failed"));
            expect(core.acpProjectStandingAsync).toHaveBeenCalledWith("claude", "/work");
            expect(spawnAgent).not.toHaveBeenCalled();
            expect(fake.notifications.at(-1)?.body).toContain(words);

            // One that comes for it later hears the same.
            await arrives("k2", true, "s-k1");
            expect(outcome()).toBe("project_untrusted");
        });

        it("start one without the project's settings for a chat of their own, whatever the project is", async () => {
            core.acpProjectAloneAsync.mockResolvedValue('{"ask":[],"deny":[],"folders":["/work"]}');
            core.acpProjectStandingAsync.mockResolvedValue("changed");
            spawnAgent.mockImplementationOnce(() => {
                throw new Error("no agent in this test");
            });
            await requestStart(true);

            await vi.waitFor(() => expect(spawnAgent).toHaveBeenCalledOnce());
            expect(core.acpProjectAloneAsync).toHaveBeenCalledWith("claude", "/work");
            expect(core.acpProjectStandingAsync).not.toHaveBeenCalled();
        });

        describe("a run nobody is there for", () => {
            const PAIR = ["claude", "0123456789abcdef"] as const;
            const nightly = { kind: "unattended", leaveBy: 5, name: "Nightly", source: "schedule", startsChat: true, switchId: "on-2" };

            const starts = async (id: string, plan: Promise<string> = new Promise(() => {}), origin: object = nightly, more: object = {}): Promise<void> => {
                const command = { agentKey: PAIR[0], agentLabel: "Claude", folderId: PAIR[1], folderLabel: "neore", folderPath: "/work", kind: "start", sessionId: `s-${id}`, threadId: `t-${id}`, ...more };

                core.acpSpawnPlanAsync.mockReturnValue(plan);
                core.acpPrepare.mockReturnValue(JSON.stringify({ callId: id, command, deviceId: "desk-1", expiresAt: Date.now() + 60_000, origin, refusal: null, server: null }));
                await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: JSON.stringify({ callId: id, threadId: `t-${id}`, tool: "acp_start" }), signature: ACP_SIGNATURE });
            };

            it.each([
                ["schedule", false],
                ["webhook", true],
            ])("started by a %s says whether others wrote its text as its worktree is made", async (source, bringsOthersText) => {
                core.acpView.mockReturnValue(
                    JSON.stringify({
                        agents: [],
                        consents: [{ agentKey: PAIR[0], folderId: PAIR[1], folderLabel: "neore", folderPath: "/work" }],
                        envNames: [],
                        folderFeatures: { [PAIR[1]]: { worktrees: true } },
                    }),
                );
                vi.mocked(startFolderOf).mockClear();
                vi.mocked(startFolderOf).mockResolvedValueOnce("/work.neore-worktrees/0a1b2c3d");
                await starts(`r-${source}`, undefined, { ...nightly, source }, { worktree: { id: "0a1b2c3d", only: true } });
                await vi.waitFor(() => expect(startFolderOf).toHaveBeenCalledOnce());
                expect(vi.mocked(startFolderOf).mock.lastCall?.[2]).toMatchObject({ bringsOthersText, isUnattended: true });
            });

            it("has what git says of its worktree handed to the core before the agent's process starts, where a rule is on", async () => {
                const plan = JSON.stringify({ args: [], command: "claude", cwd: "/work", env: {}, firstParty: false, secretNames: [], secrets: {} });
                const git = await import("../acp/worktree-git");
                const read = vi.spyOn(git, "readWorktreeGit").mockResolvedValue({ config: "c", folders: "f", index: "i" });

                onTestFinished(() => read.mockRestore());
                spawnAgent.mockImplementation(() => {
                    throw new Error("no agent in this test");
                });
                await starts("r1", Promise.resolve(plan));
                await vi.waitFor(() => expect(spawnAgent).toHaveBeenCalledOnce());
                expect(core.unattendedGitPathAsync).toHaveBeenCalledWith("s-r1");
                expect(read).not.toHaveBeenCalled();

                core.unattendedGitPathAsync.mockResolvedValue("/person/bin");
                await starts("r2", Promise.resolve(plan));
                await vi.waitFor(() => expect(spawnAgent).toHaveBeenCalledTimes(2));
                expect(read).toHaveBeenCalledExactlyOnceWith("/work", "/person/bin");
                expect(core.unattendedGitAsync).toHaveBeenCalledExactlyOnceWith("s-r2", null, { config: "c", folders: "f", index: "i" });
                expect(core.unattendedGitAsync.mock.invocationCallOrder[0]).toBeLessThan(spawnAgent.mock.invocationCallOrder[1] ?? 0);

                // A core that cannot take it costs the rules, and not the run.
                core.unattendedGitAsync.mockRejectedValue(new Error("gone"));
                await starts("r3", Promise.resolve(plan));
                await vi.waitFor(() => expect(spawnAgent).toHaveBeenCalledTimes(3));
            });

            it("has a rule judged by the name the agent gave this process, whatever the window says of it", async () => {
                const unattended = { agentKey: "claude", allowed: true, folderId: "f1", rules: { changeFiles: true } };

                await invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { expectPairingEpoch: 1, unattended: { ...unattended, agentName: "said by the window" } });
                expect(core.settingsUpdate).toHaveBeenLastCalledWith(JSON.stringify({ expectPairingEpoch: 1, unattended }));
            });

            it("tells the device window alone why an agent cannot have a rule", async () => {
                expect(() => invoke(LOCAL_CHANNEL.unattendedRules, siteEvent(), "claude")).toThrow();
                await expect(invoke(LOCAL_CHANNEL.unattendedRules, localEvent(), "claude")).toMatchObject({ changeFiles: null });
                expect(core.unattendedRulesOf).toHaveBeenCalledWith("claude", null);
            });

            it("is judged by the core with all it was signed with, and where it runs", async () => {
                await starts("r1");

                await vi.waitFor(() => expect(core.originRefusal).toHaveBeenCalledWith(JSON.stringify(nightly), "r1", "claude", "/work"));
            });

            it("is counted and stopped for its own agent and folder alone, and is no work of an API key", async () => {
                core.acpView.mockReturnValue(
                    JSON.stringify({ agents: [], consents: [{ agentKey: PAIR[0], folderId: PAIR[1], folderLabel: "neore", folderPath: "/work" }], envNames: [], folderFeatures: {}, worktrees: [] }),
                );
                await starts("r1");

                expect(await invoke(LOCAL_CHANNEL.unattendedWork, localEvent(), ...PAIR)).toBe(1);
                expect(await invoke(LOCAL_CHANNEL.unattendedWork, localEvent(), "codex", PAIR[1])).toBe(0);
                expect(await invoke(LOCAL_CHANNEL.stopUnattendedWork, localEvent(), PAIR[0], "fedcba9876543210")).toBe(0);
                expect(invoke(LOCAL_CHANNEL.settingsGet, localEvent())).toMatchObject({ keyTurns: 0 });

                expect(await invoke(LOCAL_CHANNEL.stopUnattendedWork, localEvent(), ...PAIR)).toBe(1);
                expect(await invoke(LOCAL_CHANNEL.unattendedWork, localEvent(), ...PAIR)).toBe(0);
            });

            it("goes on when a message of an API key waits for it, also once it may not run any more itself", async () => {
                let go: (plan: string) => void = () => {};

                await starts(
                    "r2",
                    // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
                    new Promise((resolve) => {
                        go = resolve;
                    }),
                );
                await vi.waitFor(() => expect(core.acpSpawnPlanAsync).toHaveBeenCalled());
                spawnAgent.mockImplementationOnce(() => {
                    throw new Error("no agent in this test");
                });
                await arrives("k1", true, "s-r2");
                core.originRefusal.mockReturnValue("unattended_late");
                go(JSON.stringify({ args: [], command: "claude", cwd: "/work", env: {}, firstParty: false, secretNames: [], secrets: {} }));
                await vi.waitFor(() => expect(spawnAgent).toHaveBeenCalledOnce());
            });

            it("takes one with text of others at a time, and the person's own beside it", async () => {
                const plan = new Promise<string>(() => {});
                const hook = { ...nightly, name: "Deploys", source: "webhook", switchId: "on-3" };
                const answer = (): unknown => core.acpSign.mock.lastCall?.[2];

                await starts("w1", plan, hook);
                core.acpSign.mockClear();
                await starts("w2", plan, hook);
                expect(answer()).toBe("unattended_turns_full");

                core.acpSign.mockClear();
                await starts("r1", plan);
                expect(answer()).not.toBe("unattended_turns_full");
            });

            it("is stopped in the sessions that are open too, in the folder and in its worktrees", async () => {
                const { AcpManager } = await import("../acp/manager");
                const open = (id: string, agentKey: string, folder: string) => {
                    return { agentKey, agentLabel: agentKey, folder, id, queued: 0, status: "busy" as const };
                };
                const other = "/work.neore-worktrees/0a1b2c3d";

                const summaries = vi.spyOn(AcpManager.prototype, "summaries").mockReturnValue([open("s1", "claude", "/work"), open("s2", "claude", other), open("s3", "codex", "/work"), open("s4", "claude", "/elsewhere")]);
                const turns = vi.spyOn(AcpManager.prototype, "originTurns").mockImplementation((kind) =>
                    (kind === "unattended" ? ["s1", "s3", "s4"].map((sessionId) => { return { sessionId, turnId: `u-${sessionId}` }; }) : []));
                const own = vi.spyOn(AcpManager.prototype, "originOwnTurns").mockImplementation((kind) => (kind === "unattended" ? [{ sessionId: "s2", turnId: "u-s2" }] : []));

                const cancelled = vi.spyOn(AcpManager.prototype, "cancelTurn").mockReturnValue(true);

                onTestFinished(() => {
                    for (const spy of [summaries, turns, own, cancelled]) {
                        spy.mockRestore();
                    }
                });

                const consent = { agentKey: PAIR[0], folderId: PAIR[1], folderLabel: "neore", folderPath: "/work" };

                core.acpView.mockReturnValue(
                    JSON.stringify({
                        agents: [],
                        consents: [consent, { ...consent, agentKey: "codex" }],
                        envNames: [],
                        folderFeatures: { [PAIR[1]]: { worktrees: true } },
                        worktrees: [{ branch: "neore/0a1b2c3d", folderId: PAIR[1], id: "0a1b2c3d", path: other, threadId: "t2" }],
                    }),
                );
                await starts("r1");

                // The start under way is one of them.
                expect(await invoke(LOCAL_CHANNEL.stopUnattendedWork, localEvent(), ...PAIR)).toBe(3);
                expect(cancelled.mock.calls.map(([sessionId, turnId]) => [sessionId, turnId])).toEqual([["s2", "u-s2"], ["s1", "u-s1"]]);
            });

            it("is stopped from the device window alone", () => {
                expect(() => invoke(LOCAL_CHANNEL.stopUnattendedWork, siteEvent(), ...PAIR)).toThrow();
                expect(() => invoke(LOCAL_CHANNEL.unattendedWork, siteEvent(), ...PAIR)).toThrow();
            });
        });

        describe("a start under way", () => {
            /** A start by a key whose plan the core is still making; answers what lets it go on. */
            const starting = async (): Promise<() => Promise<void>> => {
                const command = { agentKey: "claude", agentLabel: "Claude", folderId: "f1", folderLabel: "neore", folderPath: "/work", kind: "start", sessionId: "s-k1", threadId: "t-k1" };
                let go: (plan: string) => void = () => {};

                core.acpSpawnPlanAsync.mockImplementation(
                    async () =>
                        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
                        await new Promise<string>((resolve) => {
                            go = resolve;
                        }),
                );
                core.acpPrepare.mockReturnValue(
                    JSON.stringify({ callId: "start", command, deviceId: "desk-1", expiresAt: Date.now() + 60_000, origin: { kind: "api_key", name: "CI", startsChat: true, switchId: "on-1" }, refusal: null, server: null }),
                );
                await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: JSON.stringify({ callId: "start", threadId: "t-k1", tool: "acp_start" }), signature: ACP_SIGNATURE });
                await vi.waitFor(() => expect(core.acpSpawnPlanAsync).toHaveBeenCalled());

                return async () => {
                    go(JSON.stringify({ args: [], command: "claude", cwd: "/work", env: {}, firstParty: false, secretNames: [], secrets: {} }));
                    await new Promise((resolve) => {
                        setTimeout(resolve, 20);
                    });
                };
            };

            it("is listed as work, and called off with the rest: no agent starts", async () => {
                const goOn = await starting();

                expect(invoke(LOCAL_CHANNEL.settingsGet, localEvent())).toMatchObject({ keyTurns: 1 });
                expect(await invoke(LOCAL_CHANNEL.stopKeyTurns, localEvent())).toBe(1);
                await goOn();
                expect(spawnAgent).not.toHaveBeenCalled();
                expect(invoke(LOCAL_CHANNEL.settingsGet, localEvent())).toMatchObject({ keyTurns: 0 });
            });

            it("starts no agent once the switch is off, and the message that waits hears why", async () => {
                const goOn = await starting();

                await arrives("k1", true, "s-k1");
                core.originRefusal.mockReturnValue("key_starts_off");
                await goOn();
                expect(spawnAgent).not.toHaveBeenCalled();
                await vi.waitFor(() => expect(posted()).toContain(String.raw`\"stop\":\"key_starts_off\"`));
            });

            it("goes on when a message the person typed waits for it", async () => {
                const goOn = await starting();

                spawnAgent.mockImplementationOnce(() => {
                    throw new Error("no agent in this test");
                });
                await arrives("k1", false);
                await invoke(LOCAL_CHANNEL.stopKeyTurns, localEvent());
                core.originRefusal.mockReturnValue("key_starts_off");
                await goOn();
                expect(spawnAgent).toHaveBeenCalledOnce();
            });
        });
    });

    it("lets the mode of an agent be picked in the device window alone", async () => {
        expect(() => invoke(LOCAL_CHANNEL.acpSessionMode, siteEvent(), "s1", "auto")).toThrow();
        invoke(DEVICE_CHANNEL.openSettings, siteEvent());
        await expect(invoke(LOCAL_CHANNEL.acpSessionMode, localEvent(), "s1", "auto")).rejects.toThrow("no longer exists");
        await expect(invoke(LOCAL_CHANNEL.acpSessionMode, localEvent(), "s1", "")).rejects.toThrow("mode");
    });

    describe("a message held with account guidance", () => {
        const HELD_ENVELOPE = JSON.stringify({ callId: "c9", threadId: "t9", tool: "acp_send" });
        const send = (extra: Record<string, unknown>): string =>
            JSON.stringify({
                callId: "c9",
                command: { context: "GUIDANCE", kind: "send", sessionId: "s9", text: "go", turnId: "u9" },
                expiresAt: Date.now() + 60_000,
                refusal: null,
                ...extra,
            });
        let posts: { events: { error?: string; kind: string; reason?: string }[]; turnId?: string }[];
        /** What the core holds as the switches: this computer's and the server's. */
        const switches = (computer: boolean, server: boolean): string =>
            JSON.stringify({ ...SERVER_VIEW, acpContext: computer, hosts: [{ ...SERVER_VIEW.hosts[0], acpContext: server }] });
        /** The switches as the core holds them right now: what the settings view says, and what the dispatch check asks. */
        const setSwitches = (computer: boolean, server: boolean): void => {
            core.settingsGet.mockReturnValue(switches(computer, server));
            core.acpContextAllowed.mockImplementation((deviceId?: string) => (deviceId === undefined ? computer : server));
        };

        beforeEach(() => {
            posts = [];
            vi.stubGlobal(
                "fetch",
                vi.fn(async (_url: unknown, init?: { body?: string }) => {
                    const { payload } = JSON.parse(String(init?.body)) as { payload: string };

                    posts.push(JSON.parse(payload) as (typeof posts)[number]);

                    return Response.json({ ended: false, next: 0, threadId: "thread-1" });
                }),
            );
            core.status.mockReturnValue(JSON.stringify({ accountLabel: null, deviceId: "desk-1", platform: "macos" }));
            invoke(DEVICE_CHANNEL.openSettings, siteEvent());
        });

        const turnEnds = (): { error?: string; kind: string; reason?: string }[] =>
            posts.filter((post) => post.turnId === "u9").flatMap((post) => post.events.filter((event) => event.kind === "turn_end"));

        it("is removed, and its turn fails, when the switch for a server goes off, and not when it goes on", async () => {
            setSwitches(false, true);
            core.acpPrepare.mockReturnValue(send({ deviceId: "srv-1", server: "build-box" }));
            await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: HELD_ENVELOPE, signature: ACP_SIGNATURE });
            expect(core.acpSign).toHaveBeenLastCalledWith(HELD_ENVELOPE, ACP_SIGNATURE, "accepted");

            // What the core answers with is its settings after the change: the server's switch is on, then off.
            core.settingsUpdate.mockReturnValue(switches(false, true));
            await invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { host: { acpContext: true, deviceId: "srv-1" } });
            await invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { host: { deviceId: "srv-other", roots: [] } });
            expect(turnEnds()).toEqual([]);

            core.settingsUpdate.mockReturnValue(switches(false, false));
            await invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { host: { acpContext: false, deviceId: "srv-1" } });
            await vi.waitFor(() => expect(turnEnds()).toEqual([{ error: CONTEXT_SWITCHED_OFF, kind: "turn_end", reason: "failed", stop: "not_sent" }]));
        });

        it("answers a settings update with the settings as they are after the cleanup, not the snapshot taken when the core saved", async () => {
            // The update's own answer says this computer's switch is on; by the time the cleanup is over a pairing has reset it.
            core.settingsUpdate.mockReturnValue(switches(true, true));
            core.settingsGet.mockReturnValue(switches(false, false));

            const answer = await invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { roots: ["/x"] });

            expect(answer).toMatchObject({ acpContext: false, hosts: [{ acpContext: false, deviceId: "srv-1" }] });
        });

        it("is refused when the switch went off between the core's check and the dispatch, for this computer and for a server, and nothing is held", async () => {
            core.acpPrepare.mockReturnValue(send({ deviceId: "desk-1", server: null }));
            // This computer's switch is off now, though the core prepared the call while it was on; the server's is on and does not count.
            setSwitches(false, true);
            await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: HELD_ENVELOPE, signature: ACP_SIGNATURE });
            expect(core.acpSign).toHaveBeenLastCalledWith(HELD_ENVELOPE, ACP_SIGNATURE, "context_off");

            const serverEnvelope = JSON.stringify({ callId: "c10", threadId: "t9", tool: "acp_send" });

            core.acpPrepare.mockReturnValue(send({ callId: "c10", deviceId: "srv-1", server: "build-box" }));
            setSwitches(true, false);
            await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: serverEnvelope, signature: ACP_SIGNATURE });
            expect(core.acpSign).toHaveBeenLastCalledWith(serverEnvelope, ACP_SIGNATURE, "context_off");

            // Held nowhere: switching it off now has nothing to fail, and no turn was opened for either.
            await invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { acpContext: false });
            expect(posts.filter((post) => post.turnId === "u9")).toEqual([]);
        });

        it("ends the first-party agent's sessions when a shell setting of this computer or a server changed, and only then", async () => {
            const shell = (over: Record<string, unknown> = {}, server: Record<string, unknown> = {}) =>
                JSON.stringify({
                    ...SERVER_VIEW,
                    hosts: [{ ...SERVER_VIEW.hosts[0], allowShellNetwork: false, requireShellSandbox: true, ...server }],
                    requireShellSandbox: true,
                    shellNetwork: "off",
                    ...over,
                });
            const ownView = JSON.stringify({ agents: [{ args: ["agent"], command: "@neore-host", envNames: [], firstParty: true, install: null, key: "neore", label: "Neore" }], consents: [], envNames: [], worktrees: [] });
            const computer = vi.spyOn(manager.AcpManager.prototype, "closeFirstParty");
            const servers = vi.spyOn(ServerAgents.prototype, "closeFirstParty");

            try {
                core.acpView.mockReturnValue(ownView);
                // The manager and the servers exist once anything asked for them.
                await invoke(LOCAL_CHANNEL.acpSessions, localEvent());
                core.settingsGet.mockReturnValue(shell());

                // An update that leaves the shell settings alone ends nothing.
                core.settingsUpdate.mockReturnValue(shell());
                await invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { roots: ["/x"] });
                expect(computer).not.toHaveBeenCalled();
                expect(servers).not.toHaveBeenCalled();

                // "Require sandbox" off on this computer, and then the network tier: each ends the sessions of the agents the core says are Neore's own.
                core.settingsUpdate.mockReturnValue(shell({ requireShellSandbox: false }));
                await invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { requireShellSandbox: false });
                expect(computer).toHaveBeenCalledTimes(1);
                expect(computer.mock.calls[0]?.[0].agents[0]?.firstParty).toBe(true);
                expect(servers).not.toHaveBeenCalled();

                core.settingsGet.mockReturnValue(shell());
                core.settingsUpdate.mockReturnValue(shell({ shellNetwork: "dependencies" }));
                await invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { shellNetwork: "dependencies" });
                expect(computer).toHaveBeenCalledTimes(2);

                // A server's own switch ends that server's, not this computer's.
                core.settingsGet.mockReturnValue(shell());
                core.settingsUpdate.mockReturnValue(shell({}, { allowShellNetwork: true }));
                await invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { host: { allowShellNetwork: true, deviceId: "srv-1" } });
                expect(computer).toHaveBeenCalledTimes(2);
                expect(servers).toHaveBeenCalledWith("srv-1");
            } finally {
                computer.mockRestore();
                servers.mockRestore();
            }
        });

        it("builds no runtime for a server that has none when its switch goes off, and still reviews its approvals", async () => {
            core.settingsGet.mockReturnValue(JSON.stringify(SERVER_VIEW));
            // The servers exist once any command or settings read asked for them; this one has no runtime yet.
            await invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { roots: ["/x"] });

            const get = vi.spyOn(ServerAgents.prototype, "get");
            const review = vi.spyOn(ServerAgents.prototype, "reviewApprovals");

            try {
                await invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { host: { acpContext: false, deviceId: "srv-1" } });
                await invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { host: { acpContext: false, deviceId: "srv-not-mine" } });

                expect(get).not.toHaveBeenCalled();
                expect(review).toHaveBeenCalledTimes(2);
            } finally {
                get.mockRestore();
                review.mockRestore();
            }
        });

        it("fails while the pairing that signs its end is still there, when the computer is unpaired", async () => {
            setSwitches(true, false);
            core.acpPrepare.mockReturnValue(send({ deviceId: "desk-1", server: null }));
            await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: HELD_ENVELOPE, signature: ACP_SIGNATURE });

            let endsWhenUnpaired = -1;

            core.settingsUpdate.mockImplementation(() => {
                endsWhenUnpaired = turnEnds().length;

                return JSON.stringify({ acpContext: false, hosts: [], paired: false, roots: [] });
            });
            await invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { unpair: true });

            // The end of the turn had gone to the backend before the core dropped the pairing, not after.
            expect(endsWhenUnpaired).toBe(1);
            expect(turnEnds()).toEqual([{ error: CONTEXT_SWITCHED_OFF, kind: "turn_end", reason: "failed", stop: "not_sent" }]);
        });

        it("still reviews the servers' approvals when writing the command log fails, since the settings are already saved", async () => {
            setSwitches(true, true);
            core.acpPrepare.mockReturnValue(send({ callId: "held-on-server", deviceId: "srv-1", server: "build-box" }));
            await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: HELD_ENVELOPE, signature: ACP_SIGNATURE });
            core.acpPrepare.mockReturnValue(send({ deviceId: "desk-1", server: null }));
            await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: HELD_ENVELOPE, signature: ACP_SIGNATURE });

            const review = vi.spyOn(ServerAgents.prototype, "reviewApprovals");

            try {
                fake.refuseReceiptWrites = true;
                core.settingsUpdate.mockReturnValue(switches(false, true));
                await expect(invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { acpContext: false }) as Promise<unknown>).rejects.toThrow("ENOSPC");
                expect(review).toHaveBeenCalledTimes(1);
            } finally {
                fake.refuseReceiptWrites = false;
                review.mockRestore();
            }
        });

        it("clears nothing on an unpair while a withdrawal cannot be written, and unpairs on the retry", async () => {
            setSwitches(true, false);
            core.acpPrepare.mockReturnValue(send({ deviceId: "desk-1", server: null }));
            await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: HELD_ENVELOPE, signature: ACP_SIGNATURE });

            const receipts = path.join(fake.userData, "acp-host-receipts.json");

            fake.refuseReceiptWrites = true;
            core.settingsUpdate.mockReturnValue(switches(false, false));
            await expect(invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { acpContext: false }) as Promise<unknown>).rejects.toThrow("ENOSPC");

            const asked = core.settingsUpdate.mock.calls.length;

            // The pairing is not cleared while the withdrawn message could still be replayed from the log.
            await expect(invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { unpair: true }) as Promise<unknown>).rejects.toThrow("ENOSPC");
            expect(core.settingsUpdate.mock.calls).toHaveLength(asked);
            // Still paired: a session goes on from its sum.
            expect(forgetCosts).not.toHaveBeenCalled();

            fake.refuseReceiptWrites = false;
            await invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { unpair: true });
            expect(core.settingsUpdate.mock.calls).toHaveLength(asked + 1);
            expect(forgetCosts).toHaveBeenCalledOnce();
            expect(readFileSync(receipts, "utf8")).not.toContain("acp_send");
        });

        it("makes an update that switches guidance on wait for an unpair that is draining", async () => {
            setSwitches(false, true);
            core.acpPrepare.mockReturnValue(send({ callId: "held-on-server", deviceId: "srv-1", server: "build-box" }));
            await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: HELD_ENVELOPE, signature: ACP_SIGNATURE });

            let draining!: () => void;
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this app's TypeScript library does not have it yet
            const isDraining = new Promise<void>((resolve) => {
                draining = resolve;
            });
            let finish!: () => void;
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this app's TypeScript library does not have it yet
            const drained = new Promise<void>((resolve) => {
                finish = resolve;
            });
            const removeAll = vi.spyOn(ServerAgents.prototype, "removeAll").mockImplementation(async () => {
                draining();
                await drained;
            });

            try {
                core.settingsUpdate.mockReturnValue(JSON.stringify({ acpContext: false, hosts: [], paired: false, roots: [] }));

                const unpairing = invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { unpair: true }) as Promise<unknown>;

                await isDraining;

                const enabling = invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { acpContext: true }) as Promise<unknown>;

                await new Promise((resolve) => {
                    setTimeout(resolve, 0);
                });
                // Asked about nothing yet: the switch is not touched while the unpair drains.
                expect(core.settingsUpdate).not.toHaveBeenCalled();

                finish();
                await unpairing;
                await enabling;
                expect(core.settingsUpdate).toHaveBeenCalledTimes(2);
                expect(String((core.settingsUpdate.mock.calls.at(-1) as unknown[] | undefined)?.[0])).toContain("acpContext");
            } finally {
                removeAll.mockRestore();
            }
        });

        it("drops a guided send at dispatch when its own target's consent changed since it was prepared, and not for another target's", async () => {
            setSwitches(true, true);
            // The computer's consent is at epoch 3 and the server's moved to 9 (its switch went off and on, or the computer was paired again).
            core.guidanceEpoch.mockImplementation((deviceId?: string) => (deviceId === undefined ? 3 : 9));

            // The computer's send was prepared under 3: the server's change does not refuse it.
            core.acpPrepare.mockReturnValue(send({ callId: "computer-current", deviceId: "desk-1", guidanceEpoch: 3, server: null }));
            await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: HELD_ENVELOPE, signature: ACP_SIGNATURE });
            expect(core.acpSign).toHaveBeenLastCalledWith(HELD_ENVELOPE, ACP_SIGNATURE, "accepted");

            // The server's send was prepared under 2: its own consent has moved since, so it is dropped though its switch is on.
            core.acpPrepare.mockReturnValue(send({ callId: "server-stale", deviceId: "srv-1", guidanceEpoch: 2, server: "build-box" }));
            await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: HELD_ENVELOPE, signature: ACP_SIGNATURE });
            expect(core.acpSign).toHaveBeenLastCalledWith(HELD_ENVELOPE, ACP_SIGNATURE, "context_off");
            expect(core.guidanceEpoch).toHaveBeenCalledWith("srv-1");

            // Prepared under the epoch that is current for the server, it is taken as ever.
            core.acpPrepare.mockReturnValue(send({ callId: "server-current", deviceId: "srv-1", guidanceEpoch: 9, server: "build-box" }));
            await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: HELD_ENVELOPE, signature: ACP_SIGNATURE });
            expect(core.acpSign).toHaveBeenLastCalledWith(HELD_ENVELOPE, ACP_SIGNATURE, "accepted");
        });

        it("does not switch guidance on before the startup recovery of the command log has finished, so a held message is not delivered", async () => {
            const { HostPoster } = await import("../acp/ingest");
            const replayed: { events: { kind: string; reason?: string }[]; turnId?: string }[] = [];

            vi.stubGlobal(
                "fetch",
                vi.fn(async (_url: unknown, init?: { body?: string }) => {
                    const { payload } = JSON.parse(String(init?.body)) as { payload: string };

                    replayed.push(JSON.parse(payload) as (typeof replayed)[number]);

                    return Response.json({ ended: false, next: 0, threadId: "thread-1" });
                }),
            );
            // The last run left a guided message held in the command log, received but not acted on.
            const firstFolder = fake.userData;

            fake.userData = mkdtempSync(path.join(tmpdir(), "neore-device-index-"));
            rmSync(firstFolder, { force: true, recursive: true });

            const envelope = JSON.stringify({
                callId: "c2",
                input: { context: "GUIDANCE", sessionId: "s2", text: "go", turnId: "t2" },
                threadId: "thread-2",
                tool: "acp_send",
            });

            writeFileSync(
                path.join(fake.userData, "acp-host-receipts.json"),
                JSON.stringify({ receipts: [["c2", Date.now() + 60_000, null, envelope, "sig"]] }),
            );
            core.status.mockReturnValue(JSON.stringify({ accountLabel: null, deviceId: "dev1", platform: "macos" }));
            core.acpPrepare.mockReturnValue(
                JSON.stringify({
                    callId: "c2",
                    command: { context: "GUIDANCE", kind: "send", sessionId: "s2", text: "go", turnId: "t2" },
                    expiresAt: Date.now() + 60_000,
                    refusal: null,
                }),
            );

            // The recovery has not finished: the read of what the last run left running waits.
            let release!: () => void;
            const waiting = new Promise<[]>((resolve) => {
                release = () => resolve([]);
            });
            const read = vi.spyOn(HostPoster.prototype, "readLeftovers").mockReturnValue(waiting);

            try {
                fake.handlers.clear();
                fake.windows.length = 0;
                registerDeviceIpc(options);
                invoke(DEVICE_CHANNEL.openSettings, siteEvent());
                core.settingsUpdate.mockReturnValue(JSON.stringify({ acpContext: true, hosts: [], paired: true, roots: [] }));

                const enabling = invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { acpContext: true }) as Promise<unknown>;

                await new Promise((resolve) => {
                    setTimeout(resolve, 0);
                });
                // Not switched on, and the held message not replayed, while the recovery waits.
                expect(core.settingsUpdate).not.toHaveBeenCalled();
                expect(replayed).toEqual([]);

                release();
                await enabling;
                // The held message was dealt with by the recovery before the switch went on: it was ended, not delivered to an agent.
                await vi.waitFor(() => expect(replayed.find((post) => post.turnId === "t2")?.events).toEqual([{ kind: "turn_end", reason: "interrupted" }]));
                expect(core.settingsUpdate).toHaveBeenCalledTimes(1);
                expect(core.hostAgentStart).not.toHaveBeenCalled();
            } finally {
                read.mockRestore();
            }
        });

        it("does not switch guidance on after a startup that could not read the command log, until a later read of it has dealt with what it held", async () => {
            const firstFolder = fake.userData;

            fake.userData = mkdtempSync(path.join(tmpdir(), "neore-device-index-"));
            rmSync(firstFolder, { force: true, recursive: true });

            const envelope = JSON.stringify({
                callId: "c3",
                input: { context: "GUIDANCE", sessionId: "s3", text: "go", turnId: "t3" },
                threadId: "thread-3",
                tool: "acp_send",
            });
            const receipts = path.join(fake.userData, "acp-host-receipts.json");

            // The log is there but cannot be read at the start (a folder in its place), so the recovery has checked nothing.
            mkdirSync(receipts);
            core.status.mockReturnValue(JSON.stringify({ accountLabel: null, deviceId: "dev1", platform: "macos" }));
            fake.handlers.clear();
            fake.windows.length = 0;
            registerDeviceIpc(options);
            invoke(DEVICE_CHANNEL.openSettings, siteEvent());
            core.settingsUpdate.mockReturnValue(JSON.stringify({ acpContext: true, hosts: [], paired: true, roots: [] }));

            await expect(invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { acpContext: true }) as Promise<unknown>).rejects.toThrow("guidance stays off");
            expect(core.settingsUpdate).not.toHaveBeenCalled();

            // The log can be read again, and a guided send is left in it: it is dealt with before the switch goes on.
            rmSync(receipts, { recursive: true });
            writeFileSync(receipts, JSON.stringify({ receipts: [["c3", Date.now() + 60_000, null, envelope, "sig"]] }));
            core.acpPrepare.mockReturnValue(JSON.stringify({ callId: "c3", command: null, expiresAt: Date.now() + 60_000, refusal: "context_off" }));
            await invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { acpContext: true });
            expect(core.settingsUpdate).toHaveBeenCalledTimes(1);
            expect(readFileSync(receipts, "utf8")).not.toContain("GUIDANCE");
        });

        it("refuses a new guided message while an unpair is draining, never handing it to an agent, and takes one again after", async () => {
            setSwitches(false, true);
            core.acpPrepare.mockReturnValue(send({ callId: "held-on-server", deviceId: "srv-1", server: "build-box" }));
            // A message held for a server makes the servers exist, so the unpair has something to drain.
            await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: HELD_ENVELOPE, signature: ACP_SIGNATURE });

            const { AcpManager } = await import("../acp/manager");
            let draining!: () => void;
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this app's TypeScript library does not have it yet
            const isDraining = new Promise<void>((resolve) => {
                draining = resolve;
            });
            let finish!: () => void;
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this app's TypeScript library does not have it yet
            const drained = new Promise<void>((resolve) => {
                finish = resolve;
            });
            const removeAll = vi.spyOn(ServerAgents.prototype, "removeAll").mockImplementation(async () => {
                draining();
                await drained;
            });
            const toAgent = vi.spyOn(AcpManager.prototype, "send");

            try {
                // The computer's switch is still on in the core: the unpair has not reached it yet.
                setSwitches(true, true);
                core.settingsUpdate.mockReturnValue(JSON.stringify({ acpContext: false, hosts: [], paired: false, roots: [] }));

                const unpairing = invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { unpair: true });

                await isDraining;
                core.acpContextAllowed.mockClear();
                core.acpPrepare.mockReturnValue(send({ callId: "during", deviceId: "desk-1", server: null }));
                await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: HELD_ENVELOPE, signature: ACP_SIGNATURE });

                expect(core.acpSign).toHaveBeenLastCalledWith(HELD_ENVELOPE, ACP_SIGNATURE, "context_off");
                expect(toAgent).not.toHaveBeenCalled();
                expect(core.acpContextAllowed).not.toHaveBeenCalled();

                finish();
                await unpairing;
                expect(removeAll).toHaveBeenCalledTimes(1);

                // The guard is gone with the unpair: a message under a switch that is on again is taken as ever.
                core.acpPrepare.mockReturnValue(send({ callId: "after", deviceId: "desk-1", server: null }));
                await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: HELD_ENVELOPE, signature: ACP_SIGNATURE });
                expect(core.acpSign).toHaveBeenLastCalledWith(HELD_ENVELOPE, ACP_SIGNATURE, "accepted");
            } finally {
                removeAll.mockRestore();
                toAgent.mockRestore();
            }
        });

        it("keeps a withdrawal whose log write failed pending, refuses to switch guidance on until it is written, and writes it with the next update", async () => {
            setSwitches(true, false);
            core.acpPrepare.mockReturnValue(send({ deviceId: "desk-1", server: null }));
            await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: HELD_ENVELOPE, signature: ACP_SIGNATURE });

            const receipts = path.join(fake.userData, "acp-host-receipts.json");

            expect(readFileSync(receipts, "utf8")).toContain("acp_send");

            // The log cannot be written: its temporary file is refused.
            fake.refuseReceiptWrites = true;
            core.settingsUpdate.mockReturnValue(switches(false, false));
            await expect(invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { acpContext: false }) as Promise<unknown>).rejects.toThrow("ENOSPC");
            await vi.waitFor(() => expect(turnEnds()).toEqual([{ error: CONTEXT_SWITCHED_OFF, kind: "turn_end", reason: "failed", stop: "not_sent" }]));

            // Guidance is not switched on again while the withdrawn message could still be replayed: the core is not even asked.
            const asked = core.settingsUpdate.mock.calls.length;

            await expect(invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { acpContext: true }) as Promise<unknown>).rejects.toThrow("guidance stays off");
            expect(core.settingsUpdate.mock.calls).toHaveLength(asked);

            // The next update writes it, and only then does the switch go on. The turn is not failed a second time.
            fake.refuseReceiptWrites = false;
            core.settingsUpdate.mockReturnValue(switches(true, false));
            await invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { acpContext: true });
            expect(readFileSync(receipts, "utf8")).not.toContain("acp_send");
            expect(turnEnds()).toHaveLength(1);
        });

        it("makes a pairing that arrives during an unpair wait for it, so the unpair cannot clear the pairing", async () => {
            setSwitches(false, true);
            core.acpPrepare.mockReturnValue(send({ callId: "held-on-server", deviceId: "srv-1", server: "build-box" }));
            await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: HELD_ENVELOPE, signature: ACP_SIGNATURE });

            let draining!: () => void;
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this app's TypeScript library does not have it yet
            const isDraining = new Promise<void>((resolve) => {
                draining = resolve;
            });
            let finish!: () => void;
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this app's TypeScript library does not have it yet
            const drained = new Promise<void>((resolve) => {
                finish = resolve;
            });
            const removeAll = vi.spyOn(ServerAgents.prototype, "removeAll").mockImplementation(async () => {
                draining();
                await drained;
            });

            try {
                core.settingsUpdate.mockReturnValue(JSON.stringify({ acpContext: false, hosts: [], paired: false, roots: [] }));
                core.pair.mockResolvedValue(true);

                const unpairing = invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { unpair: true }) as Promise<unknown>;

                await isDraining;

                const pairing = invoke(DEVICE_CHANNEL.pair, siteEvent(), {
                    accountLabel: "me",
                    deviceId: "desk-2",
                    secret: "a".repeat(64),
                }) as Promise<unknown>;

                // Given the chance to run, it has not: the pairing is not made while the unpair drains.
                await new Promise((resolve) => {
                    setTimeout(resolve, 0);
                });
                expect(core.pair).not.toHaveBeenCalled();

                finish();
                await unpairing;
                expect(await pairing).toBe(true);
                expect(core.pair).toHaveBeenCalledTimes(1);
                // The pairing came after the unpair cleared what it was going to: nothing of it was cleared.
                expect(core.settingsUpdate.mock.invocationCallOrder.at(-1)).toBeLessThan(core.pair.mock.invocationCallOrder[0] ?? 0);
            } finally {
                removeAll.mockRestore();
            }
        });

        it("is removed, and its turn fails, on every server when the computer is paired again", async () => {
            setSwitches(false, true);
            core.acpPrepare.mockReturnValue(send({ deviceId: "srv-1", server: "build-box" }));
            await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: HELD_ENVELOPE, signature: ACP_SIGNATURE });
            expect(turnEnds()).toEqual([]);

            // The same device pairs again: it keeps its servers, and the core asks each one again.
            core.pair.mockResolvedValue(true);
            await invoke(DEVICE_CHANNEL.pair, siteEvent(), { accountLabel: "me", deviceId: "desk-1", secret: "a".repeat(64) });
            await vi.waitFor(() => expect(turnEnds()).toEqual([{ error: CONTEXT_SWITCHED_OFF, kind: "turn_end", reason: "failed", stop: "not_sent" }]));
        });

        it("asks the core for the switch alone when it checks before dispatch, never for the whole settings view", async () => {
            setSwitches(true, false);
            core.settingsGet.mockClear();
            core.acpContextAllowed.mockClear();
            core.acpPrepare.mockReturnValue(send({ deviceId: "desk-1", server: null }));
            await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: HELD_ENVELOPE, signature: ACP_SIGNATURE });

            expect(core.acpContextAllowed).toHaveBeenCalledWith(undefined);
            expect(core.settingsGet).not.toHaveBeenCalled();
        });

        it("is removed, and its turn fails, when the computer is paired again", async () => {
            setSwitches(true, false);
            core.acpPrepare.mockReturnValue(send({ deviceId: "desk-1", server: null }));
            await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: HELD_ENVELOPE, signature: ACP_SIGNATURE });
            expect(turnEnds()).toEqual([]);

            core.pair.mockResolvedValue(true);
            await invoke(DEVICE_CHANNEL.pair, siteEvent(), { accountLabel: "me", deviceId: "desk-2", secret: "a".repeat(64) });
            await vi.waitFor(() => expect(turnEnds()).toEqual([{ error: CONTEXT_SWITCHED_OFF, kind: "turn_end", reason: "failed", stop: "not_sent" }]));
        });

        it("is removed, and its turn fails, when the switch for this computer goes off", async () => {
            setSwitches(true, false);
            core.acpPrepare.mockReturnValue(send({ deviceId: "desk-1", server: null }));
            await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: HELD_ENVELOPE, signature: ACP_SIGNATURE });
            expect(core.acpSign).toHaveBeenLastCalledWith(HELD_ENVELOPE, ACP_SIGNATURE, "accepted");

            core.settingsUpdate.mockReturnValue(switches(true, false));
            await invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { acpContext: true, roots: ["/x"] });
            expect(turnEnds()).toEqual([]);

            core.settingsUpdate.mockReturnValue(switches(false, false));
            await invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { acpContext: false });
            await vi.waitFor(() => expect(turnEnds()).toEqual([{ error: CONTEXT_SWITCHED_OFF, kind: "turn_end", reason: "failed", stop: "not_sent" }]));
            // The change itself went to the core as the window sent it: the core saves it and reports it in the signed manifest.
            expect(core.settingsUpdate).toHaveBeenLastCalledWith(JSON.stringify({ acpContext: false }));
        });
    });

    it("refuses a command for a server that is no longer paired before anything is planned", async () => {
        core.settingsGet.mockReturnValue(JSON.stringify({ hosts: [], paired: true, roots: [] }));
        core.acpPrepare.mockReturnValue(prepared({ deviceId: "srv-gone", server: "gone" }));

        await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: ACP_ENVELOPE, signature: ACP_SIGNATURE });

        expect(core.acpSign).toHaveBeenLastCalledWith(ACP_ENVELOPE, ACP_SIGNATURE, "that server is not paired with this computer");
        expect(core.acpHostSpawnPlan).not.toHaveBeenCalled();
        expect(core.hostAgentStart).not.toHaveBeenCalled();
    });

    it("lets only the device window approve agents and folders for a server, for a valid device id", async () => {
        const update = { agentKey: "claude", folder: "/srv/app", op: "grant" };

        invoke(DEVICE_CHANNEL.openSettings, siteEvent());
        expect(() => invoke(LOCAL_CHANNEL.hostAcpUpdate, siteEvent(), "srv-1", update)).toThrow("device: not the device window");
        await expect(invoke(LOCAL_CHANNEL.hostAcpUpdate, localEvent(), 7, update)).rejects.toThrow("device: deviceId is invalid");
        expect(core.hostAcpUpdate).not.toHaveBeenCalled();

        await invoke(LOCAL_CHANNEL.hostAcpUpdate, localEvent(), "srv-1", update);

        expect(core.hostAcpUpdate).toHaveBeenCalledWith("srv-1", JSON.stringify(update));
    });

    /** A start for a server, delivered, so the server's agents exist. */
    const startOnServer = async (): Promise<void> => {
        core.settingsGet.mockReturnValue(JSON.stringify(SERVER_VIEW));
        core.acpPrepare.mockReturnValue(prepared({ deviceId: "srv-1", server: "build-box" }));
        invoke(DEVICE_CHANNEL.openSettings, siteEvent());
        await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: ACP_ENVELOPE, signature: ACP_SIGNATURE });
        await vi.waitFor(() => expect(core.hostAgentStart).toHaveBeenCalled());
    };

    it("ends a removed server's sessions while the core still holds its secret", async () => {
        await startOnServer();

        const remove = vi.spyOn(ServerAgents.prototype, "remove");

        try {
            await invoke(LOCAL_CHANNEL.hostRemove, localEvent(), "srv-1");

            expect(remove).toHaveBeenCalledWith("srv-1");
            expect(core.hostRemove).toHaveBeenCalledWith("srv-1");
            expect(remove.mock.invocationCallOrder[0]).toBeLessThan(core.hostRemove.mock.invocationCallOrder[0] ?? 0);
        } finally {
            remove.mockRestore();
        }
    });

    describe("saved sessions of Neore's own agent", () => {
        const A = `neore-${"a".repeat(32)}`;
        const B = `neore-${"b".repeat(32)}`;
        const C = `neore-${"c".repeat(32)}`;
        const IDS_FILE = (): string => path.join(fake.userData, "saved-session-ids.json");
        /** The list this app kept, as the file holds it. */
        const stored = (): { ids: Record<string, string[]>; pending: Record<string, string[]> } =>
            JSON.parse(readFileSync(IDS_FILE(), "utf8")) as { ids: Record<string, string[]>; pending: Record<string, string[]> };
        const writeIds = (ids: Record<string, string[]>, pending: Record<string, string[]> = {}): void => {
            writeFileSync(IDS_FILE(), JSON.stringify({ ids, pending, version: 1 }));
        };
        const unpairAt = (): number => (core.settingsUpdate.mock.calls as unknown[][]).findIndex(([update]) => String(update).includes("unpair"));
        const order = (mock: { mock: { invocationCallOrder: number[] } }, at = 0): number => mock.mock.invocationCallOrder[at] ?? 0;

        /**
         * Another instance of the module over a list the test wrote: the one the outer setup made has already read an empty file. A server
         * is paired as `SERVER_VIEW` says, unless the test gives its own.
         */
        const open = (ids?: Record<string, string[]>, pending: Record<string, string[]> = {}, view: unknown = SERVER_VIEW): void => {
            core.settingsGet.mockReturnValue(JSON.stringify(view));
            writeIds(ids ?? { computer: [A, B], "srv-1": [C] }, pending);
            registerDeviceIpc(options);
            invoke(DEVICE_CHANNEL.openSettings, siteEvent());
        };

        it("deletes a removed server's own sessions, exactly those ids, after its sessions ended and before the core drops it", async () => {
            open();

            const remove = vi.spyOn(ServerAgents.prototype, "remove");

            try {
                await expect(invoke(LOCAL_CHANNEL.hostRemove, localEvent(), "srv-1")).resolves.toStrictEqual({ savedSessions: "deleted" });

                expect(core.hostForgetSessions).toHaveBeenCalledTimes(1);
                expect(core.hostForgetSessions).toHaveBeenCalledWith("srv-1", [C]);
                // Never everything the account has there: the list is the app's own.
                expect(core.hostForgetAllSessions).not.toHaveBeenCalled();
                expect(order(remove)).toBeLessThan(order(core.hostForgetSessions));
                expect(order(core.hostForgetSessions)).toBeLessThan(order(core.hostRemove));
                expect(stored().ids["srv-1"]).toBeUndefined();
            } finally {
                remove.mockRestore();
            }
        });

        it("keeps the server held from the end of its sessions until the core has forgotten it, and lets go when the removal fails", async () => {
            open();

            const release = vi.fn();
            const hold = vi.spyOn(ServerAgents.prototype, "hold").mockReturnValue(release);
            const heldAt: boolean[] = [];

            try {
                core.hostRemove.mockImplementationOnce(() => {
                    heldAt.push(release.mock.calls.length === 0);
                });
                await invoke(LOCAL_CHANNEL.hostRemove, localEvent(), "srv-1");

                expect(hold).toHaveBeenCalledWith(["srv-1"]);
                expect(heldAt).toEqual([true]);
                expect(release).toHaveBeenCalledTimes(1);

                core.hostRemove.mockImplementationOnce(() => {
                    throw new Error("the core could not remove it");
                });

                await expect(invoke(LOCAL_CHANNEL.hostRemove, localEvent(), "srv-1")).rejects.toThrow("could not remove");
                expect(release).toHaveBeenCalledTimes(2);
            } finally {
                hold.mockRestore();
            }
        });

        it.each([
            ["unreachable", "unreachable"],
            ["outdated", "outdated"],
            ["failed", "failed"],
        ] as const)("removes a server it cannot reach (%s) and says why its saved sessions stay on it", async (word, why) => {
            open({ "srv-1": [C] });
            core.hostForgetSessions.mockRejectedValueOnce(new Error(word));

            await expect(invoke(LOCAL_CHANNEL.hostRemove, localEvent(), "srv-1")).resolves.toStrictEqual({ savedSessions: why });
            expect(core.hostRemove).toHaveBeenLastCalledWith("srv-1");
        });

        it("deletes nothing on a server it has no list for, says so, and does not fall back to all", async () => {
            const view = structuredClone(SERVER_VIEW);

            (view.hosts[0]?.acpAgents[0] as Record<string, unknown>).firstParty = true;
            open({ computer: [A] }, {}, view);

            await expect(invoke(LOCAL_CHANNEL.hostRemove, localEvent(), "srv-1")).resolves.toStrictEqual({ savedSessions: "unlisted" });
            expect(core.hostForgetSessions).not.toHaveBeenCalled();
            expect(core.hostForgetAllSessions).not.toHaveBeenCalled();
            expect(core.hostRemove).toHaveBeenCalledWith("srv-1");
        });

        it("deletes an unpair's own ids on each server before the core forgets it and on this computer after, never all, with the marker written first", async () => {
            open();

            let markerBeforeTheUnpair: unknown;

            core.settingsUpdate.mockImplementationOnce(() => {
                markerBeforeTheUnpair = stored().pending;

                return JSON.stringify({ acpContext: false, hosts: [], paired: false, roots: [] });
            });
            await invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { unpair: true });

            expect(core.hostForgetSessions).toHaveBeenCalledWith("srv-1", [C]);
            expect(order(core.hostForgetSessions)).toBeLessThan(order(core.settingsUpdate, unpairAt()));
            expect(markerBeforeTheUnpair).toEqual({ computer: [A, B] });
            expect(core.agentSessionsForget).toHaveBeenCalledWith([A, B]);
            expect(order(core.agentSessionsForget)).toBeGreaterThan(order(core.settingsUpdate, unpairAt()));
            expect(core.agentSessionsForgetAll).not.toHaveBeenCalled();
            expect(core.hostForgetAllSessions).not.toHaveBeenCalled();
            expect(stored().pending).toEqual({});
        });

        it("writes the marker for this computer's sessions directly before the unpair, not before the servers are dealt with or the flush of the posts", async () => {
            const { HostPoster } = await import("../acp/ingest");
            const markerWhen: boolean[] = [];
            const busy = vi.spyOn(HostPoster.prototype, "busy", "get").mockImplementation(() => {
                // Read by the flush that waits for the posts: busy twice, so the wait is a real one.
                markerWhen.push(Object.keys(stored().pending).length > 0);

                return markerWhen.length < 3;
            });

            try {
                open();
                await invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { unpair: true });

                expect(markerWhen.length).toBeGreaterThan(1);
                // A quit during the wait leaves the computer paired and its sessions alone: no marker yet.
                expect(markerWhen.every((written) => !written)).toBe(true);
                expect(stored().pending).toEqual({});
                expect(core.agentSessionsForget).toHaveBeenCalledWith([A, B]);
            } finally {
                busy.mockRestore();
            }
        });

        it("holds every server for the whole of an unpair and lets go on every path", async () => {
            open();

            const release = vi.fn();
            const hold = vi.spyOn(ServerAgents.prototype, "hold").mockReturnValue(release);
            const removeAll = vi.spyOn(ServerAgents.prototype, "removeAll");
            const withdrawn = vi.spyOn(ServerAgents.prototype, "withdrawAllContext");

            try {
                await invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { unpair: true });

                // After the ends of the withdrawn turns (they need a runtime a held server would refuse), directly before the sessions end.
                expect(order(withdrawn)).toBeLessThan(order(hold));
                expect(order(hold)).toBeLessThan(order(removeAll));
                expect(hold).toHaveBeenCalledWith();
                expect(release).toHaveBeenCalledTimes(1);
                expect(order(release)).toBeGreaterThan(order(core.settingsUpdate, unpairAt()));

                core.settingsUpdate.mockImplementationOnce(() => {
                    throw new Error("the core refused");
                });
                await expect(invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { unpair: true })).rejects.toThrow("refused");
                expect(release).toHaveBeenCalledTimes(2);
            } finally {
                hold.mockRestore();
                removeAll.mockRestore();
                withdrawn.mockRestore();
            }
        });

        it("does not delete anything on an update that is not an unpair", async () => {
            open();

            await invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { roots: ["/x"] });

            expect(core.hostForgetSessions).not.toHaveBeenCalled();
            expect(core.agentSessionsForget).not.toHaveBeenCalled();
            expect(stored().pending).toEqual({});
        });

        it("lists the ids again, and deletes none here, when the unpair itself fails", async () => {
            open();

            core.settingsUpdate.mockImplementationOnce(() => {
                throw new Error("the core refused");
            });

            await expect(invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { unpair: true })).rejects.toThrow("refused");

            expect(core.agentSessionsForget).not.toHaveBeenCalled();
            expect(stored().ids.computer).toEqual([A, B]);
            expect(stored().pending).toEqual({});
        });

        it("finishes an unpair and says which saved sessions it could not delete, a server it cannot reach among them, and keeps the marker for the next start", async () => {
            open();

            // The start of every instance registered so far (`beforeEach`'s and `open()`'s) tries what an earlier unpair left marked in the same file:
            // it is over before this unpair marks its own ids, or that start would take the one delete that is made to fail.
            await Promise.all(startCleanups);

            core.hostForgetSessions.mockRejectedValueOnce(new Error("unreachable"));
            core.agentSessionsForget.mockRejectedValueOnce(new Error("saved sessions could not be deleted"));

            const said = await rejectionOf(invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { unpair: true }));

            // The unpair itself happened; the words only say what stays.
            expect(core.settingsUpdate).toHaveBeenCalledWith(JSON.stringify({ unpair: true }));
            // Each sentence once, and nothing of the delete's own error text.
            expect(said).toBe(KEPT_ON_BOTH);
            expect(said).not.toMatch(DELETE_ERROR_TEXT);
            expect(stored().pending).toEqual({ computer: [A, B] });
        });

        it("deletes this computer's sessions when the cleanup after the unpair fails, and the error says what became of them", async () => {
            open();

            core.settingsUpdate.mockImplementationOnce(() => {
                // From here the window's view of the agents cannot be read: the cleanup that follows rejects.
                core.acpView.mockImplementation(() => {
                    throw new Error("the cleanup failed");
                });

                return JSON.stringify({ acpContext: false, hosts: [], paired: false, roots: [] });
            });

            const said = await rejectionOf(invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { unpair: true }));

            expect(said).toContain("the cleanup failed");
            expect(said).toContain("Saved agent sessions on this computer were deleted");
            expect(core.agentSessionsForget).toHaveBeenCalledWith([A, B]);
            expect(stored().pending).toEqual({});
        });

        it("deletes what an unpair marked and the app quit before it finished, at the next start", async () => {
            core.agentSessionsForget.mockClear();
            open({}, { computer: [A] });

            await vi.waitFor(() => expect(core.agentSessionsForget).toHaveBeenCalledWith([A]), { timeout: 8000 });
            await vi.waitFor(() => expect(stored().pending).toEqual({}), { timeout: 8000 });
        });

        it("treats a pairing to another device as an unpair of this computer's sessions, and a pairing again of the same device as nothing", async () => {
            open();

            core.status.mockReturnValue(JSON.stringify({ accountLabel: "me", deviceId: "desk-1", platform: "macos" }));

            await invoke(DEVICE_CHANNEL.pair, siteEvent(), { accountLabel: "me", deviceId: "desk-1", secret: "a".repeat(64) });

            expect(core.agentSessionsForget).not.toHaveBeenCalled();

            await invoke(DEVICE_CHANNEL.pair, siteEvent(), { accountLabel: "you", deviceId: "desk-2", secret: "a".repeat(64) });

            expect(core.agentSessionsForget).toHaveBeenCalledWith([A, B]);
            expect(core.agentSessionsForgetAll).not.toHaveBeenCalled();
            // The servers it kept are gone with the pairing: their lists go, and nothing of them was asked.
            expect(core.hostForgetSessions).not.toHaveBeenCalled();
        });

        it("keeps the window's delete commands out of the page's reach and deletes one session by the id of its own record only", async () => {
            open();

            for (const channel of [LOCAL_CHANNEL.savedSessionForget, LOCAL_CHANNEL.savedSessionsForget, LOCAL_CHANNEL.hostSavedSessionsForget]) {
                expect(() => invoke(channel, siteEvent(), "srv-1")).toThrow("device: not the device window");
                expect(() => invoke(channel, foreignEvent(), "srv-1")).toThrow("device: not the device window");
            }

            // A session the app does not have, and a device id that is not one: nothing reaches the core.
            await expect(invoke(LOCAL_CHANNEL.savedSessionForget, localEvent(), "no-such-session")).rejects.toThrow("no longer exists");
            await expect(invoke(LOCAL_CHANNEL.hostSavedSessionsForget, localEvent(), 7)).rejects.toThrow("device: deviceId is invalid");
            expect(core.agentSessionsForget).not.toHaveBeenCalled();
            expect(core.hostForgetAllSessions).not.toHaveBeenCalled();

            // A session of Neore's own agent: exactly the id of its record, and only that, never "all".
            const { AcpManager } = await import("../acp/manager");
            const record = vi.spyOn(AcpManager.prototype, "savedRecordOf").mockReturnValue(C);

            try {
                await invoke(LOCAL_CHANNEL.savedSessionForget, localEvent(), "app-session-1");

                expect(record).toHaveBeenCalledWith("app-session-1");
                expect(core.agentSessionsForget).toHaveBeenCalledTimes(1);
                expect(core.agentSessionsForget).toHaveBeenCalledWith([C]);
                expect(core.agentSessionsForgetAll).not.toHaveBeenCalled();

                // The core says the id names no record: the window's words, not the core's.
                core.agentSessionsForget.mockRejectedValueOnce(new Error("not a saved session id"));

                await expect(invoke(LOCAL_CHANNEL.savedSessionForget, localEvent(), "app-session-1")).rejects.toThrow("no saved record");
            } finally {
                record.mockRestore();
            }
        });

        it("deletes all of them only from the explicit buttons, and words a server that could not", async () => {
            open();

            await invoke(LOCAL_CHANNEL.savedSessionsForget, localEvent());
            await invoke(LOCAL_CHANNEL.hostSavedSessionsForget, localEvent(), "srv-1");

            expect(core.agentSessionsForgetAll).toHaveBeenCalledTimes(1);
            expect(core.hostForgetAllSessions).toHaveBeenCalledWith("srv-1");
            expect(core.agentSessionsForget).not.toHaveBeenCalled();

            core.hostForgetAllSessions.mockRejectedValueOnce(new Error("outdated"));

            const said = await rejectionOf(invoke(LOCAL_CHANNEL.hostSavedSessionsForget, localEvent(), "srv-1"));

            expect(said).toMatch(OLDER_HOST);
        });
    });

    describe("the browser panel's sign-ins", () => {
        const PANEL_NOTE = "The browser panel's sign-ins could not all be deleted.";

        const openWithPanel = () => {
            const takeBack = vi.fn();
            const browser = { forgetPairing: vi.fn(async (_pairedAs: string | null) => {}), owePairing: vi.fn(() => takeBack), ownedBy: vi.fn(), recordings: { watch: vi.fn() } };
            const pairing = { epoch: 0 };

            core.pairingEpoch.mockImplementation(() => pairing.epoch);
            registerDeviceIpc({ ...options, browser: browser as never });
            invoke(DEVICE_CHANNEL.openSettings, siteEvent());

            const unpaired = (): string => {
                pairing.epoch += 1;

                return JSON.stringify({ acpContext: false, hosts: [], paired: false, roots: [] });
            };

            return { browser, pairing, takeBack, unpaired };
        };

        it("are written down as owed directly before an unpair and gone before it answers", async () => {
            const { browser, takeBack, unpaired } = openWithPanel();
            let isOwedBefore = false;
            let isGone = false;

            browser.forgetPairing.mockImplementation(async () => {
                await new Promise((resolve) => {
                    setTimeout(resolve, 5);
                });
                isGone = true;
            });
            core.settingsUpdate.mockImplementationOnce(() => {
                isOwedBefore = browser.owePairing.mock.calls.length === 1;

                return unpaired();
            });

            await invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { unpair: true });

            expect(isOwedBefore).toBe(true);
            expect(isGone).toBe(true);
            expect(takeBack).not.toHaveBeenCalled();

            // The core's own word of the same change does it no second time.
            fake.coreEmit?.(JSON.stringify({ type: "changed" }));

            expect(browser.forgetPairing).toHaveBeenCalledTimes(1);
        });

        it("are looked at when the app starts: a pairing made just before it ended may have left them", () => {
            core.status.mockReturnValue(JSON.stringify({ accountLabel: "you", deviceId: "desk-2", platform: "macos" }));

            const { browser } = openWithPanel();

            expect(browser.ownedBy).toHaveBeenCalledExactlyOnceWith("desk-2");
        });

        it("stay when the settings could not be read, which say nothing of the pairing", () => {
            core.settingsGet.mockReturnValueOnce(JSON.stringify({ hosts: [], paired: false, roots: [], settingsUnread: true }));

            const { browser } = openWithPanel();

            expect(browser.ownedBy).not.toHaveBeenCalled();
        });

        it("that stay are said on an unpair, also when something else failed after it", async () => {
            const { browser, unpaired } = openWithPanel();

            browser.forgetPairing.mockRejectedValue(new Error(PANEL_NOTE));
            core.settingsUpdate.mockImplementationOnce(unpaired);

            await expect(invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { unpair: true })).rejects.toThrow(PANEL_NOTE);

            core.settingsUpdate.mockImplementationOnce(unpaired);
            core.acpView.mockImplementationOnce(() => {
                throw new Error("the view is gone");
            });

            const said = await rejectionOf(invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { unpair: true }));

            expect(said).toContain("the view is gone");
            expect(said).toContain(PANEL_NOTE);
        });

        it("stay when the unpair did not happen", async () => {
            const { browser, takeBack } = openWithPanel();

            core.settingsUpdate.mockImplementationOnce(() => {
                throw new Error("refused");
            });

            await expect(invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { unpair: true })).rejects.toThrow("refused");
            expect(takeBack).toHaveBeenCalledTimes(1);
            expect(browser.forgetPairing).not.toHaveBeenCalled();
        });

        it("are gone with a new pairing, and a failure is shown to the person", async () => {
            const { browser, pairing } = openWithPanel();

            browser.forgetPairing.mockRejectedValue(new Error(PANEL_NOTE));
            core.pair.mockImplementationOnce(async () => {
                pairing.epoch += 1;

                return true;
            });

            await expect(invoke(DEVICE_CHANNEL.pair, siteEvent(), { accountLabel: "you", deviceId: "desk-2", secret: "a".repeat(64) })).resolves.toBe(true);
            expect(browser.forgetPairing).toHaveBeenCalledTimes(1);
            expect(dialog.showMessageBox).toHaveBeenLastCalledWith(expect.objectContaining({ detail: PANEL_NOTE, type: "error" }));
        });
    });

    it("ends every server's sessions before the computer is unpaired, and only then", async () => {
        await startOnServer();

        const removeAll = vi.spyOn(ServerAgents.prototype, "removeAll");

        try {
            await invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { roots: ["/x"] });
            expect(removeAll).not.toHaveBeenCalled();

            await invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { unpair: true });

            expect(removeAll).toHaveBeenCalledTimes(1);
            expect(removeAll.mock.invocationCallOrder[0]).toBeLessThan(core.settingsUpdate.mock.invocationCallOrder[1] ?? 0);
        } finally {
            removeAll.mockRestore();
        }
    });

    it("stops the agents a narrowed shared folder no longer covers", async () => {
        await startOnServer();

        const review = vi.spyOn(ServerAgents.prototype, "reviewApprovals");

        try {
            await invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { host: { deviceId: "srv-1", roots: ["/srv/other"] } });

            expect(core.settingsUpdate).toHaveBeenCalledWith(JSON.stringify({ host: { deviceId: "srv-1", roots: ["/srv/other"] } }));
            // Reviewed after the core applied it: the approvals it dropped are what the review reads.
            expect(review).toHaveBeenCalledTimes(1);
            expect(review.mock.invocationCallOrder[0]).toBeGreaterThan(core.settingsUpdate.mock.invocationCallOrder[0] ?? Infinity);
        } finally {
            review.mockRestore();
        }
    });

    it("does not replay held commands until every server's unfinished turns have been read", async () => {
        let finishRead!: (leftovers: []) => void;
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this app's TypeScript library does not have it yet
        const serversRead = new Promise<[]>((resolve) => {
            finishRead = resolve;
        });
        const read = vi.spyOn(ServerAgents.prototype, "readLeftovers").mockReturnValue(serversRead);
        const recoverServers = vi.spyOn(ServerAgents.prototype, "recover").mockResolvedValue();
        let gate: Promise<unknown> | undefined;
        const recover = vi.spyOn(HostCommands.prototype, "recover").mockImplementation(async (before) => {
            gate = before;
            await before;
        });

        try {
            fake.handlers.clear();
            registerDeviceIpc(options);

            await vi.waitFor(() => expect(gate).toBeDefined());

            let open = false;

            const watch = async (): Promise<void> => {
                await gate;
                open = true;
            };

            watch();
            await new Promise((resolve) => {
                setTimeout(resolve, 50);
            });
            // The local file was read long ago; the servers' read has not finished: the gate stays down.
            expect(open).toBe(false);

            finishRead([]);

            await vi.waitFor(() => expect(open).toBe(true));
            await vi.waitFor(() => expect(recoverServers).toHaveBeenCalledWith([]));
        } finally {
            read.mockRestore();
            recoverServers.mockRestore();
            recover.mockRestore();
        }
    });

    it("is not on the relay: the site can start no agent on a server by itself", () => {
        for (const channel of Object.keys(DEVICE_CHANNEL)) {
            expect(channel.toLowerCase()).not.toContain("agent");
        }
    });
});

describe("passphrases", () => {
    beforeEach(() => {
        invoke(DEVICE_CHANNEL.openSettings, siteEvent());
    });

    it("answer a passphrase prompt only from the device window, on a channel of its own", () => {
        expect(() => invoke(LOCAL_CHANNEL.promptSecret, siteEvent(), 4, "hunter2")).toThrow("device: not the device window");
        expect(() => invoke(LOCAL_CHANNEL.promptSecret, foreignEvent(), 4, "hunter2")).toThrow("device: not the device window");
        expect(core.promptSecret).not.toHaveBeenCalled();

        invoke(LOCAL_CHANNEL.promptSecret, localEvent(), 4, "hunter2");

        expect(core.promptSecret).toHaveBeenCalledWith(4, "hunter2", false, false);

        // Only a plain `true` lets a password be used again.
        invoke(LOCAL_CHANNEL.promptSecret, localEvent(), 4, "hunter2", "yes");

        expect(core.promptSecret).toHaveBeenLastCalledWith(4, "hunter2", false, false);

        invoke(LOCAL_CHANNEL.promptSecret, localEvent(), 4, "hunter2", true);

        expect(core.promptSecret).toHaveBeenLastCalledWith(4, "hunter2", true, false);

        // Nor is it saved for Touch ID on anything but a plain `true`.
        invoke(LOCAL_CHANNEL.promptSecret, localEvent(), 4, "hunter2", false, 1);

        expect(core.promptSecret).toHaveBeenLastCalledWith(4, "hunter2", false, false);

        invoke(LOCAL_CHANNEL.promptSecret, localEvent(), 4, "hunter2", false, true);

        expect(core.promptSecret).toHaveBeenLastCalledWith(4, "hunter2", false, true);
        // It is not a plain answer: the ordinary channel refuses it.
        expect(() => invoke(LOCAL_CHANNEL.promptAnswer, localEvent(), 4, "hunter2")).toThrow("device: answer is invalid");
    });

    it("ask for a finger only from the device window, and pass on what the core says", async () => {
        // Not even the site, which only relays: an agent's page must not bring the sensor up.
        await expect(async () => await invoke(LOCAL_CHANNEL.promptTouchId, siteEvent(), 4)).rejects.toThrow("device: not the device window");
        await expect(async () => await invoke(LOCAL_CHANNEL.promptTouchId, foreignEvent(), 4)).rejects.toThrow("device: not the device window");
        await expect(async () => await invoke(LOCAL_CHANNEL.promptTouchId, localEvent(), "4")).rejects.toThrow("device: prompt id is invalid");
        expect(core.promptTouchId).not.toHaveBeenCalled();

        await expect(invoke(LOCAL_CHANNEL.promptTouchId, localEvent(), 4, "yes")).resolves.toEqual({ again: false, answered: true, text: null });
        expect(core.promptTouchId).toHaveBeenLastCalledWith(4, false);

        await invoke(LOCAL_CHANNEL.promptTouchId, localEvent(), 4, true);

        expect(core.promptTouchId).toHaveBeenLastCalledWith(4, true);
    });

    it("refuse a malformed secret without ever putting it in the error", () => {
        for (const bad of ["", "x".repeat(2000), "a\nb", 12]) {
            let message = "";

            try {
                invoke(LOCAL_CHANNEL.promptSecret, localEvent(), 4, bad);
            } catch (error) {
                message = String(error);
            }

            expect(message).toContain("device: what was typed is invalid");
            expect(message).not.toContain("x".repeat(20));
        }

        expect(() => invoke(LOCAL_CHANNEL.promptSecret, localEvent(), 0, "ok")).toThrow("device: prompt id is invalid");
        expect(core.promptSecret).not.toHaveBeenCalled();
    });

    it("never forwards a passphrase into an event or a notification", () => {
        invoke(LOCAL_CHANNEL.promptSecret, localEvent(), 4, "correct horse");
        fake.coreEmit?.(
            JSON.stringify({
                prompt: { body: { host: "deploy@build", kind: "passphrase", prompt: "Enter passphrase for key" }, expiresAt: 1, id: 5 },
                type: "prompt",
            }),
        );

        expect(JSON.stringify(fake.notifications)).not.toContain("correct horse");
        expect(fake.notifications.at(-1)?.body).toBe("A key passphrase for deploy@build");
    });

    it("names the agent in the notice for a sudo question, not its command", () => {
        fake.coreEmit?.(
            JSON.stringify({
                prompt: { body: { agent: "Codex", command: "sudo deploy --token abc", edits: false, folder: "/work", kind: "sudo", refused: false, shell: null, touchId: null }, expiresAt: 1, id: 5 },
                type: "prompt",
            }),
        );

        expect(fake.notifications.at(-1)?.body).toBe("Codex asks for your password");
        expect(JSON.stringify(fake.notifications)).not.toContain("deploy --token");
    });
});

describe("local channels (the device window)", () => {
    beforeEach(() => {
        invoke(DEVICE_CHANNEL.openSettings, siteEvent());
    });

    it("refuse a frame that is not the device page, a subframe, or a foreign contents", () => {
        const win = deviceWindow();
        const otherPage: IpcEvent = { sender: win.webContents, senderFrame: { url: "file:///elsewhere.html" } };
        const subframe: IpcEvent = { sender: win.webContents, senderFrame: { url: "file:///app/device.html" } };

        expect(() => invoke(LOCAL_CHANNEL.settingsGet, otherPage)).toThrow("device: not the device window");
        expect(() => invoke(LOCAL_CHANNEL.settingsGet, subframe)).toThrow("device: not the device window");
        expect(() => invoke(LOCAL_CHANNEL.settingsGet, foreignEvent())).toThrow("device: not the device window");
    });

    it("answer a prompt through the core from the device window", () => {
        invoke(LOCAL_CHANNEL.promptAnswer, localEvent(), 7, "once");

        expect(core.promptAnswer).toHaveBeenCalledWith(7, "once");
        expect(() => invoke(LOCAL_CHANNEL.promptAnswer, localEvent(), 7, "everything")).toThrow("device: answer is invalid");
        expect(() => invoke(LOCAL_CHANNEL.promptAnswer, localEvent(), 1.5, "once")).toThrow("device: prompt id is invalid");
    });
});

describe("the inference servers' channels", () => {
    it("answer the device window only: the site can read no address and register no server", async () => {
        for (const channel of Object.values(INFERENCE_CHANNEL)) {
            expect(() => invoke(channel, siteEvent(), { action: "enable", enabled: true })).toThrow("device: not the device window");
            expect(() => invoke(channel, foreignEvent(), { action: "enable", enabled: true })).toThrow("device: not the device window");
        }

        invoke(DEVICE_CHANNEL.openSettings, siteEvent());
        expect(await invoke(INFERENCE_CHANNEL.view, localEvent())).toMatchObject({ enabled: false, servers: [] });
    });

    it("tell the site nothing while the person offers no server, and another origin never", async () => {
        expect(await invoke(CHAT_SERVERS_CHANNEL, siteEvent())).toBeNull();
        expect(() => invoke(CHAT_SERVERS_CHANNEL, foreignEvent())).toThrow();
    });
});

describe("coding-agent channels", () => {
    const ACP_CHANNELS = [
        LOCAL_CHANNEL.acpCancel,
        LOCAL_CHANNEL.acpClose,
        LOCAL_CHANNEL.acpForget,
        LOCAL_CHANNEL.acpHookRun,
        LOCAL_CHANNEL.acpHooks,
        LOCAL_CHANNEL.acpHooksApprove,
        LOCAL_CHANNEL.acpHooksRevoke,
        LOCAL_CHANNEL.acpImport,
        LOCAL_CHANNEL.acpImportList,
        LOCAL_CHANNEL.acpPermissionAnswer,
        LOCAL_CHANNEL.acpPermissionAnswerBatch,
        LOCAL_CHANNEL.acpPermissionDecline,
        LOCAL_CHANNEL.acpPermissions,
        LOCAL_CHANNEL.acpProbe,
        LOCAL_CHANNEL.acpProcesses,
        LOCAL_CHANNEL.acpProcessStop,
        LOCAL_CHANNEL.acpReports,
        LOCAL_CHANNEL.acpRegistryInstall,
        LOCAL_CHANNEL.acpRegistrySearch,
        LOCAL_CHANNEL.acpSend,
        LOCAL_CHANNEL.acpSession,
        LOCAL_CHANNEL.acpSessions,
        LOCAL_CHANNEL.acpStart,
        LOCAL_CHANNEL.acpTrustProject,
        LOCAL_CHANNEL.acpUpdate,
        LOCAL_CHANNEL.acpView,
    ];

    beforeEach(() => {
        spawnAgent.mockReset();
        invoke(DEVICE_CHANNEL.openSettings, siteEvent());
    });

    it("hand on that a prompt was typed only when the window says exactly that", async () => {
        const { AcpManager } = await import("../acp/manager");
        const sent = vi.spyOn(AcpManager.prototype, "sendLocal").mockResolvedValue({ status: "started" });

        await invoke(LOCAL_CHANNEL.acpSend, localEvent(), "s1", "fix it", true);
        await invoke(LOCAL_CHANNEL.acpSend, localEvent(), "s1", "fix it");
        await invoke(LOCAL_CHANNEL.acpSend, localEvent(), "s1", "fix it", "true");

        // What it does not say that of, the agent takes as written: no name in it is the person's word.
        expect(sent.mock.calls.map((args) => args[2])).toEqual([{ typed: true }, { typed: false }, { typed: false }]);
        sent.mockRestore();
    });

    it("answer the device window only: the site and foreign frames reach nothing", () => {
        for (const channel of ACP_CHANNELS) {
            expect(() => invoke(channel, siteEvent(), "alpha", "/work")).toThrow("device: not the device window");
            expect(() => invoke(channel, foreignEvent(), "alpha", "/work")).toThrow("device: not the device window");
        }

        expect(core.acpUpdate).not.toHaveBeenCalled();
        expect(core.acpSpawnPlanAsync).not.toHaveBeenCalled();
        expect(core.acpPermissionAnswer).not.toHaveBeenCalled();
        expect(core.acpPermissionAnswerBatch).not.toHaveBeenCalled();
        expect(spawnAgent).not.toHaveBeenCalled();
    });

    it("take a hooks approval only as the sha-256 of a file, before anything is read", async () => {
        for (const hash of ["", "abc", "Z".repeat(64), 7, undefined]) {
            expect(() => invoke(LOCAL_CHANNEL.acpHooksApprove, localEvent(), "session-1", hash)).toThrow("hooks file hash is invalid");
            expect(() => invoke(LOCAL_CHANNEL.acpHookRun, localEvent(), "session-1", "summary", hash)).toThrow("hooks file hash is invalid");
        }

        // A valid hash for a session that does not exist reaches the manager and is refused there.
        await expect(invoke(LOCAL_CHANNEL.acpHooksApprove, localEvent(), "session-1", "a".repeat(64))).rejects.toThrow("no longer exists");
    });

    it("take a process to stop only as a handle the agent names, before anything is asked of a session", async () => {
        for (const handle of ["", "p", "p1; rm -rf /", "../p1", "P1", 7, undefined, "p1234567890"]) {
            expect(() => invoke(LOCAL_CHANNEL.acpProcessStop, localEvent(), "session-1", handle)).toThrow("process is invalid");
        }

        // A well-formed handle for a session that does not exist reaches the manager and is refused there; so does a list.
        await expect(invoke(LOCAL_CHANNEL.acpProcessStop, localEvent(), "session-1", "p1")).rejects.toThrow("no longer exists");
        await expect(invoke(LOCAL_CHANNEL.acpProcesses, localEvent(), "session-1")).rejects.toThrow("no longer exists");
        expect(() => invoke(LOCAL_CHANNEL.acpProcesses, localEvent(), 7)).toThrow("session is invalid");
    });

    it("pass a permission answer to the core as the request id and the agent's option id, and nothing else", () => {
        invoke(LOCAL_CHANNEL.acpPermissionAnswer, localEvent(), 7, "allow-1");
        invoke(LOCAL_CHANNEL.acpPermissionDecline, localEvent(), 8);
        invoke(LOCAL_CHANNEL.acpPermissionAnswerBatch, localEvent(), [1, 2]);

        expect(core.acpPermissionAnswer).toHaveBeenCalledWith(7, "allow-1");
        expect(core.acpPermissionDecline).toHaveBeenCalledWith(8);
        expect(core.acpPermissionAnswerBatch).toHaveBeenCalledWith([1, 2]);
    });

    it("let the core's refusal of an always option reach the window", () => {
        core.acpPermissionAnswer.mockImplementationOnce(() => {
            throw new Error('"Always allow" is not available for coding agents');
        });

        expect(() => invoke(LOCAL_CHANNEL.acpPermissionAnswer, localEvent(), 7, "always")).toThrow("Always allow");
    });

    it("check the shape of permission answers before they reach the core", () => {
        for (const id of [0, -1, 1.5, "7", undefined]) {
            expect(() => invoke(LOCAL_CHANNEL.acpPermissionAnswer, localEvent(), id, "allow")).toThrow("device: request id is invalid");
        }

        expect(() => invoke(LOCAL_CHANNEL.acpPermissionAnswer, localEvent(), 7, "")).toThrow("device: option is invalid");
        expect(() => invoke(LOCAL_CHANNEL.acpPermissionAnswerBatch, localEvent(), [])).toThrow("device: request ids are invalid");
        expect(() => invoke(LOCAL_CHANNEL.acpPermissionAnswerBatch, localEvent(), [1, "2"])).toThrow("device: request id is invalid");
        expect(() =>
            invoke(
                LOCAL_CHANNEL.acpPermissionAnswerBatch,
                localEvent(),
                Array.from({ length: 51 }, (_, i) => i + 1),
            ),
        ).toThrow("device: request ids are invalid");
        expect(core.acpPermissionAnswer).not.toHaveBeenCalled();
        expect(core.acpPermissionAnswerBatch).not.toHaveBeenCalled();
    });

    it("open the window and notify when an agent asks, without naming the command", () => {
        fake.coreEmit?.(JSON.stringify({ agent: "Claude", tool: "Run tests", type: "acpPermission" }));

        expect(fake.windows).toHaveLength(1);
        expect(fake.notifications).toEqual([{ body: "Claude — Run tests", title: "A coding agent is asking for your approval" }]);
        expect(deviceWindow().webContents.send).toHaveBeenCalledWith(LOCAL_EVENT.acp, undefined);
    });

    it("are not on the relay: the site preload's channels carry none of them", () => {
        for (const channel of Object.values(DEVICE_CHANNEL)) {
            expect(channel).not.toContain("acp");
        }
    });

    it("never start a process the core did not plan: a refused plan spawns nothing", async () => {
        await expect(invoke(LOCAL_CHANNEL.acpStart, localEvent(), "alpha", "/not/allowed")).rejects.toThrow("that folder is not allowed");
        await expect(invoke(LOCAL_CHANNEL.acpProbe, localEvent(), "alpha")).rejects.toThrow("that folder is not allowed");

        expect(core.acpSpawnPlanAsync).toHaveBeenCalledWith("alpha", "/not/allowed");
        expect(spawnAgent).not.toHaveBeenCalled();
    });

    it("start no agent to list or import a session in a folder the core refuses, or for an agent that is not registered", async () => {
        await expect(invoke(LOCAL_CHANNEL.acpImportList, localEvent(), "alpha", "/not/allowed")).rejects.toThrow("that folder is not allowed");
        await expect(invoke(LOCAL_CHANNEL.acpImport, localEvent(), "nobody", "/work", "s1")).rejects.toThrow("that agent is not registered");

        expect(core.acpSpawnPlanAsync).toHaveBeenCalledTimes(1);
        expect(spawnAgent).not.toHaveBeenCalled();
    });

    it("check the shape of an import request before it reaches the agent", () => {
        expect(() => invoke(LOCAL_CHANNEL.acpImport, localEvent(), "alpha", "/work", 7)).toThrow("device: saved session is invalid");
        expect(() => invoke(LOCAL_CHANNEL.acpImportList, localEvent(), "alpha", 7)).toThrow("device: folder is invalid");
        expect(core.acpSpawnPlanAsync).not.toHaveBeenCalled();
    });

    it("report what no agent has said yet as nothing", () => {
        expect(invoke(LOCAL_CHANNEL.acpReports, localEvent())).toEqual({});
    });

    it("refuse an unregistered agent before asking for a plan", async () => {
        await expect(invoke(LOCAL_CHANNEL.acpStart, localEvent(), "nobody", "/work")).rejects.toThrow("that agent is not registered");

        expect(core.acpSpawnPlanAsync).not.toHaveBeenCalled();
    });

    it("check the shape of what the window sends before it reaches the core", () => {
        expect(() => invoke(LOCAL_CHANNEL.acpUpdate, localEvent(), "a string")).toThrow("device: agent update is invalid");
        expect(() => invoke(LOCAL_CHANNEL.acpUpdate, localEvent(), { op: "setEnv", value: "x".repeat(300_000) })).toThrow("too large");
        expect(core.acpUpdate).not.toHaveBeenCalled();

        invoke(LOCAL_CHANNEL.acpUpdate, localEvent(), { name: "HTTPS_PROXY", op: "setEnv", value: "https://proxy" });

        expect(core.acpUpdate).toHaveBeenCalledWith(JSON.stringify({ name: "HTTPS_PROXY", op: "setEnv", value: "https://proxy" }));
    });
});

describe("a project that tells coding agents to run something by itself", () => {
    const FOLDER_ID = "0123456789abcdef";
    const consent = { agentKey: "alpha", folderId: FOLDER_ID, folderLabel: "app", folderPath: "/work/app" };
    const agents = [{ args: [], command: "agent", envNames: [], install: null, key: "alpha", label: "Alpha" }];
    const files = { "": { ".claude/settings.json": "aa", ".mcp.json": "bb" } };
    const look = { files, places: [".claude/settings.json", ".mcp.json"] };
    const trustUpdates = (): unknown[] => core.acpUpdate.mock.calls.map(([update]) => JSON.parse(update) as { op: string }).filter((update) => update.op === "trustProject");
    const answer = (response: 0 | 1): void => {
        vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ checkboxChecked: false, response });
    };
    const lastQuestion = (): { detail: string; message: string } => vi.mocked(dialog.showMessageBox).mock.calls.at(-1)?.at(-1) as never;
    const refusal = new Error("this project brings agent settings that can run programs without asking, and it is not trusted yet: .mcp.json");

    beforeEach(() => {
        invoke(DEVICE_CHANNEL.openSettings, siteEvent());
        vi.mocked(dialog.showMessageBox).mockClear();
        core.acpView.mockReturnValue(JSON.stringify({ agents, consents: [consent], envNames: [], folderFeatures: {} }));
        core.acpUpdate.mockReturnValue(JSON.stringify({ agents, consents: [consent], envNames: [], folderFeatures: {} }));
        core.acpProjectLookAsync.mockResolvedValue(JSON.stringify(look));
        core.acpProjectSettingsAsync.mockResolvedValue('[".mcp.json"]');
        core.settingsGet.mockReturnValue(JSON.stringify({ hosts: [], keyStarts: true, paired: true, roots: [] }));
    });

    describe("while no API key may start anything here", () => {
        beforeEach(() => {
            core.settingsGet.mockReturnValue(JSON.stringify({ hosts: [], keyStarts: false, paired: true, roots: [] }));
        });

        it("is walked whole all the same where an agent may be started while nobody is there", async () => {
            core.acpView.mockReturnValue(JSON.stringify({ agents, consents: [{ ...consent, startsUnattended: "on-1" }], envNames: [], folderFeatures: {} }));
            answer(1);
            await invoke(LOCAL_CHANNEL.acpTrustProject, localEvent(), FOLDER_ID, true);
            expect(core.acpProjectLookAsync).toHaveBeenCalledWith(FOLDER_ID);
        });

        it("is asked about by what a start is refused for, and its whole is not walked", async () => {
            answer(1);
            await invoke(LOCAL_CHANNEL.acpTrustProject, localEvent(), FOLDER_ID, true);
            expect(lastQuestion().detail).toContain("\n.mcp.json\n");
            expect(lastQuestion().detail).not.toContain("API key");
            expect(core.acpProjectLookAsync).not.toHaveBeenCalled();

            core.acpSpawnPlanAsync.mockRejectedValueOnce(refusal);
            answer(1);
            await expect(invoke(LOCAL_CHANNEL.acpStart, localEvent(), "alpha", "/work/app")).rejects.toThrow("that folder is not allowed");

            core.acpView.mockReturnValueOnce(JSON.stringify({ agents, consents: [], envNames: [] }));
            answer(1);
            await invoke(LOCAL_CHANNEL.acpUpdate, localEvent(), { agentKey: "alpha", folder: "/work/app", op: "grant" });

            expect(core.acpProjectLookAsync).not.toHaveBeenCalled();
            const yes = { folderId: FOLDER_ID, op: "trustProject", trusted: true };

            expect(trustUpdates()).toEqual([yes, yes, yes]);
        });

        it("is looked at whole when the person asks for it", async () => {
            core.acpView.mockReturnValue(JSON.stringify({ agents, consents: [consent], envNames: [], folderFeatures: { [FOLDER_ID]: { agentSettings: true } } }));
            answer(1);
            await invoke(LOCAL_CHANNEL.acpTrustProject, localEvent(), FOLDER_ID, true);
            expect(trustUpdates()).toEqual([{ files, folderId: FOLDER_ID, op: "trustProject", trusted: true }]);
        });
    });

    it("is asked about by the names in the refusal when the look finds none", async () => {
        core.acpProjectLookAsync.mockResolvedValue(JSON.stringify({ files: null, places: [] }));
        core.acpSpawnPlanAsync.mockRejectedValueOnce(refusal);
        answer(0);
        await expect(invoke(LOCAL_CHANNEL.acpStart, localEvent(), "alpha", "/work/app")).rejects.toThrow("not trusted yet");
        expect(lastQuestion().detail).toContain(".mcp.json");
        expect(lastQuestion().detail).not.toContain("could not be looked up");
    });

    it("is trusted only through the native question, which names the folder and the files the core found", async () => {
        answer(1);

        await expect(invoke(LOCAL_CHANNEL.acpTrustProject, localEvent(), FOLDER_ID, true)).resolves.toBe(true);

        expect(lastQuestion()).toMatchObject({ detail: expect.stringContaining(".claude/settings.json, .mcp.json"), message: "Trust the agent settings of /work/app?" });
        // With what the person was shown, and nothing that comes after it.
        expect(trustUpdates()).toEqual([{ files, folderId: FOLDER_ID, op: "trustProject", trusted: true }]);
    });

    describe("and is trusted already", () => {
        beforeEach(() => {
            core.acpView.mockReturnValue(JSON.stringify({ agents, consents: [consent], envNames: [], folderFeatures: { [FOLDER_ID]: { agentSettings: true } } }));
        });

        it("is asked about by what is new since, and stays as it was when the person declines", async () => {
            core.acpProjectLookAsync.mockResolvedValue(JSON.stringify({ ...look, news: [".mcp.json (changed)"] }));
            answer(0);
            await expect(invoke(LOCAL_CHANNEL.acpTrustProject, localEvent(), FOLDER_ID, true)).resolves.toBe(true);
            expect(lastQuestion().detail).toContain("\n.mcp.json (changed)\n");
            expect(lastQuestion().detail).not.toContain(".claude/settings.json");
            expect(trustUpdates()).toEqual([]);

            answer(1);
            await expect(invoke(LOCAL_CHANNEL.acpTrustProject, localEvent(), FOLDER_ID, true)).resolves.toBe(true);
            expect(trustUpdates()).toEqual([{ files, folderId: FOLDER_ID, op: "trustProject", trusted: true }]);
        });

        it("is asked about whole when its files were never kept, and not when nothing is new", async () => {
            answer(1);
            await invoke(LOCAL_CHANNEL.acpTrustProject, localEvent(), FOLDER_ID, true);
            expect(lastQuestion().detail).toContain(".claude/settings.json, .mcp.json");
            expect(trustUpdates()).toHaveLength(1);

            core.acpProjectLookAsync.mockResolvedValue(JSON.stringify({ ...look, news: [] }));
            answer(0);
            await expect(invoke(LOCAL_CHANNEL.acpTrustProject, localEvent(), FOLDER_ID, true)).resolves.toBe(true);
            expect(lastQuestion().message).toContain("Nothing that tells coding agents to run something is new or changed");
            expect(trustUpdates()).toHaveLength(1);
        });

        it("covers no message of an API key when not all of its files could be read", async () => {
            core.acpProjectLookAsync.mockResolvedValue(JSON.stringify({ ...look, files: null, news: [] }));
            answer(1);
            await invoke(LOCAL_CHANNEL.acpTrustProject, localEvent(), FOLDER_ID, true);
            expect(lastQuestion().detail).toContain("stay out of this project");
            expect(trustUpdates()).toEqual([{ folderId: FOLDER_ID, op: "trustProject", trusted: true }]);
        });
    });

    it("stays untrusted when the person declines, and is no longer trusted at once without a question", async () => {
        answer(0);

        await expect(invoke(LOCAL_CHANNEL.acpTrustProject, localEvent(), FOLDER_ID, true)).resolves.toBe(false);
        expect(vi.mocked(dialog.showMessageBox)).toHaveBeenCalledOnce();
        await expect(invoke(LOCAL_CHANNEL.acpTrustProject, localEvent(), FOLDER_ID, false)).resolves.toBe(false);
        expect(vi.mocked(dialog.showMessageBox)).toHaveBeenCalledOnce();
        expect(trustUpdates()).toEqual([{ folderId: FOLDER_ID, op: "trustProject", trusted: false }]);
    });

    it("cannot be trusted by an ordinary update, for a folder nobody approved, or by a page", async () => {
        expect(() => invoke(LOCAL_CHANNEL.acpUpdate, localEvent(), { folderId: FOLDER_ID, op: "trustProject", trusted: true })).toThrow("not trusted through an agent update");
        await expect(invoke(LOCAL_CHANNEL.hostAcpUpdate, localEvent(), "srv-1", { folderId: FOLDER_ID, op: "trustProject", trusted: true })).rejects.toThrow("not trusted through an agent update");
        await expect(invoke(LOCAL_CHANNEL.acpTrustProject, localEvent(), "f".repeat(16), true)).rejects.toThrow("not approved");
        expect(vi.mocked(dialog.showMessageBox)).not.toHaveBeenCalled();
        expect(trustUpdates()).toEqual([]);
    });

    it("is asked about when a start here is refused for it, and starts after a yes", async () => {
        core.acpSpawnPlanAsync.mockRejectedValueOnce(refusal);
        answer(1);

        // The second plan is the harness's own refusal: that it was asked for is what counts.
        await expect(invoke(LOCAL_CHANNEL.acpStart, localEvent(), "alpha", "/work/app")).rejects.toThrow("that folder is not allowed");

        expect(lastQuestion().detail).toContain(".mcp.json");
        expect(trustUpdates()).toEqual([{ files, folderId: FOLDER_ID, op: "trustProject", trusted: true }]);
        expect(core.acpSpawnPlanAsync).toHaveBeenCalledTimes(2);

        // Asked about all the same when it cannot be looked at now.
        core.acpSpawnPlanAsync.mockRejectedValueOnce(refusal);
        core.acpProjectLookAsync.mockRejectedValueOnce(new Error("the disk is gone"));
        answer(1);
        await expect(invoke(LOCAL_CHANNEL.acpStart, localEvent(), "alpha", "/work/app")).rejects.toThrow("that folder is not allowed");
        expect(lastQuestion().detail).toContain(".mcp.json");
        expect(trustUpdates().at(-1)).toEqual({ folderId: FOLDER_ID, op: "trustProject", trusted: true });
    });

    it("keeps the refusal when the person declines, and asks nothing for another failure", async () => {
        core.acpSpawnPlanAsync.mockRejectedValueOnce(refusal);
        answer(0);

        await expect(invoke(LOCAL_CHANNEL.acpStart, localEvent(), "alpha", "/work/app")).rejects.toThrow("not trusted yet");
        expect(core.acpSpawnPlanAsync).toHaveBeenCalledTimes(1);

        await expect(invoke(LOCAL_CHANNEL.acpStart, localEvent(), "alpha", "/work/app")).rejects.toThrow("that folder is not allowed");
        expect(vi.mocked(dialog.showMessageBox)).toHaveBeenCalledOnce();
        expect(trustUpdates()).toEqual([]);
    });

    it("is not asked about for a text of an agent that only repeats the refusal", async () => {
        core.acpSpawnPlanAsync.mockRejectedValueOnce(new Error(`the agent closed its connection: ${refusal.message}`));

        await expect(invoke(LOCAL_CHANNEL.acpStart, localEvent(), "alpha", "/work/app")).rejects.toThrow("the agent closed its connection");
        expect(vi.mocked(dialog.showMessageBox)).not.toHaveBeenCalled();
    });

    it("keeps an approval whose project could not be looked at", async () => {
        core.acpView.mockReturnValueOnce(JSON.stringify({ agents, consents: [], envNames: [] }));
        core.acpProjectLookAsync.mockRejectedValueOnce(new Error("the disk is gone"));

        await expect(invoke(LOCAL_CHANNEL.acpUpdate, localEvent(), { agentKey: "alpha", folder: "/work/app", op: "grant" })).resolves.toMatchObject({ consents: [consent] });
        expect(vi.mocked(dialog.showMessageBox)).not.toHaveBeenCalled();
    });

    it("is asked about once a folder is approved for the first time, and not for a second agent or a project without any", async () => {
        const grant = { agentKey: "alpha", folder: "/work/app", op: "grant" };

        core.acpView.mockReturnValueOnce(JSON.stringify({ agents, consents: [], envNames: [] }));
        answer(1);
        await invoke(LOCAL_CHANNEL.acpUpdate, localEvent(), grant);
        expect(trustUpdates()).toHaveLength(1);

        await invoke(LOCAL_CHANNEL.acpUpdate, localEvent(), grant);
        core.acpView.mockReturnValueOnce(JSON.stringify({ agents, consents: [], envNames: [] }));
        core.acpProjectLookAsync.mockResolvedValueOnce('{"files":{},"places":[]}');
        await invoke(LOCAL_CHANNEL.acpUpdate, localEvent(), grant);
        expect(vi.mocked(dialog.showMessageBox)).toHaveBeenCalledOnce();
    });

    it("of a server is asked about by the server's name and kept for that server", async () => {
        core.settingsGet.mockReturnValue(JSON.stringify({ hosts: [{ acpConsents: [{ ...consent, folderPath: "/srv/app" }], deviceId: "srv-1", name: "build-box" }], paired: true, roots: [] }));
        core.hostAcpUpdate.mockReturnValue(JSON.stringify({ agents: [], consents: [] }));
        answer(1);

        await expect(invoke(LOCAL_CHANNEL.acpTrustProject, localEvent(), FOLDER_ID, true, "srv-1")).resolves.toBe(true);

        expect(lastQuestion().message).toBe("Trust the agent settings of /srv/app on build-box?");
        expect(core.hostAcpUpdate).toHaveBeenCalledWith("srv-1", JSON.stringify({ folderId: FOLDER_ID, op: "trustProject", trusted: true }));
        expect(trustUpdates()).toEqual([]);

        // A connected server says which files it is about.
        core.hostProjectSettings.mockResolvedValueOnce('[".codex/config.toml"]');
        answer(0);
        await expect(invoke(LOCAL_CHANNEL.acpTrustProject, localEvent(), FOLDER_ID, true, "srv-1")).resolves.toBe(false);
        expect(lastQuestion().detail).toContain(".codex/config.toml");
    });
});

describe("opening a terminal", () => {
    const terminal = {
        availability: { available: true } as const,
        open: vi.fn(async (_folder: string | null) => {}),
        openLogin: vi.fn(async (_login: LoginLaunch) => {
            return { close: () => {}, ended: new Promise<void>(() => {}) };
        }),
        openSsh: vi.fn(async (_server: SshTerminal) => {}),
        sshAvailability: { available: true } as const,
    };

    beforeEach(() => {
        terminal.open.mockClear();
        terminal.openSsh.mockClear();
        fake.handlers.clear();
        registerDeviceIpc({ ...options, terminal });
        invoke(DEVICE_CHANNEL.openSettings, siteEvent());
    });

    it("is refused from the site, which has no way to open one", () => {
        expect(() => invoke(LOCAL_CHANNEL.openTerminal, siteEvent(), "/work")).toThrow("device: not the device window");
        expect(() => invoke(LOCAL_CHANNEL.terminalAvailability, siteEvent())).toThrow("device: not the device window");
        expect(terminal.open).not.toHaveBeenCalled();
    });

    it("opens the folder the device window names, or asks for one", async () => {
        await invoke(LOCAL_CHANNEL.openTerminal, localEvent(), "/work");
        await invoke(LOCAL_CHANNEL.openTerminal, localEvent(), null);

        expect(terminal.open).toHaveBeenNthCalledWith(1, "/work");
        expect(terminal.open).toHaveBeenNthCalledWith(2, null);
        expect(invoke(LOCAL_CHANNEL.terminalAvailability, localEvent())).toEqual({ available: true });
        expect(invoke(LOCAL_CHANNEL.terminalSshAvailability, localEvent())).toEqual({ available: true });
    });

    it("rejects a folder that is not text", async () => {
        await expect(invoke(LOCAL_CHANNEL.openTerminal, localEvent(), { path: "/work" })).rejects.toThrow("device: folder is invalid");
        expect(terminal.open).not.toHaveBeenCalled();
    });

    describe("on a server", () => {
        const paired = { address: "build.example.com", deviceId: "host-1", user: "deploy" };

        beforeEach(() => {
            core.settingsGet.mockReturnValue(JSON.stringify({ hosts: [paired], paired: true, roots: [] }));
        });

        it("is refused from the site, which has no way to open one", async () => {
            expect(() => invoke(LOCAL_CHANNEL.openHostTerminal, siteEvent(), "host-1")).toThrow("device: not the device window");
            expect(core.hostTerminal).not.toHaveBeenCalled();
            expect(terminal.openSsh).not.toHaveBeenCalled();
        });

        it("hands the terminal the server's label and a way to get ssh's arguments, which connects only when called", async () => {
            await invoke(LOCAL_CHANNEL.openHostTerminal, localEvent(), "host-1");

            const [server] = terminal.openSsh.mock.calls[0] as [SshTerminal];

            expect(server).toMatchObject({ deviceId: "host-1", label: "deploy@build.example.com" });
            expect(core.hostTerminal).not.toHaveBeenCalled();
            await expect(server.args()).resolves.toEqual(["-t", "--", "build.example.com"]);
            expect(core.hostTerminal).toHaveBeenCalledWith("host-1");
        });

        it("gives a restart a way to attach that never connects", async () => {
            await invoke(LOCAL_CHANNEL.openHostTerminal, localEvent(), "host-1");

            const [server] = terminal.openSsh.mock.calls[0] as [SshTerminal];

            await expect(server.attach()).resolves.toEqual(["-t", "--", "build.example.com"]);
            expect(core.hostTerminalAttach).toHaveBeenCalledWith("host-1");
            expect(core.hostTerminal).not.toHaveBeenCalled();
        });

        it("refuses a server that is not paired, and an id that is not text, before connecting anything", async () => {
            await expect(invoke(LOCAL_CHANNEL.openHostTerminal, localEvent(), "host-2")).rejects.toThrow("not paired");
            await expect(invoke(LOCAL_CHANNEL.openHostTerminal, localEvent(), { id: 1 })).rejects.toThrow("device: deviceId is invalid");
            expect(terminal.openSsh).not.toHaveBeenCalled();
            expect(core.hostTerminal).not.toHaveBeenCalled();
        });

        it("passes on the refusal of a server whose key was not trusted", async () => {
            terminal.openSsh.mockImplementationOnce(async (server) => {
                await server.args();
            });
            core.hostTerminal.mockRejectedValueOnce(new Error("the server's host key was not trusted"));

            await expect(invoke(LOCAL_CHANNEL.openHostTerminal, localEvent(), "host-1")).rejects.toThrow("not trusted");
        });
    });

    it("says it is unavailable when the shell offers none", async () => {
        fake.handlers.clear();
        fake.windows.length = 0;
        registerDeviceIpc(options);
        invoke(DEVICE_CHANNEL.openSettings, siteEvent());

        expect(invoke(LOCAL_CHANNEL.terminalAvailability, localEvent())).toMatchObject({ available: false });
        await expect(invoke(LOCAL_CHANNEL.openTerminal, localEvent(), "/work")).rejects.toThrow("not available");
    });
});

describe("events", () => {
    it("send a progress report to the site that made the call, never to the device window", async () => {
        invoke(DEVICE_CHANNEL.openSettings, siteEvent());
        await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: "{}", signature: "a".repeat(64) });

        fake.coreEmit?.(JSON.stringify({ callId: "c1", deviceId: "host-1", payload: "{}", signature: "p", type: "progress" }));

        // The report says which device it is for: a server's progress is signed with that server's secret.
        expect(siteContents.send).toHaveBeenCalledWith(DEVICE_CHANNEL.progress, { callId: "c1", deviceId: "host-1", payload: "{}", signature: "p" });
        expect(deviceWindow().webContents.send).not.toHaveBeenCalledWith(DEVICE_CHANNEL.progress, expect.anything());
    });

    it("opens the device window and notifies on a prompt", () => {
        fake.coreEmit?.(
            JSON.stringify({
                prompt: {
                    body: { allowAlways: false, detail: "ls", input: "{}", kind: "call", taintedBy: [], threadTitle: "T", tool: "fs_list", toolKind: "fs" },
                    expiresAt: 1,
                    id: 3,
                },
                type: "prompt",
            }),
        );

        expect(fake.windows).toHaveLength(1);
        expect(fake.notifications).toEqual([{ body: "fs_list — T", title: "Neore is asking for your approval" }]);
    });

    it("words a notification for each kind of prompt", () => {
        const notify = (body: Record<string, unknown>) => {
            fake.coreEmit?.(JSON.stringify({ prompt: { body, expiresAt: 1, id: 9 }, type: "prompt" }));

            return fake.notifications.at(-1)?.body;
        };

        expect(notify({ address: "build", identityFile: null, kind: "hostConnect", name: "build-box", port: 22, user: "deploy" })).toBe(
            "Connect to deploy@build?",
        );
        expect(notify({ fingerprint: "SHA256:x", host: "build", identityFile: null, keyType: "ED25519", kind: "hostKey", port: 22 })).toBe(
            "Trust the key of build?",
        );
        expect(notify({ host: "build", kind: "hostKeyChanged", pinned: [], port: 22, presented: [] })).toBe("The key of build changed");
        expect(notify({ address: "build", identityFile: null, kind: "hostPairing", name: "build-box", port: 22, user: "u" })).toBe("Add the server build-box");
        expect(
            notify({
                allowAlways: false,
                detail: "ls",
                host: "build-box",
                input: "{}",
                kind: "call",
                taintedBy: [],
                threadTitle: "T",
                tool: "fs_list",
                toolKind: "fs",
            }),
        ).toBe("fs_list on build-box — T");
    });

    it("tells the site its tool set changed when the core says so", () => {
        invoke(DEVICE_CHANNEL.status, siteEvent());
        fake.coreEmit?.(JSON.stringify({ type: "changed" }));

        expect(siteContents.send).toHaveBeenCalledWith(DEVICE_CHANNEL.changed, undefined);
    });

    it("sends events to every open site window, and only to the open ones", () => {
        const thread = siteWebContents("https://neore.example/chat/thread");

        invoke(DEVICE_CHANNEL.status, siteEvent());
        invoke(DEVICE_CHANNEL.status, { sender: thread, senderFrame: thread.mainFrame });
        fake.coreEmit?.(JSON.stringify({ type: "changed" }));

        expect(siteContents.send).toHaveBeenCalledWith(DEVICE_CHANNEL.changed, undefined);
        expect(thread.send).toHaveBeenCalledWith(DEVICE_CHANNEL.changed, undefined);

        thread.destroy();
        thread.send.mockClear();
        fake.coreEmit?.(JSON.stringify({ type: "changed" }));

        expect(thread.send).not.toHaveBeenCalled();
        expect(siteContents.send).toHaveBeenCalledWith(DEVICE_CHANNEL.changed, undefined);
    });

    it("denies every pending prompt when the device window closes", () => {
        invoke(DEVICE_CHANNEL.openSettings, siteEvent());
        deviceWindow().close();

        expect(core.denyPrompts).toHaveBeenCalledTimes(1);
    });
});

describe("when the addon cannot load", () => {
    it("still registers the channels and rejects each with the reason", () => {
        fake.coreThrows = true;
        fake.handlers.clear();
        registerDeviceIpc(options);

        expect(() => invoke(DEVICE_CHANNEL.status, siteEvent())).toThrow("device execution is unavailable");
        expect(fake.handlers.has(LOCAL_CHANNEL.settingsGet)).toBe(true);
    });
});

describe("shutdown", () => {
    it("stops the core on quit", () => {
        emitApp("will-quit");

        expect(core.stop).toHaveBeenCalledTimes(1);
        // What the agents and terminals detached goes too.
        expect(agentRunsKill).toHaveBeenCalledTimes(1);
    });
});

describe("a start after the account removed this computer while it was off", () => {
    it("learns it from the end of the turn the last run left, and starts no agent, after a restart offline too, until it is paired again", async () => {
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => Response.json({ error: "device_removed", payload: "notice", signature: "signature" }, { status: 401 })),
        );
        const firstFolder = fake.userData;

        fake.userData = mkdtempSync(path.join(tmpdir(), "neore-device-index-"));
        rmSync(firstFolder, { force: true, recursive: true });
        writeFileSync(path.join(fake.userData, "acp-host-turns.json"), JSON.stringify({ turns: [{ sessionId: "s1", threadId: "thread-1", turnId: "t1" }] }));
        core.status.mockReturnValue(JSON.stringify({ accountLabel: null, deviceId: "dev1", platform: "macos" }));
        core.settingsGet.mockReturnValue(JSON.stringify({ hosts: [{ acpAgents: [], acpConsents: [], deviceId: "srv-1", name: "build-box" }], paired: true, roots: [] }));
        core.acpView.mockReturnValue(
            JSON.stringify({
                agents: [{ args: [], command: "/opt/agent", envNames: [], install: null, key: "claude", label: "Claude" }],
                consents: [{ agentKey: "claude", folderId: "f1", folderLabel: "app", folderPath: "/srv/app" }],
            }),
        );
        core.removalNoticeHolds.mockReturnValue(true);
        fake.handlers.clear();
        registerDeviceIpc(options);
        invoke(DEVICE_CHANNEL.openSettings, siteEvent());

        // The servers it holds were removed with it, though nothing ran there to be told.
        await vi.waitFor(async () =>
            expect(await invoke(LOCAL_CHANNEL.settingsGet, localEvent())).toMatchObject({ hosts: [{ deviceId: "srv-1", isRemoved: true }], isRemoved: true }),
        );
        await expect(invoke(LOCAL_CHANNEL.acpStart, localEvent(), "claude", "/srv/app")).rejects.toThrow("removed from your account");
        expect(spawnAgent).not.toHaveBeenCalled();

        // Quit and started again, offline now: this computer still knows, with nobody to tell it.
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => {
                throw new Error("offline");
            }),
        );
        emitApp("will-quit");
        fake.handlers.clear();
        fake.windows.length = 0;
        registerDeviceIpc(options);
        invoke(DEVICE_CHANNEL.openSettings, siteEvent());

        expect(await invoke(LOCAL_CHANNEL.settingsGet, localEvent())).toMatchObject({ isRemoved: true });
        await expect(invoke(LOCAL_CHANNEL.acpStart, localEvent(), "claude", "/srv/app")).rejects.toThrow("removed from your account");
        expect(spawnAgent).not.toHaveBeenCalled();

        // Paired again, it is another device: agents may start, and the old id is not kept.
        core.status.mockReturnValue(JSON.stringify({ accountLabel: null, deviceId: "dev2", platform: "macos" }));
        fake.coreEmit?.(JSON.stringify({ type: "changed" }));

        expect(await invoke(LOCAL_CHANNEL.settingsGet, localEvent())).not.toHaveProperty("isRemoved");

        const kept = path.join(fake.userData, "acp-removed-devices.json");

        expect(JSON.parse(readFileSync(kept, "utf8"))).toEqual({ removed: [] });

        const start = invoke(LOCAL_CHANNEL.acpStart, localEvent(), "claude", "/srv/app");

        expect(await rejectionOf(start)).not.toContain("removed from your account");
    });
});

describe("a damaged list of removed computers", () => {
    it("is said in the window, and no agent starts, over restarts too, until the person goes on without it", async () => {
        const firstFolder = fake.userData;

        vi.spyOn(console, "error").mockImplementation(() => {});
        fake.userData = mkdtempSync(path.join(tmpdir(), "neore-device-index-"));
        rmSync(firstFolder, { force: true, recursive: true });
        writeFileSync(path.join(fake.userData, "acp-removed-devices.json"), "{ torn");
        core.status.mockReturnValue(JSON.stringify({ accountLabel: null, deviceId: "dev1", platform: "macos" }));
        core.acpView.mockReturnValue(
            JSON.stringify({
                agents: [{ args: [], command: "/opt/agent", envNames: [], install: null, key: "claude", label: "Claude" }],
                consents: [{ agentKey: "claude", folderId: "f1", folderLabel: "app", folderPath: "/srv/app" }],
                envNames: [],
            }),
        );
        core.settingsGet.mockReturnValue(JSON.stringify({ hosts: [], paired: true, roots: [], settingsUnread: false, storageNote: null }));

        const start = async (): Promise<string> => await rejectionOf(invoke(LOCAL_CHANNEL.acpStart, localEvent(), "claude", "/srv/app"));

        for (let run = 0; run < 2; run += 1) {
            fake.handlers.clear();
            fake.windows.length = 0;
            registerDeviceIpc(options);
            invoke(DEVICE_CHANNEL.openSettings, siteEvent());

            // eslint-disable-next-line no-await-in-loop -- one start of the app after the other
            expect(await invoke(LOCAL_CHANNEL.settingsGet, localEvent())).toMatchObject({
                canGoOnWithout: true,
                storageNote: expect.stringContaining("acp-removed-devices.json"),
            });
            // eslint-disable-next-line no-await-in-loop -- as above
            expect(await start()).toContain("could not read which computers were removed");
        }

        expect(() => invoke(LOCAL_CHANNEL.filesGoOnWithout, siteEvent())).toThrow("device: not the device window");
        expect(await invoke(LOCAL_CHANNEL.filesGoOnWithout, localEvent())).toContain("goes on without them");

        expect(await invoke(LOCAL_CHANNEL.settingsGet, localEvent())).toMatchObject({ canGoOnWithout: false, storageNote: null });
        expect(await start()).not.toContain("could not read which computers were removed");
    });
});

describe("a restart that finds a running turn and a held message", () => {
    it("leaves them, and what was kept for the pairing, for a start that can read the settings", async () => {
        const files = {
            "acp-host-receipts.json": JSON.stringify({ receipts: [["c2", Date.now() + 60_000, null, JSON.stringify({ callId: "c2", tool: "acp_send" }), "sig"]] }),
            "acp-host-turns.json": JSON.stringify({ turns: [{ sessionId: "s1", threadId: "thread-1", turnId: "t1" }] }),
            "acp-removed-devices.json": JSON.stringify({ removed: ["dev1"] }),
        };
        const firstFolder = fake.userData;
        const onStartCleanup = vi.fn();

        fake.userData = mkdtempSync(path.join(tmpdir(), "neore-device-index-"));
        rmSync(firstFolder, { force: true, recursive: true });

        for (const [name, text] of Object.entries(files)) {
            writeFileSync(path.join(fake.userData, name), text);
        }

        core.status.mockReturnValue(JSON.stringify({ accountLabel: null, deviceId: null, platform: "macos" }));
        core.settingsGet.mockReturnValue(JSON.stringify({ hosts: [], paired: false, roots: [], settingsUnread: true }));
        fake.handlers.clear();
        fake.windows.length = 0;
        registerDeviceIpc({ ...options, onStartCleanup });
        fake.coreEmit?.(JSON.stringify({ type: "changed" }));

        // Neither the held message nor the cleanup is begun, so nothing is under way that could still change a file.
        expect(onStartCleanup).not.toHaveBeenCalled();
        expect(core.acpPrepare).not.toHaveBeenCalled();

        for (const [name, text] of Object.entries(files)) {
            expect(readFileSync(path.join(fake.userData, name), "utf8"), name).toBe(text);
        }
    });

    it("ends the running turn and the held message as interrupted, and runs neither", async () => {
        const posts: { close?: boolean; events: { kind: string; reason?: string }[]; threadId?: string; turnId?: string }[] = [];

        vi.stubGlobal(
            "fetch",
            vi.fn(async (_url: unknown, init?: { body?: string }) => {
                const { payload } = JSON.parse(String(init?.body)) as { payload: string };
                const post = JSON.parse(payload) as (typeof posts)[number];

                posts.push(post);

                return Response.json({ ended: post.close === true, next: 0, threadId: "thread-1" });
            }),
        );
        // A folder of its own for the instance registered below: the one `beforeEach` registered would read the leftovers too.
        const firstFolder = fake.userData;

        fake.userData = mkdtempSync(path.join(tmpdir(), "neore-device-index-"));
        rmSync(firstFolder, { force: true, recursive: true });
        // The last run died with turn t1 running, and with a message for session s2 (turn t2) received but not acted on.
        writeFileSync(path.join(fake.userData, "acp-host-turns.json"), JSON.stringify({ turns: [{ sessionId: "s1", threadId: "thread-1", turnId: "t1" }] }));

        const envelope = JSON.stringify({ callId: "c2", input: { sessionId: "s2", text: "go", turnId: "t2" }, threadId: "thread-2", tool: "acp_send" });

        writeFileSync(path.join(fake.userData, "acp-host-receipts.json"), JSON.stringify({ receipts: [["c2", Date.now() + 60_000, null, envelope, "sig"]] }));
        core.status.mockReturnValue(JSON.stringify({ accountLabel: null, deviceId: "dev1", platform: "macos" }));
        core.acpPrepare.mockReturnValue(
            JSON.stringify({
                callId: "c2",
                command: { kind: "send", sessionId: "s2", text: "go", turnId: "t2" },
                expiresAt: Date.now() + 60_000,
                refusal: null,
            }),
        );
        fake.handlers.clear();
        registerDeviceIpc(options);

        // The replay opened channels before the leftovers were ended, and t1 still ends. No start replays for s2, so the
        // held message cannot run: its turn ends as interrupted too, and nothing is sent to an agent.
        await vi.waitFor(() => {
            expect(posts.find((post) => post.turnId === "t1")?.events).toEqual([{ kind: "turn_end", reason: "interrupted" }]);
            expect(posts.find((post) => post.turnId === "t2")?.events).toEqual([{ kind: "turn_end", reason: "interrupted" }]);
        });
        expect(spawnAgent).not.toHaveBeenCalled();
        // Both ended turns leave the record, so nothing is still being written when the next test starts.
        const record = path.join(fake.userData, "acp-host-turns.json");

        await vi.waitFor(() => {
            expect(JSON.parse(readFileSync(record, "utf8"))).toEqual({ sessions: [], turns: [] });
        });
    });
});

describe("a restart that finds a message of an API key's", () => {
    it.each([
        ["key_starts_off", "Starts from API keys are switched off on this computer, so the message was not sent."],
        ["the request is not for this device", "the message was not sent: the request is not for this device"],
    ])("ends its turn with the reason %s, as a refusal the backend knows where it is one", async (refusal, error) => {
        const posts: { events: { error?: string; kind: string; reason?: string; stop?: string }[]; turnId?: string }[] = [];

        vi.stubGlobal(
            "fetch",
            vi.fn(async (_url: unknown, init?: { body?: string }) => {
                const { payload } = JSON.parse(String(init?.body)) as { payload: string };

                posts.push(JSON.parse(payload) as (typeof posts)[number]);

                return Response.json({ ended: true, next: 0, threadId: "thread-2" });
            }),
        );
        const firstFolder = fake.userData;

        fake.userData = mkdtempSync(path.join(tmpdir(), "neore-device-index-"));
        rmSync(firstFolder, { force: true, recursive: true });

        const held = (callId: string, tool: string, input: Record<string, unknown>) => [callId, Date.now() + 60_000, null, JSON.stringify({ callId, input, threadId: "thread-2", tool }), "sig"];

        writeFileSync(
            path.join(fake.userData, "acp-host-receipts.json"),
            JSON.stringify({ receipts: [held("c1", "acp_start", { sessionId: "s2" }), held("c2", "acp_send", { sessionId: "s2", text: "go", turnId: "t2" })] }),
        );
        core.status.mockReturnValue(JSON.stringify({ accountLabel: null, deviceId: "dev1", platform: "macos" }));
        // Switched off while the app was closed.
        core.acpPrepare.mockReturnValue(JSON.stringify({ callId: "c1", command: null, expiresAt: Date.now() + 60_000, refusal }));
        fake.handlers.clear();
        registerDeviceIpc(options);

        await vi.waitFor(() => {
            expect(posts.find((post) => post.turnId === "t2")?.events).toEqual([
                { error, kind: "turn_end", reason: "failed", ...refusal === "key_starts_off" && { stop: "key_starts_off" } },
            ]);
        });
    });
});

describe("a restart that finds a session the last run left", () => {
    let posts: { close?: boolean; events: { kind: string; reason?: string }[]; reason?: string; sessionId?: string; threadId?: string; turnId?: string }[];

    beforeEach(() => {
        posts = [];
        vi.stubGlobal(
            "fetch",
            vi.fn(async (_url: unknown, init?: { body?: string }) => {
                const { payload } = JSON.parse(String(init?.body)) as { payload: string };
                const post = JSON.parse(payload) as (typeof posts)[number];

                posts.push(post);

                return Response.json(post.close === true ? { ended: true, next: 0 } : { ended: false, next: 0, threadId: "thread-1" });
            }),
        );
        // As above: a folder of its own for the instance each test registers.
        const firstFolder = fake.userData;

        fake.userData = mkdtempSync(path.join(tmpdir(), "neore-device-index-"));
        rmSync(firstFolder, { force: true, recursive: true });
        core.status.mockReturnValue(JSON.stringify({ accountLabel: null, deviceId: "dev1", platform: "macos" }));
        fake.handlers.clear();
    });

    it("closes the session a quit left, and refuses a message for it at once", async () => {
        const record = path.join(fake.userData, "acp-host-turns.json");

        writeFileSync(record, JSON.stringify({ sessions: [{ deviceId: "dev1", end: "app_stopped", sessionId: "s1" }], turns: [] }));
        registerDeviceIpc(options);

        await vi.waitFor(() => {
            expect(posts).toEqual([expect.objectContaining({ close: true, reason: "app_stopped", sessionId: "s1" })]);
        });

        const envelope = JSON.stringify({ callId: "c3", threadId: "thread-1", tool: "acp_send" });

        core.acpPrepare.mockReturnValue(
            JSON.stringify({ callId: "c3", command: { kind: "send", sessionId: "s1", text: "go", turnId: "t3" }, expiresAt: Date.now() + 60_000, refusal: null }),
        );
        await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope, signature: ACP_SIGNATURE });

        // Not "accepted", which would hold it for a session that never opens.
        expect(core.acpSign).toHaveBeenLastCalledWith(envelope, ACP_SIGNATURE, LEFT_BEHIND);
        await vi.waitFor(() => {
            expect(JSON.parse(readFileSync(record, "utf8"))).toEqual({ sessions: [], turns: [] });
        });
    });

    it("opens a new chat's session the app stopped in the start of, gives it its first message, and closes nothing", async () => {
        const scratch = new Scratch();
        const actual = await vi.importActual<typeof import("../acp/process")>("../acp/process");
        const record = path.join(fake.userData, "acp-host-turns.json");
        const receiptOf = (callId: string, tool: string): unknown[] => [
            callId,
            Date.now() + 60_000,
            null,
            JSON.stringify({ callId, input: { sessionId: "s5", text: "first", turnId: "t5" }, threadId: "thread-5", tool }),
            "sig",
        ];
        const commands: Record<string, object> = {
            c5: { agentKey: "claude", agentLabel: "Claude", folderId: "f1", folderLabel: "app", folderPath: scratch.work, kind: "start", sessionId: "s5", threadId: "thread-5" },
            c6: { kind: "send", sessionId: "s5", text: "first", turnId: "t5" },
        };

        // The app went down while the agent was starting: the start and the message held for it are not acted on yet, and the turn is on record.
        writeFileSync(record, JSON.stringify({ sessions: [], turns: [{ sessionId: "s5", threadId: "thread-5", turnId: "t5" }] }));
        writeFileSync(path.join(fake.userData, "acp-host-receipts.json"), JSON.stringify({ receipts: [receiptOf("c6", "acp_send"), receiptOf("c5", "acp_start")] }));
        core.acpPrepare.mockImplementation((envelope) => {
            const { callId } = JSON.parse(String(envelope)) as { callId: string };

            return JSON.stringify({ callId, command: commands[callId], deviceId: "dev1", expiresAt: Date.now() + 60_000, refusal: null, server: null });
        });
        core.acpView.mockReturnValue(
            JSON.stringify({ agents: [], consents: [{ agentKey: "claude", folderId: "f1", folderLabel: "app", folderPath: scratch.work }], envNames: [] }),
        );
        core.acpSpawnPlanAsync.mockImplementation(async () => JSON.stringify(scratch.plan({}, scratch.work)));
        spawnAgent.mockImplementationOnce((plan_, key) => actual.spawnAgent(plan_, key));

        try {
            registerDeviceIpc(options);

            await vi.waitFor(
                () => {
                    expect(posts.some((post) => post.turnId === "t5" && post.events.some((event) => event.kind === "turn_end"))).toBe(true);
                },
                { timeout: 8000 },
            );

            const events = posts.flatMap((post) => (post.turnId === "t5" ? post.events : []));

            expect(events.filter((event) => event.kind === "turn_end")).toEqual([expect.objectContaining({ reason: "finished" })]);
            expect(scratch.methods()).toContain("session/prompt");
            expect(posts.filter((post) => post.close === true)).toEqual([]);
            await vi.waitFor(() => {
                expect(JSON.parse(readFileSync(record, "utf8"))).toEqual({ sessions: [{ deviceId: "dev1", end: "app_stopped", sessionId: "s5" }], turns: [] });
            });
        } finally {
            scratch.dispose();
        }
    });
});

describe("a message for a session that is open", () => {
    it.each<[string, boolean, string[], object]>([
        ["an API key's", true, [], { reason: "failed", stop: "agent_mode" }],
        ["the person's own", false, ["session/prompt"], { reason: "finished" }],
    ])("is judged as %s on its way to the agent", async (_whose, isOfKey, prompts, end) => {
        const scratch = new Scratch();
        const actual = await vi.importActual<typeof import("../acp/process")>("../acp/process");
        const posts: { events?: { kind: string; reason?: string; stop?: string }[]; turnId?: string }[] = [];
        const kinds = (): string[] => posts.flatMap(({ events = [] }) => events.map(({ kind }) => kind));
        const arrives = async (callId: string, tool: string, command: object): Promise<void> => {
            core.acpPrepare.mockReturnValue(
                JSON.stringify({ callId, command, deviceId: "dev1", expiresAt: Date.now() + 60_000, ...isOfKey && { origin: { kind: "api_key", name: "CI", startsChat: false, switchId: "on-1" } }, refusal: null, server: null }),
            );
            await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope: JSON.stringify({ callId, threadId: "thread-7", tool }), signature: ACP_SIGNATURE });
        };

        vi.stubGlobal(
            "fetch",
            vi.fn(async (_url: unknown, init?: { body?: string }) => {
                const { payload } = JSON.parse(String(init?.body)) as { payload: string };

                posts.push(JSON.parse(payload) as (typeof posts)[number]);

                return Response.json({ ended: false, next: 0, threadId: "thread-7" });
            }),
        );
        core.status.mockReturnValue(JSON.stringify({ accountLabel: null, deviceId: "dev1", platform: "macos" }));
        core.acpView.mockReturnValue(
            JSON.stringify({ agents: [], consents: [{ agentKey: "claude", folderId: "f1", folderLabel: "app", folderPath: scratch.work }], envNames: [] }),
        );
        core.acpSpawnPlanAsync.mockImplementation(async () => JSON.stringify(scratch.plan({}, scratch.work)));
        spawnAgent.mockImplementationOnce((plan_, key) => actual.spawnAgent(plan_, key));

        try {
            await arrives("c7", "acp_start", { agentKey: "claude", agentLabel: "Claude", folderId: "f1", folderLabel: "app", folderPath: scratch.work, kind: "start", sessionId: "s7", threadId: "thread-7" });
            await vi.waitFor(
                () => {
                    const told = kinds();

                    expect(told).toContain("session_open");
                },
                { timeout: 8000 },
            );
            await arrives("c8", "acp_send", { kind: "send", sessionId: "s7", text: "go", turnId: "t7" });
            await vi.waitFor(
                () => {
                    const events = posts.flatMap((post) => (post.turnId === "t7" ? (post.events ?? []) : []));

                    expect(events.at(-1)).toMatchObject({ kind: "turn_end", ...end });
                },
                { timeout: 8000 },
            );

            // The agent is in no table of those that ask, so a key's message stays: it would have run had its key been lost on the way.
            expect(scratch.methods().filter((method) => method === "session/prompt")).toEqual(prompts);
        } finally {
            scratch.dispose();
        }
    });
});

const DOWNLOAD_LINE = /Download: https:\/\/example\.com\/amp-/u;

describe("registry channels (the device window)", () => {
    const registryBody = (): Response => Response.json(REGISTRY_FIXTURE);

    beforeEach(() => {
        registryFetch.mockReset();
        vi.mocked(dialog.showMessageBox).mockClear();
        invoke(DEVICE_CHANNEL.openSettings, siteEvent());
        registryFetch.mockImplementation(async (url: string) => (url === REGISTRY_URL ? registryBody() : new Response("archive bytes")));
    });

    it("read the registry only when the window searches: loading the view or waiting changes nothing", async () => {
        vi.useFakeTimers();

        try {
            // Registered again under the fake clock, so every timer the module sets is one the wait below can fire.
            fake.handlers.clear();
            fake.windows.length = 0;
            registerDeviceIpc(options);
            invoke(DEVICE_CHANNEL.openSettings, siteEvent());
            invoke(LOCAL_CHANNEL.acpView, localEvent());
            // Up to the last timer it has set, however far off: a deferred read would come due here. A fixed span would
            // instead fire the one-minute server reap once per minute of it.
            await vi.runOnlyPendingTimersAsync();

            expect(registryFetch).not.toHaveBeenCalled();
            expect(core.acpInstall).not.toHaveBeenCalled();
        } finally {
            vi.useRealTimers();
        }

        const listings = (await invoke(LOCAL_CHANNEL.acpRegistrySearch, localEvent(), "amp")) as { id: string }[];

        expect(listings.map((listing) => listing.id)).toEqual(["amp-acp"]);
        expect(registryFetch).toHaveBeenCalledTimes(1);
    });

    it("install what the search listed after a native confirmation worded from the entry", async () => {
        await invoke(LOCAL_CHANNEL.acpRegistrySearch, localEvent(), "");
        await invoke(LOCAL_CHANNEL.acpRegistryInstall, localEvent(), "amp-acp", "0.10.0");

        const [dialogOptions] = vi.mocked(dialog.showMessageBox).mock.calls.at(-1)?.slice(-1) as [{ detail: string; message: string }];

        expect(dialogOptions.message).toContain("Amp");
        expect(dialogOptions.detail).toContain("Publisher (as listed in the registry): Ada Lovelace, Grace Hopper");
        expect(core.acpInstallPrune).toHaveBeenCalledWith("amp-acp");
        expect(dialogOptions.detail).toContain("0.10.0");
        expect(dialogOptions.detail).toMatch(DOWNLOAD_LINE);
        expect(JSON.parse(String(core.acpInstall.mock.calls[0]?.[0]))).toMatchObject({ key: "amp-acp", sha256: SHA, version: "0.10.0" });
    });

    it("have the window read the cleanup card again after an install and after a new approval", async () => {
        const worktree = { branch: "neore/0a1b2c3d", containerDev: "1", containerIno: "2", createdAt: 1, folderId: "f1", id: "0a1b2c3d", path: "/code/repo.neore-worktrees/0a1b2c3d", threadId: "t1" };
        const viewWith = (consents: object[]): string => JSON.stringify({ agents: [], consents, envNames: [], worktrees: [worktree] });
        const approved = viewWith([{ agentKey: "amp-acp", folderId: "f1", folderLabel: "repo", folderPath: "/code/repo" }]);
        const card = (): unknown => invoke(LOCAL_CHANNEL.acpWorktreeCleanup, localEvent());

        core.status.mockReturnValue(JSON.stringify({ accountLabel: null, deviceId: "desk-1", platform: "macos" }));
        registryFetch.mockImplementation(async (input: URL | string) => {
            if (String(input) === REGISTRY_URL) {
                return registryBody();
            }

            return String(input).endsWith("hosts/worktree-state") ? Response.json({ answers: [{ id: worktree.id, state: "unknown" }] }) : new Response("archive bytes");
        });
        await Promise.all(startCleanups);
        core.acpView.mockReturnValue(approved);
        await invoke(LOCAL_CHANNEL.acpWorktreeRunCleanup, localEvent(), Date.UTC(2027, 0, 5));
        expect(card()).toMatchObject({ unlinked: [{ id: worktree.id }] });

        await invoke(LOCAL_CHANNEL.acpRegistrySearch, localEvent(), "");
        core.acpView.mockReturnValue(viewWith([]));
        deviceWindow().webContents.send.mockClear();
        await invoke(LOCAL_CHANNEL.acpRegistryInstall, localEvent(), "amp-acp", "0.10.0");

        expect(deviceWindow().webContents.send).toHaveBeenCalledWith(LOCAL_EVENT.acp, undefined);
        expect(card()).toMatchObject({ unlinked: [] });

        core.acpUpdate.mockImplementationOnce(() => {
            core.acpView.mockReturnValue(approved);

            return approved;
        });
        deviceWindow().webContents.send.mockClear();
        await invoke(LOCAL_CHANNEL.acpUpdate, localEvent(), { agentKey: "amp-acp", folder: "/code/repo", op: "grant" });

        expect(deviceWindow().webContents.send).toHaveBeenCalledWith(LOCAL_EVENT.acp, undefined);
        expect(card()).toMatchObject({ unlinked: [{ id: worktree.id }] });
    });

    it("install nothing on a no, for a version the registry does not list, or before a search", async () => {
        await expect(invoke(LOCAL_CHANNEL.acpRegistryInstall, localEvent(), "amp-acp", "0.10.0")).rejects.toThrow("Search the registry again");

        await invoke(LOCAL_CHANNEL.acpRegistrySearch, localEvent(), "");
        await expect(invoke(LOCAL_CHANNEL.acpRegistryInstall, localEvent(), "amp-acp", "6.6.6")).rejects.toThrow("Search again");

        vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ checkboxChecked: false, response: 0 });
        await expect(invoke(LOCAL_CHANNEL.acpRegistryInstall, localEvent(), "amp-acp", "0.10.0")).resolves.toBeNull();

        expect(core.acpInstallStage).not.toHaveBeenCalled();
        expect(core.acpInstall).not.toHaveBeenCalled();
        expect(core.acpInstallPrune).not.toHaveBeenCalled();
        expect(registryFetch).toHaveBeenCalledTimes(1);
    });

    it("check the shape of what the window sends", async () => {
        await expect(invoke(LOCAL_CHANNEL.acpRegistryInstall, localEvent(), "", "1.0.0")).rejects.toThrow("device: agent is invalid");
        await expect(invoke(LOCAL_CHANNEL.acpRegistryInstall, localEvent(), "amp-acp", 1)).rejects.toThrow("device: version is invalid");
        expect(() => invoke(LOCAL_CHANNEL.acpRegistrySearch, localEvent(), "x".repeat(101))).toThrow("device: search is invalid");
    });
});

describe("the page's question about the files of an open thread", () => {
    const request = (overrides: Record<string, unknown> = {}): Record<string, unknown> => {
        return { op: "read", rel: "src/a.ts", ticket: { payload: "{}", signature: "s".repeat(64) }, ...overrides };
    };

    it("is refused to another origin, and its last-viewed channel to everyone but the device window", () => {
        expect(() => invoke(DEVICE_CHANNEL.hostFiles, foreignEvent(), request())).toThrow("untrusted sender");
        expect(() => invoke(LOCAL_CHANNEL.hostFilesLast, siteEvent())).toThrow("not the device window");
        expect(core.folderFilesCheck).not.toHaveBeenCalled();
        expect(core.folderFiles).not.toHaveBeenCalled();
    });

    it("refuses a request that names more than a ticket, an operation and a relative path, before the core sees it", async () => {
        const bad = [
            request({ folderPath: "/etc" }),
            request({ root: "/" }),
            request({ op: "write" }),
            request({ ticket: { extra: 1, payload: "{}", signature: "s" } }),
            request({ rel: "x".repeat(1025) }),
            request({ limit: 5000 }),
            "read",
        ];

        await Promise.all(bad.map(async (call) => await expect(invoke(DEVICE_CHANNEL.hostFiles, siteEvent(), call)).rejects.toThrow("device: files")));

        expect(core.folderFilesCheck).not.toHaveBeenCalled();
    });

    it("asks the person once, names the folder in the question, and gives the page the bytes and the description", async () => {
        vi.mocked(dialog.showMessageBox).mockClear();

        const reply = (await invoke(DEVICE_CHANNEL.hostFiles, siteEvent(), request())) as { bytes: Uint8Array; meta: { kind: string } };

        expect(vi.mocked(dialog.showMessageBox).mock.calls.at(-1)?.slice(-1)[0]).toMatchObject({
            buttons: ["Cancel", "Allow for this session"],
            cancelId: 0,
            defaultId: 0,
            message: expect.stringContaining("neore"),
        });
        expect(reply.meta.kind).toBe("text");
        expect([...reply.bytes]).toStrictEqual([104, 105]);
        expect(core.folderFiles).toHaveBeenCalledWith("{}", "s".repeat(64), JSON.stringify({ op: "read", rel: "src/a.ts" }));

        // A whole file for a copy goes the same way.
        await invoke(DEVICE_CHANNEL.hostFiles, siteEvent(), request({ op: "save" }));
        expect(core.folderFiles).toHaveBeenLastCalledWith("{}", "s".repeat(64), JSON.stringify({ op: "save", rel: "src/a.ts" }));

        // And the device window can see when the page last looked.
        await invoke(DEVICE_CHANNEL.openSettings, siteEvent());
        const last = invoke(LOCAL_CHANNEL.hostFilesLast, localEvent()) as Record<string, number>;

        expect(Object.keys(last)).toStrictEqual(["f1"]);
    });
});

describe("the copies kept for file checkpoints", () => {
    const stores = (): string => path.join(fake.userData, "checkpoints");
    const make = (...names: string[]): void => {
        for (const name of names) {
            mkdirSync(path.join(stores(), name), { recursive: true });
            writeFileSync(path.join(stores(), name, "index.json"), "{}");
        }
    };
    const left = (): string[] => readdirSync(stores()).toSorted((first, second) => first.localeCompare(second));

    it("is deleted only from the device window, for the folder named by id and its worktrees, and no other folder", async () => {
        make("0123456789abcdef", "0123456789abcdef-0a1b2c3d", "fedcba9876543210");
        await invoke(DEVICE_CHANNEL.openSettings, siteEvent());

        expect(() => invoke(LOCAL_CHANNEL.checkpointsDelete, siteEvent(), "0123456789abcdef")).toThrow("not the device window");
        expect(left()).toHaveLength(3);

        expect(await invoke(LOCAL_CHANNEL.checkpointsDelete, localEvent(), "0123456789abcdef")).toBe(2);
        expect(left()).toStrictEqual(["fedcba9876543210"]);
    });

    it("is deleted when the folder is no longer approved and, for every folder, on an unpair", async () => {
        make("0123456789abcdef", "fedcba9876543210");
        await invoke(DEVICE_CHANNEL.openSettings, siteEvent());

        const consent = (folderId: string) => {
            return { agentKey: "alpha", folderId, folderLabel: folderId, folderPath: `/${folderId}` };
        };

        // Removing one approval leaves the other folder's copies.
        core.acpView.mockReturnValue(JSON.stringify({ agents: [], consents: [consent("0123456789abcdef"), consent("fedcba9876543210")], envNames: [] }));
        core.acpUpdate.mockReturnValueOnce(JSON.stringify({ agents: [], consents: [{ agentKey: "alpha", folderId: "fedcba9876543210", folderLabel: "b", folderPath: "/b" }], envNames: [] }));
        await invoke(LOCAL_CHANNEL.acpUpdate, localEvent(), { agentKey: "alpha", folderId: "0123456789abcdef", op: "revoke" });
        expect(left()).toStrictEqual(["fedcba9876543210"]);

        // An unpair keeps the approvals in the core, and the copies of every folder go all the same.
        core.acpView.mockReturnValueOnce(JSON.stringify({ agents: [], consents: [{ agentKey: "alpha", folderId: "fedcba9876543210", folderLabel: "b", folderPath: "/b" }], envNames: [] }));
        await invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { unpair: true });
        expect(left()).toStrictEqual([]);
    });

    it("stays for a folder that an agent's update left without an approval, when another folder is approved first", async () => {
        make("0123456789abcdef", "fedcba9876543210");
        await invoke(DEVICE_CHANNEL.openSettings, siteEvent());

        core.acpUpdate.mockReturnValueOnce(JSON.stringify({ agents: [], consents: [{ agentKey: "alpha", folderId: "fedcba9876543210", folderLabel: "b", folderPath: "/b" }], envNames: [] }));
        await invoke(LOCAL_CHANNEL.acpUpdate, localEvent(), { args: [], command: "/bin/alpha", key: "alpha", label: "Alpha", op: "saveAgent" });
        expect(left()).toStrictEqual(["0123456789abcdef", "fedcba9876543210"]);
    });

    it("goes on a removed agent only for a folder that had an approval or a worktree before and has neither now", async () => {
        const approved = "0123456789abcdef";
        const waiting = "fedcba9876543210";
        const never = "aaaaaaaaaaaaaaaa";
        const withdrawn = "bbbbbbbbbbbbbbbb";
        const pruned = "cccccccccccccccc";
        const held = "dddddddddddddddd";

        make(approved, `${approved}-0a1b2c3d`, waiting, `${waiting}-0a1b2c3d`, never, withdrawn, pruned, `${pruned}-0a1b2c3d`, held, `${held}-0a1b2c3d`);
        await invoke(DEVICE_CHANNEL.openSettings, siteEvent());

        const consent = (folderId: string) => {
            return { agentKey: "beta", folderId, folderLabel: folderId, folderPath: `/${folderId}` };
        };
        const worktree = (folderId: string) => {
            return { branch: "b", containerDev: "1", containerIno: "2", createdAt: 1, folderId, id: "0a1b2c3d" };
        };

        // `waiting` lost its approval to an agent's update earlier and only has its worktree; `pruned` loses that worktree with the agent; `held` is
        // approved for the removed agent and waits for another one after it: the core keeps its worktrees.
        core.acpView.mockReturnValue(
            JSON.stringify({ agents: [], consents: [consent(approved), consent(withdrawn), consent(held)], envNames: [], worktrees: [worktree(waiting), worktree(pruned), worktree(held)] }),
        );
        core.acpUpdate.mockReturnValueOnce(JSON.stringify({ agents: [], consents: [consent(approved)], envNames: [], worktrees: [worktree(waiting), worktree(held)] }));
        await invoke(LOCAL_CHANNEL.acpUpdate, localEvent(), { key: "alpha", op: "removeAgent" });

        expect(left()).toStrictEqual([approved, `${approved}-0a1b2c3d`, never, waiting, `${waiting}-0a1b2c3d`, held, `${held}-0a1b2c3d`].toSorted((first, second) => first.localeCompare(second)));
    });

    it("are not looked after by an app that quit while it was still starting", async () => {
        await Promise.all(startCleanups);

        const start = vi.spyOn(Checkpoints.prototype, "start");

        registerDeviceIpc(options);
        await Promise.all(startCleanups);
        expect(start).toHaveBeenCalledOnce();

        registerDeviceIpc(options);
        emitApp("will-quit");
        await Promise.all(startCleanups);
        expect(start).toHaveBeenCalledOnce();
        start.mockRestore();
    });

    // A folder that cannot be listed is not an empty one: root can read anything, so there is nothing to refuse.
    describe.skipIf(process.getuid?.() === 0)("when the copies cannot be listed", () => {
        afterEach(() => {
            chmodSync(stores(), 0o700);
        });

        it("says so on Delete checkpoints, instead of reporting that there was nothing to delete", async () => {
            make("0123456789abcdef");
            await invoke(DEVICE_CHANNEL.openSettings, siteEvent());
            chmodSync(stores(), 0o000);

            await expect(invoke(LOCAL_CHANNEL.checkpointsDelete, localEvent(), "0123456789abcdef") as Promise<unknown>).rejects.toMatchObject({ code: "EACCES" });
        });

        it("says so on an unpair that could not delete them, though the unpair itself is done", async () => {
            make("0123456789abcdef");
            await invoke(DEVICE_CHANNEL.openSettings, siteEvent());
            chmodSync(stores(), 0o000);

            await expect(invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { unpair: true }) as Promise<unknown>).rejects.toThrow("Delete checkpoints");
            expect(core.settingsUpdate).toHaveBeenCalled();
        });
    });

    it("takes an id and never a path", async () => {
        make("0123456789abcdef");
        await invoke(DEVICE_CHANNEL.openSettings, siteEvent());

        const bad = ["../checkpoints", "/etc", "0123456789abcdef/..", 7, undefined];

        await Promise.all(bad.map(async (id) => await expect(invoke(LOCAL_CHANNEL.checkpointsDelete, localEvent(), id) as Promise<unknown>).rejects.toThrow("folder is invalid")));

        expect(left()).toStrictEqual(["0123456789abcdef"]);
    });
});

const INVALID = /invalid/u;

describe("a restore the app stopped in", () => {
    const FOLDER = "0123456789abcdef";
    const RESTORE = "aaaaaaaaaaaaaaaa";
    const stopped = (): void => {
        const store = path.join(fake.userData, "checkpoints", FOLDER);

        mkdirSync(store, { recursive: true });
        writeFileSync(
            path.join(store, `restore-${RESTORE}.json`),
            JSON.stringify({ checkpointId: `ckpt_${"a".repeat(40)}`, id: RESTORE, ops: [], preRestore: "", startedAt: 1, state: "applying" }),
        );
    };
    const approved = (switchOn: boolean): void => {
        core.acpView.mockReturnValue(
            JSON.stringify({
                agents: [],
                consents: [{ agentKey: "alpha", folderId: FOLDER, folderLabel: "neore", folderPath: "/work" }],
                envNames: [],
                ...(switchOn && { folderFeatures: { [FOLDER]: { checkpoints: true, worktrees: false } } }),
            }),
        );
    };

    it("is listed, by folder id, only to the device window, and not at all when nothing stopped", async () => {
        approved(true);
        await invoke(DEVICE_CHANNEL.openSettings, siteEvent());

        expect(() => invoke(LOCAL_CHANNEL.checkpointsInterrupted, siteEvent())).toThrow("not the device window");
        expect(await invoke(LOCAL_CHANNEL.checkpointsInterrupted, localEvent())).toEqual({});

        stopped();

        expect(await invoke(LOCAL_CHANNEL.checkpointsInterrupted, localEvent())).toEqual({ [FOLDER]: [{ restoreId: RESTORE, undoable: true }] });
    });

    it("is finished or undone only from the device window, on ids and one of two words, never a path", async () => {
        approved(true);
        stopped();
        await invoke(DEVICE_CHANNEL.openSettings, siteEvent());
        vi.mocked(dialog.showMessageBox).mockClear();

        expect(() => invoke(LOCAL_CHANNEL.checkpointsResume, siteEvent(), { action: "finish", folderId: FOLDER, restoreId: RESTORE })).toThrow("not the device window");

        const bad = [
            undefined,
            "finish",
            { action: "delete", folderId: FOLDER, restoreId: RESTORE },
            { action: "finish", folderId: "/home/me/repo", restoreId: RESTORE },
            { action: "finish", folderId: FOLDER, restoreId: "../../etc" },
            { action: "finish", folderId: FOLDER, restoreId: RESTORE, worktreeId: "../x" },
        ];

        await Promise.all(bad.map(async (request) => await expect(invoke(LOCAL_CHANNEL.checkpointsResume, localEvent(), request) as Promise<unknown>).rejects.toThrow(INVALID)));
        expect(dialog.showMessageBox).not.toHaveBeenCalled();
    });

    it("asks in a native dialog with Cancel the default, and does nothing when it is cancelled", async () => {
        approved(true);
        stopped();
        await invoke(DEVICE_CHANNEL.openSettings, siteEvent());
        vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ checkboxChecked: false, response: 0 });

        await expect(invoke(LOCAL_CHANNEL.checkpointsResume, localEvent(), { action: "undo", folderId: FOLDER, restoreId: RESTORE })).resolves.toEqual({
            message: "Cancelled.",
            status: "refused",
        });

        const [shown] = vi.mocked(dialog.showMessageBox).mock.calls.at(-1)?.slice(-1) as [{ buttons: string[]; cancelId: number; defaultId: number; detail: string; message: string }];

        expect(shown.buttons).toEqual(["Cancel", "Undo restore"]);
        expect(shown.buttons[shown.defaultId]).toBe("Cancel");
        expect(shown.cancelId).toBe(0);
        expect(shown.message).toContain("neore");
        expect(shown.detail).toContain("cannot be stopped or taken back half-way");
        // Still listed: the row stays as it was.
        expect(await invoke(LOCAL_CHANNEL.checkpointsInterrupted, localEvent())).toEqual({ [FOLDER]: [{ restoreId: RESTORE, undoable: true }] });
    });

    it("finishes it after Finish restore is chosen, answers with a fixed sentence and no path, and the folder is no longer listed", async () => {
        approved(true);
        stopped();
        await invoke(DEVICE_CHANNEL.openSettings, siteEvent());
        vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ checkboxChecked: false, response: 1 });

        const outcome = (await invoke(LOCAL_CHANNEL.checkpointsResume, localEvent(), { action: "finish", folderId: FOLDER, restoreId: RESTORE })) as { message: string; status: string };

        expect(outcome).toEqual({ message: "Restore finished: 0 files put back, 0 files left as they are.", status: "done" });
        expect(JSON.stringify(outcome)).not.toContain(fake.userData);
        expect(await invoke(LOCAL_CHANNEL.checkpointsInterrupted, localEvent())).toEqual({});
    });

    it("is refused, without a question, while the folder's checkpoints are off", async () => {
        approved(false);
        stopped();
        await invoke(DEVICE_CHANNEL.openSettings, siteEvent());
        vi.mocked(dialog.showMessageBox).mockClear();

        await expect(invoke(LOCAL_CHANNEL.checkpointsResume, localEvent(), { action: "finish", folderId: FOLDER, restoreId: RESTORE })).resolves.toEqual({
            message: "Turn on checkpoints for this folder first.",
            status: "refused",
        });
        expect(dialog.showMessageBox).not.toHaveBeenCalled();
    });
});

describe("the page's question about other agents' MCP servers", () => {
    const ask = (event: IpcEvent): Promise<unknown> => invoke(DEVICE_CHANNEL.mcpImport, event, { scope: "user", tools: ["cursor"] }) as Promise<unknown>;
    const reviewOpen = async (): Promise<{ files: { rows: { id: string }[] }[]; reviewId: string }> => {
        let view: unknown = null;

        await vi.waitFor(() => {
            view = invoke(LOCAL_CHANNEL.mcpImportCurrent, localEvent());
            expect(view).not.toBeNull();
        });

        return view as { files: { rows: { id: string }[] }[]; reviewId: string };
    };

    it("is refused to another origin, and its review channels to everyone but the device window", async () => {
        expect(() => ask(foreignEvent())).toThrow("untrusted sender");
        expect(() => invoke(LOCAL_CHANNEL.mcpImportCurrent, siteEvent())).toThrow("not the device window");
        expect(() => invoke(LOCAL_CHANNEL.mcpImportSend, siteEvent(), "r", ["0:0"])).toThrow("not the device window");
        expect(() => invoke(LOCAL_CHANNEL.mcpImportCancel, foreignEvent(), "r")).toThrow("not the device window");
        expect(core.mcpImportPlan).not.toHaveBeenCalled();
    });

    it("opens the device window on the review, and gives the page only the rows ticked there", async () => {
        const answer = ask(siteEvent());
        const view = await reviewOpen();

        expect(view.files[0]?.rows.map((row) => row.id)).toStrictEqual(["0:0", "0:1"]);
        expect(deviceWindow().webContents.send).toHaveBeenCalledWith(LOCAL_EVENT.mcpImport, undefined);

        invoke(LOCAL_CHANNEL.mcpImportSend, localEvent(), view.reviewId, ["0:1"]);

        await expect(answer).resolves.toStrictEqual([{ name: "beta", protocol: "sse", url: "https://beta.example/mcp" }]);
        expect(JSON.stringify(view)).not.toContain("Authorization");
    });

    it("gives the page nothing when the dialog is cancelled, and reads no file", async () => {
        vi.mocked(dialog.showMessageBox).mockResolvedValueOnce({ checkboxChecked: false, response: 0 });

        await expect(ask(siteEvent())).resolves.toStrictEqual([]);
        expect(core.mcpImportRun).not.toHaveBeenCalled();
        expect(core.mcpImportDiscard).toHaveBeenCalledWith(1);
    });

    it("gives the page nothing when the device window is closed on the review", async () => {
        const answer = ask(siteEvent());

        await reviewOpen();
        deviceWindow().close();

        await expect(answer).resolves.toStrictEqual([]);
    });

    it("ends the review when the page that asked is destroyed, and the next page may ask again", async () => {
        const answer = ask(siteEvent());

        await reviewOpen();
        siteContents.destroy();

        await expect(answer).resolves.toStrictEqual([]);
        expect(invoke(LOCAL_CHANNEL.mcpImportCurrent, localEvent())).toBeNull();

        siteContents = siteWebContents("https://neore.example/chat");

        const again = ask(siteEvent());
        const second = await reviewOpen();

        invoke(LOCAL_CHANNEL.mcpImportCancel, localEvent(), second.reviewId);
        await expect(again).resolves.toStrictEqual([]);
    });
});

describe("command servers of other agents' user-level files", () => {
    const START = LOCAL_CHANNEL.mcpCommandsStart;

    beforeEach(() => {
        invoke(DEVICE_CHANNEL.openSettings, siteEvent());
    });

    it("answer the device window alone", async () => {
        for (const event of [siteEvent(), foreignEvent()]) {
            expect(() => invoke(START, event)).toThrow("not the device window");
            expect(() => invoke(LOCAL_CHANNEL.mcpCommandsCurrent, event)).toThrow("not the device window");
            expect(() => invoke(LOCAL_CHANNEL.mcpCommandsAdd, event, "r", ["0:0"])).toThrow("not the device window");
            expect(() => invoke(LOCAL_CHANNEL.mcpCommandsCancel, event, "r")).toThrow("not the device window");
        }

        expect(core.mcpCommandsPlan).not.toHaveBeenCalled();
        expect(core.mcpCommandsAdd).not.toHaveBeenCalled();
    });

    it("are reached without the page's switch, name the files in a question, and add only what the person confirmed", async () => {
        vi.mocked(core.mcpImportAllowed).mockReturnValue(false);
        vi.mocked(dialog.showMessageBox).mockClear();

        const view = (await invoke(START, localEvent())) as { files: { rows: { id: string; line: string | null }[] }[]; reviewId: string };

        expect(vi.mocked(dialog.showMessageBox).mock.calls.at(-1)?.slice(-1)[0]).toMatchObject({ cancelId: 0, defaultId: 0, detail: "  /home/me/.cursor/mcp.json" });
        expect(core.mcpCommandsPlan).toHaveBeenCalledWith(["claude", "cursor", "gemini", "windsurf"]);
        expect(view.files[0]?.rows).toMatchObject([{ id: "0:0", line: "/usr/bin/tool --serve" }]);

        await expect(invoke(LOCAL_CHANNEL.mcpCommandsAdd, localEvent(), view.reviewId, ["0:0"])).resolves.toStrictEqual({ added: ["tool"], declined: 0, skipped: [] });
        expect(vi.mocked(dialog.showMessageBox).mock.calls.at(-1)?.slice(-1)[0]).toMatchObject({ detail: expect.stringContaining("/usr/bin/tool --serve"), message: "Add “tool” as a local server?" });
        expect(core.mcpCommandsAdd).toHaveBeenCalledWith(3, ["0:0"]);
        expect(invoke(LOCAL_CHANNEL.mcpCommandsCurrent, localEvent())).toBeNull();
    });

    it("drop the review when the window closes", async () => {
        await invoke(START, localEvent());
        deviceWindow().close();
        expect(core.mcpCommandsDiscard).toHaveBeenLastCalledWith(3);
    });

    it("check the shape of what the window sends", async () => {
        expect(() => invoke(LOCAL_CHANNEL.mcpCommandsAdd, localEvent(), "r", "0:0")).toThrow("device: ticked rows are invalid");
        expect(() => invoke(LOCAL_CHANNEL.mcpCommandsCancel, localEvent(), 7)).toThrow("device: review is invalid");
    });
});

describe("the setup script of a start's worktree", () => {
    const SCRIPT = "sleep 30\n";
    const FOLDER_PATH = "/code/repo";
    let script: ReturnType<typeof stubProcess>;
    let checkout = "";

    afterEach(() => {
        vi.restoreAllMocks();
    });

    /** An approved script in the checkout the next start makes; the agent's own plan fails, so only whether it is asked for is seen. */
    const arrange = (hold: boolean): void => {
        checkout = path.join(fake.userData, "checkout");
        mkdirSync(path.join(checkout, ".neore"), { recursive: true });
        writeFileSync(path.join(checkout, ".neore", "setup"), SCRIPT);
        writeFileSync(
            path.join(fake.userData, "acp-setup-approvals.json"),
            JSON.stringify({ approvals: { [FOLDER_PATH]: { hash: createHash("sha256").update(SCRIPT).digest("hex"), hold } }, version: 1 }),
        );
        script = stubProcess();
        // A start called off before its checkout leaves the answer meant for it.
        vi.mocked(startFolderOf).mockReset();
        spawnAgent.mockReset();
        spawnAgent.mockImplementation(script.spawn);
        core.acpSpawnPlanAsync.mockImplementation(() => {
            throw new Error("that folder is not allowed");
        });
        core.status.mockReturnValue(JSON.stringify({ accountLabel: null, deviceId: "desk-1", platform: "macos" }));
    };

    const command = (sessionId: string) => {
        return {
            agentKey: "claude",
            agentLabel: "Claude",
            folderId: "f1",
            folderLabel: "repo",
            folderPath: FOLDER_PATH,
            kind: "start",
            sessionId,
            threadId: "t1",
            worktree: { id: "0a1b2c3d" },
        };
    };

    const preparedCall = (callId: string, delivered: object, server: string | null = null): string =>
        JSON.stringify({ callId, command: delivered, deviceId: server === null ? "desk-1" : "srv-1", expiresAt: Date.now() + 60_000, guidanceEpoch: 0, refusal: null, server });

    const deliver = async (callId: string, delivered: object, server: string | null = null): Promise<void> => {
        core.acpPrepare.mockReturnValue(preparedCall(callId, delivered, server));
        // The thread the call was made for, as the backend signs it into the envelope.
        const envelope = JSON.stringify({ callId, threadId: "t1", tool: `acp_${(delivered as { kind: string }).kind}` });

        await invoke(DEVICE_CHANNEL.execute, siteEvent(), { envelope, signature: ACP_SIGNATURE });
    };

    /** A start that makes the checkout, up to where its script runs. */
    const startWithCheckout = async (sessionId: string): Promise<void> => {
        vi.mocked(startFolderOf).mockImplementationOnce(async (_start, _core, dependencies) => {
            dependencies?.onNewCheckout?.();

            return checkout;
        });
        await deliver(`call-${sessionId}`, command(sessionId));
        await vi.waitFor(() => expect(script.spawn).toHaveBeenCalledOnce());
    };

    const pairServer = (): void => {
        core.settingsGet.mockReturnValue(
            JSON.stringify({
                hosts: [
                    {
                        acpAgents: [{ args: [], command: "/opt/agent", envNames: [], install: null, key: "claude", label: "Claude" }],
                        acpConsents: [{ agentKey: "claude", folderId: "f1", folderLabel: "repo", folderPath: FOLDER_PATH }],
                        deviceId: "srv-1",
                        name: "build-box",
                    },
                ],
                paired: true,
                roots: [],
            }),
        );
    };

    const agentAskedFor = (): number => core.acpSpawnPlanAsync.mock.calls.length;

    /** Whether the receipt log still holds a call's message: a held one stays in it, with its envelope, until it is sent or dropped. */
    const isStillHeld = (callId: string): boolean => {
        const { receipts } = JSON.parse(readFileSync(path.join(fake.userData, "acp-host-receipts.json"), "utf8")) as { receipts: unknown[][] };

        return receipts.some((entry) => entry[0] === callId && entry.length > 3);
    };

    /** Resolves once a requested start has given up, which it logs. */
    const startGivenUp = async (log: ReturnType<typeof vi.spyOn>): Promise<void> => {
        await vi.waitFor(() => expect(log).toHaveBeenCalledWith("[neore-desktop] a requested coding agent did not start:", expect.anything()));
    };

    /** The checkout of the next start stays unmade until the returned function is called. */
    const slowCheckout = (): (() => void) => {
        let made: () => void = () => {};
        // Made here, so it also counts when the start gets to its checkout only later.
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
        const until = new Promise<void>((resolve) => {
            made = resolve;
        });

        vi.mocked(startFolderOf).mockImplementationOnce(async (_start, _core, dependencies) => {
            await until;
            dependencies?.onNewCheckout?.();

            return checkout;
        });

        return () => made();
    };

    /** The checkout holds no setup script and the next agent asked for is the fake one: what it is given as a prompt is `prompts()`. */
    const openableAgent = async () => {
        const scratch = new Scratch();
        const actual = await vi.importActual<typeof import("../acp/process")>("../acp/process");

        rmSync(path.join(checkout, ".neore"), { recursive: true });
        core.acpView.mockReturnValue(
            JSON.stringify({ agents: [], consents: [{ agentKey: "claude", folderId: "f1", folderLabel: "repo", folderPath: FOLDER_PATH }], envNames: [] }),
        );
        core.acpSpawnPlanAsync.mockImplementation(async () => JSON.stringify(scratch.plan({}, scratch.work)));
        spawnAgent.mockImplementation((plan, key) => actual.spawnAgent(plan, key));

        return { prompts: (): string[] => scratch.log().flatMap((entry) => (entry.prompt === undefined ? [] : [entry.prompt])), scratch };
    };

    const sendTo = (turnId: string, text: string) => {
        return { kind: "send", sessionId: "s1", text, turnId };
    };

    const stopOfFirst = { kind: "cancel", sessionId: "s1", turnId: "turn-1" };

    it.each([
        ["a message sent after it", [["call-stop", stopOfFirst], ["call-later", sendTo("turn-2", "second")]] as const],
        ["a Stop that arrives after the message sent after it", [["call-later", sendTo("turn-2", "second")], ["call-stop", stopOfFirst]] as const],
    ])("starts the agent while the worktree is being made for %s", async (_name, calls) => {
        arrange(false);

        const { prompts, scratch } = await openableAgent();
        const checkedOut = slowCheckout();

        try {
            await deliver("call-s1", command("s1"));
            await deliver("call-first", sendTo("turn-1", "first"));

            for (const [callId, delivered] of calls) {
                // eslint-disable-next-line no-await-in-loop -- delivered in this order
                await deliver(callId, delivered);
            }

            checkedOut();

            await vi.waitFor(() => expect(prompts()).toEqual(["second"]), { timeout: 8000 });
        } finally {
            scratch.dispose();
        }
    });

    const START_FIRST = ["call-s1", command("s1")] as const;
    const SEND_FIRST = ["call-first", sendTo("turn-1", "first")] as const;
    const STOP_FIRST = ["call-stop", stopOfFirst] as const;

    it.each([
        ["the message it stops", [START_FIRST, SEND_FIRST, STOP_FIRST]],
        ["its start, ahead of the message it stops", [START_FIRST, STOP_FIRST, SEND_FIRST]],
        ["nothing, ahead of its start and the message it stops", [STOP_FIRST, START_FIRST, SEND_FIRST]],
        ["nothing, ahead of the message it stops and then its start", [STOP_FIRST, SEND_FIRST, START_FIRST]],
    ])("starts no agent for a Stop, with no later message, that is delivered after %s", async (_name, calls) => {
        arrange(false);

        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        const checkedOut = slowCheckout();

        for (const [callId, delivered] of calls) {
            // eslint-disable-next-line no-await-in-loop -- delivered in this order
            await deliver(callId, delivered);
        }

        checkedOut();

        await vi.waitFor(() => expect(givenUpFor(log)).toEqual([CALLED_OFF]));
        expect(agentAskedFor()).toBe(0);
    });

    it.each([
        ["starts no agent for a Stop with no message after it", []],
        ["starts the agent, from what is here, for a message sent after the Stop", ["second"]],
    ])("ends the fetch before a worktree, and %s", async (_name, later) => {
        arrange(false);

        const { prompts, scratch } = await openableAgent();
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        const checkedOut = slowCheckout();
        let ended: AbortSignal | undefined;

        vi.mocked(fetchBase).mockImplementationOnce(async (_request, _env, stop) => {
            ended = stop;

            return await new Promise(() => {});
        });

        try {
            await deliver(...START_FIRST);
            await deliver(...SEND_FIRST);
            await vi.waitFor(() => expect(ended).toBeDefined());
            await deliver(...STOP_FIRST);
            await vi.waitFor(() => expect(startFolderOf).toHaveBeenCalledOnce());
            expect(ended?.aborted).toBe(true);
            expect(vi.mocked(startFolderOf).mock.lastCall?.[2]).toMatchObject({ baseFetch: { reason: "stopped" } });

            for (const text of later) {
                // eslint-disable-next-line no-await-in-loop -- one message at most
                await deliver("call-later", sendTo("turn-2", text));
            }

            checkedOut();

            if (later.length === 0) {
                await vi.waitFor(() => expect(givenUpFor(log)).toEqual([CALLED_OFF]));
            } else {
                await vi.waitFor(() => expect(prompts()).toEqual(later), { timeout: 8000 });
            }
        } finally {
            scratch.dispose();
        }
    });

    it("makes no checkout when the pairing went during the fetch before it", async () => {
        arrange(false);

        const log = vi.spyOn(console, "error").mockImplementation(() => {});

        vi.mocked(fetchBase).mockImplementationOnce(async () => {
            core.pairingEpoch.mockReturnValue(1);

            return undefined;
        });
        await deliver(...START_FIRST);
        await vi.waitFor(() => expect(givenUpFor(log)).toEqual([CALLED_OFF]));
        expect(startFolderOf).not.toHaveBeenCalled();
    });

    it("ends a fetch that is under way when the person turns it off for the folder", async () => {
        arrange(false);
        invoke(DEVICE_CHANNEL.openSettings, siteEvent());

        const view = {
            agents: [],
            consents: [{ agentKey: "claude", folderId: "f1", folderLabel: "repo", folderPath: FOLDER_PATH }],
            envNames: [],
            folderFeatures: { f1: { worktrees: true } },
        };
        let ended: AbortSignal | undefined;

        core.acpView.mockReturnValue(JSON.stringify(view));
        vi.mocked(fetchBase).mockImplementationOnce(async (_request, _env, stop) => {
            ended = stop;

            return await new Promise(() => {});
        });
        await deliver(...START_FIRST);
        await vi.waitFor(() => expect(ended?.aborted).toBe(false));

        core.settingsUpdate.mockReturnValue(JSON.stringify({ acpContext: false, hosts: [], paired: true, roots: [] }));
        core.acpView.mockReturnValue(JSON.stringify({ ...view, startFromLocal: ["f1"] }));
        await invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { folderFeatures: { folderId: "f1", startFromLocal: true } });
        expect(ended?.aborted).toBe(true);
    });

    it("clears what an earlier run of the app was downloading when the app starts", async () => {
        const left = ["handoff", "worktree-fetch"].map((name) => path.join(fake.userData, name, "handoff-left"));

        for (const folder of left) {
            mkdirSync(folder, { recursive: true });
            utimesSync(folder, new Date(0), new Date(0));
        }

        fake.handlers.clear();
        registerDeviceIpc(options);
        await vi.waitFor(() => expect(left.filter((folder) => existsSync(folder))).toEqual([]));
    });

    it("hands what was fetched to the start", async () => {
        arrange(false);

        const fetched = { branch: "main", commit: "a".repeat(40) };

        vi.mocked(fetchBase).mockResolvedValueOnce(fetched);
        await startWithCheckout("s1");
        expect(vi.mocked(startFolderOf).mock.lastCall?.[2]).toMatchObject({ baseFetch: fetched });
    });

    it("starts the thread's next session for its message when a Stop of the one before arrives late", async () => {
        arrange(false);

        const { prompts, scratch } = await openableAgent();
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        const checkedOut = slowCheckout();

        try {
            await deliver(...START_FIRST);
            await deliver(...SEND_FIRST);
            vi.mocked(startFolderOf).mockImplementationOnce(async () => checkout);
            await deliver("call-s2", command("s2"));
            await deliver("call-later", { ...sendTo("turn-2", "second"), sessionId: "s2" });
            await deliver(...STOP_FIRST);
            checkedOut();

            await vi.waitFor(() => expect(prompts()).toEqual(["second"]), { timeout: 8000 });
            expect(givenUpFor(log)).toEqual([CALLED_OFF]);
        } finally {
            scratch.dispose();
        }
    });

    it("delivers a message that waited just under as long as a setup may hold a start", async () => {
        arrange(false);

        const { prompts, scratch } = await openableAgent();
        const checkedOut = slowCheckout();

        vi.useFakeTimers();

        try {
            await deliver("call-s1", command("s1"));
            await deliver("call-first", sendTo("turn-1", "go on"));
            await vi.advanceTimersByTimeAsync(SETUP_OPEN_WAIT_MS - 1000);
            // The agent is a real process, which the fake clock would leave behind.
            vi.useRealTimers();
            checkedOut();

            await vi.waitFor(() => expect(prompts()).toEqual(["go on"]), { timeout: 8000 });
        } finally {
            vi.useRealTimers();
            scratch.dispose();
        }
    });

    it("starts no agent for a chat stopped while it waits behind another chat's checkout", async () => {
        arrange(false);

        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        const checkedOut = slowCheckout();

        await deliver("call-s1", command("s1"));
        vi.mocked(startFolderOf).mockImplementationOnce(async () => checkout);
        await deliver("call-s2", { ...command("s2"), threadId: "t2", worktree: { id: "4e5f6071" } });
        await deliver("call-stop", { kind: "cancel", sessionId: "s2", turnId: "turn-1" });
        checkedOut();

        await vi.waitFor(() => expect(givenUpFor(log)).toHaveLength(2));
        // Only the chat that made the checkout reaches its agent, which this folder refuses.
        expect(givenUpFor(log)).toEqual(expect.arrayContaining([CALLED_OFF, "that folder is not allowed"]));
        expect(agentAskedFor()).toBe(1);
    });

    it.each([
        ["its own checkout", undefined],
        ["the thread's checkout, after a switch or `/clear`", command("s2")],
        ["another chat's checkout of the same repository", { ...command("s2"), threadId: "t2", worktree: { id: "4e5f6071" } }],
    ])("keeps the messages of a start that waits for %s, however long it takes", async (_name, waiting) => {
        arrange(false);

        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        const checkedOut = slowCheckout();

        vi.useFakeTimers();

        try {
            await deliver("call-s1", command("s1"));

            if (waiting !== undefined) {
                vi.mocked(startFolderOf).mockImplementationOnce(async () => checkout);
                await deliver("call-s2", waiting);
            }

            await deliver("call-send", { kind: "send", sessionId: waiting?.sessionId ?? "s1", text: "go on", turnId: "turn-1" });
            await vi.advanceTimersByTimeAsync(SETUP_OPEN_WAIT_MS - 1000);

            // Said as it is dropped; the receipt that shows it is only written later.
            expect(log).not.toHaveBeenCalledWith(expect.stringContaining("a held message was not sent"));

            // Waiting under the fake clock would use up the last second the message has.
            vi.useRealTimers();
            checkedOut();
            await vi.waitFor(() => expect(agentAskedFor()).toBe(waiting === undefined ? 1 : 2));
        } finally {
            vi.useRealTimers();
            }
    });

    /** Why each start that gave up did so, as logged. */
    const givenUpFor = (log: { mock: { calls: unknown[][] } }): unknown[] =>
        log.mock.calls.flatMap(([message, reason]) => message === "[neore-desktop] a requested coding agent did not start:" ? [reason] : []);

    const CALLED_OFF = "the start was stopped before the agent began";

    it("starts no agent for a start that waits behind the thread's checkout when a Stop names it", async () => {
        arrange(true);

        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        const checkedOut = slowCheckout();

        await deliver("call-s1", command("s1"));
        vi.mocked(startFolderOf).mockImplementationOnce(async () => checkout);
        await deliver("call-s2", command("s2"));
        await deliver("call-stop", { kind: "cancel", sessionId: "s2", turnId: "turn-1" });
        checkedOut();

        await vi.waitFor(() => expect(givenUpFor(log)).toHaveLength(2));
        expect(givenUpFor(log)).toEqual([CALLED_OFF, CALLED_OFF]);
        expect(agentAskedFor()).toBe(0);
    });

    it("starts no agent for any session of the thread when a Stop names the one that waits", async () => {
        arrange(true);

        const log = vi.spyOn(console, "error").mockImplementation(() => {});

        await startWithCheckout("s1");
        vi.mocked(startFolderOf).mockImplementationOnce(async () => checkout);
        await deliver("call-s2", command("s2"));
        await deliver("call-stop", { kind: "cancel", sessionId: "s2", turnId: "turn-1" });

        await vi.waitFor(() => expect(givenUpFor(log)).toHaveLength(2));
        // Both were called off, the one that waited too: neither reached its agent nor failed for another reason.
        expect(givenUpFor(log)).toEqual([CALLED_OFF, CALLED_OFF]);
        expect(agentAskedFor()).toBe(0);
    });

    it("goes on through a cancel that keeps the queued prompts, as a sub-agent's stopped run sends", async () => {
        arrange(true);
        await startWithCheckout("s1");

        await deliver("call-stop", { keepQueue: true, kind: "cancel", sessionId: "s1", turnId: "turn-1" });

        expect(script.child.killNow).not.toHaveBeenCalled();
        script.exit(0);
        await vi.waitFor(() => expect(agentAskedFor()).toBe(1));
    });

    it("is ended by a Stop of the thread's next session, which did not make the checkout", async () => {
        arrange(false);
        await startWithCheckout("s1");

        vi.mocked(startFolderOf).mockImplementationOnce(async () => checkout);
        await deliver("call-s2", command("s2"));
        expect(script.child.killNow).not.toHaveBeenCalled();

        await deliver("call-stop", { kind: "cancel", sessionId: "s2", turnId: "turn-1" });

        expect(script.child.killNow).toHaveBeenCalled();
    });

    /** What the core holds after an unpair: the next pairing epoch. */
    const unpair = async (): Promise<void> => {
        core.settingsUpdate.mockImplementation(() => {
            core.pairingEpoch.mockReturnValue(1);

            return JSON.stringify({ acpContext: false, hosts: [], paired: false, roots: [] });
        });

        await invoke(LOCAL_CHANNEL.settingsUpdate, localEvent(), { unpair: true });
    };

    it.each([
        ["a Stop", async () => await deliver("call-stop", { kind: "cancel", sessionId: "s1", turnId: "turn-1" })],
        ["an unpair", unpair],
    ])("starts no agent when %s comes while the agent is held for it", async (_name, overtake) => {
        arrange(true);
        invoke(DEVICE_CHANNEL.openSettings, siteEvent());

        const log = vi.spyOn(console, "error").mockImplementation(() => {});

        await startWithCheckout("s1");
        await overtake();

        expect(script.child.killNow).toHaveBeenCalled();
        await startGivenUp(log);
        expect(agentAskedFor()).toBe(0);
    });

    it("starts the held agent when only the account-guidance switch moved meanwhile", async () => {
        arrange(true);
        await startWithCheckout("s1");

        // The switch moves the epoch a call's guidance is judged by, not the pairing's.
        core.guidanceEpoch.mockReturnValue(7);
        script.exit(0);

        await vi.waitFor(() => expect(agentAskedFor()).toBe(1));
    });

    it.each([
        ["its worktree was being made", true],
        ["the worktree it already had was being found", false],
    ])("does not run for a start whose pairing went while %s", async (_name, isNewCheckout) => {
        arrange(false);
        vi.mocked(startFolderOf).mockImplementationOnce(async (_start, _core, dependencies) => {
            // The whole unpair happened meanwhile: nothing is under way any more, only the pairing is another one.
            core.pairingEpoch.mockReturnValue(1);

            if (isNewCheckout) {
                dependencies?.onNewCheckout?.();
            }

            return checkout;
        });
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        const told = vi.spyOn(manager.AcpManager.prototype, "tellThread");

        await deliver("call-s1", command("s1"));
        await vi.waitFor(() => expect(givenUpFor(log)).toEqual([CALLED_OFF]));

        // Only a checkout made without its setup is worth a word.
        expect(told.mock.calls).toEqual(isNewCheckout ? [["t1", SETUP_NOTES.notStarted, { isForAgent: true }]] : []);
        expect(agentAskedFor()).toBe(0);
        expect(core.acpSetupEnvAsync).not.toHaveBeenCalled();
        expect(script.spawn).not.toHaveBeenCalled();
    });

    const inItsFolder = { ...command("s1"), worktree: undefined };

    it.each([
        ["in a new worktree", command("s1"), null],
        ["in its own folder", inItsFolder, null],
        ["on a server the computer kept", inItsFolder, "build-box"],
    ])("does not run, nor does the agent, for a start %s whose pairing was replaced while its receipt was written", async (_name, start, server) => {
        arrange(false);
        pairServer();

        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        const told = vi.spyOn(manager.AcpManager.prototype, "tellThread");

        vi.mocked(startFolderOf).mockImplementationOnce(async (_start, _core, dependencies) => {
            dependencies?.onNewCheckout?.();

            return checkout;
        });
        // Judged under one pairing; by the time the receipt is on disk the computer has another.
        core.acpPrepare.mockImplementationOnce(() => {
            queueMicrotask(() => core.pairingEpoch.mockReturnValue(1));

            return preparedCall("call-s1", start, server);
        });

        await deliver("call-s1", start, server);
        await vi.waitFor(() => expect(givenUpFor(log)).toEqual([CALLED_OFF]));

        // No checkout was made without its setup, so there is nothing to tell the next session.
        expect(told).not.toHaveBeenCalled();
        expect(agentAskedFor()).toBe(0);
        expect(core.acpHostSpawnPlan).not.toHaveBeenCalled();
        expect(script.spawn).not.toHaveBeenCalled();
    });

    it.each([
        ["the list of removed computers is damaged", "{ torn", "could not read which computers were removed"],
        ["the account removed this computer", JSON.stringify({ removed: ["desk-1"] }), "it was removed from your account"],
    ])("does not run where %s, and the start fails with that reason", async (_name, removed, reason) => {
        arrange(true);

        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        const told = vi.spyOn(manager.AcpManager.prototype, "tellThread");

        // The app starts again with this list.
        writeFileSync(path.join(fake.userData, "acp-removed-devices.json"), removed);
        fake.handlers.clear();
        registerDeviceIpc(options);
        vi.mocked(startFolderOf).mockImplementationOnce(async (_start, _core, dependencies) => {
            dependencies?.onNewCheckout?.();

            return checkout;
        });

        await deliver(...START_FIRST);
        await vi.waitFor(() => expect(givenUpFor(log)).toEqual([expect.stringContaining(reason)]));

        expect(told.mock.calls).toEqual([["t1", SETUP_NOTES.notStarted, { isForAgent: true }]]);
        expect(agentAskedFor()).toBe(0);
        expect(script.spawn).not.toHaveBeenCalled();
    });

    it("does not run for a start whose Stop was delivered before it", async () => {
        arrange(true);

        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        const told = vi.spyOn(manager.AcpManager.prototype, "tellThread");

        await deliver("call-stop", { kind: "cancel", sessionId: "s1", turnId: "turn-1" });
        vi.mocked(startFolderOf).mockImplementationOnce(async (_start, _core, dependencies) => {
            dependencies?.onNewCheckout?.();

            return checkout;
        });
        await deliver("call-s1", command("s1"));

        await startGivenUp(log);
        // The checkout was made without its setup, so its next session is told.
        expect(told).toHaveBeenCalledExactlyOnceWith("t1", SETUP_NOTES.stopped, { isForAgent: true });
        expect(script.spawn).not.toHaveBeenCalled();
        expect(agentAskedFor()).toBe(0);
    });

    it.each([
        ["is ended", "a Stop ended the turn", { stopped: true }, 1],
        ["goes on", "the backend only gave up on the turn", {}, 0],
    ])("%s when %s and the Stop's own command never came", async (_outcome, _why, answer, kills) => {
        const posted: string[] = [];

        arrange(true);
        vi.stubGlobal(
            "fetch",
            vi.fn(async (_url: unknown, init?: { body?: string }) => {
                const { payload } = JSON.parse(String(init?.body)) as { payload: string };
                const post = JSON.parse(payload) as { turnId?: string };

                posted.push(post.turnId ?? "");

                return Response.json({ ended: post.turnId !== undefined, next: 1, threadId: "t1", ...(post.turnId !== undefined && answer) });
            }),
        );
        await startWithCheckout("s1");
        // A message held for the session that waits: its posts are how the computer hears that the turn is over.
        await deliver("call-send", { kind: "send", sessionId: "s1", text: "go on", turnId: "turn-1" });
        // The message is dropped by the same call that would end the script, so by then it has or has not.
        await vi.waitFor(() => expect(isStillHeld("call-send")).toBe(false));

        expect(posted).toContain("turn-1");
        expect(script.child.killNow).toHaveBeenCalledTimes(kills);
    });

    it("goes on when the poster hears of that Stop while a later message waits", async () => {
        let answer: () => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- this package's `lib` has no `Promise.withResolvers`
        const laterDelivered = new Promise<void>((resolve) => {
            answer = resolve;
        });

        arrange(true);
        vi.stubGlobal(
            "fetch",
            vi.fn(async (_url: unknown, init?: { body?: string }) => {
                const { payload } = JSON.parse(String(init?.body)) as { payload: string };
                const isStopped = (JSON.parse(payload) as { turnId?: string }).turnId === "turn-1";

                if (isStopped) {
                    await laterDelivered;
                }

                return Response.json({ ended: isStopped, next: 1, threadId: "t1", ...(isStopped && { stopped: true }) });
            }),
        );
        await startWithCheckout("s1");
        await deliver("call-send", sendTo("turn-1", "first"));
        await deliver("call-later", sendTo("turn-2", "second"));
        answer();
        // The first message is dropped by the same call that would end the script.
        await vi.waitFor(() => expect(isStillHeld("call-send")).toBe(false));

        expect(script.child.killNow).not.toHaveBeenCalled();
    });

    it.each([
        ["a cancel", LOCAL_CHANNEL.acpCancel],
        ["a close", LOCAL_CHANNEL.acpClose],
    ])("is ended by %s in the device window", async (_name, channel) => {
        arrange(false);
        invoke(DEVICE_CHANNEL.openSettings, siteEvent());
        await startWithCheckout("s1");

        // The window has no session by this id any more: the script is ended all the same.
        try {
            await invoke(channel, localEvent(), "s1");
        } catch {
            // Saying there is no such session is the manager's part.
        }

        expect(script.child.killNow).toHaveBeenCalled();
    });

    it("is ended by the app quitting", async () => {
        arrange(true);
        await startWithCheckout("s1");

        emitApp("will-quit");

        expect(script.child.killNow).toHaveBeenCalled();
    });

    it("loses its approval with the folder's last agent approval", async () => {
        arrange(true);
        invoke(DEVICE_CHANNEL.openSettings, siteEvent());

        const approvals = path.join(fake.userData, "acp-setup-approvals.json");
        const approved = () => Object.keys((JSON.parse(readFileSync(approvals, "utf8")) as { approvals: object }).approvals);
        const view = (consents: object[]) => JSON.stringify({ agents: [], consents, envNames: [], folderFeatures: {}, worktrees: [] });
        const consent = { agentKey: "claude", folderId: "f1", folderLabel: "repo", folderPath: FOLDER_PATH };

        // Still approved for an agent: it stays.
        core.acpUpdate.mockReturnValue(view([consent]));
        await invoke(LOCAL_CHANNEL.acpUpdate, localEvent(), { agentKey: "codex", folderId: "f1", op: "revoke" });
        expect(approved()).toEqual([FOLDER_PATH]);

        core.acpUpdate.mockReturnValue(view([]));
        await invoke(LOCAL_CHANNEL.acpUpdate, localEvent(), { agentKey: "claude", folderId: "f1", op: "revoke" });

        await vi.waitFor(() => expect(approved()).toEqual([]));
    });

    it("is never run for a start on a server", async () => {
        arrange(false);
        pairServer();
        vi.mocked(startFolderOf).mockImplementationOnce(async (_start, _core, dependencies) => {
            dependencies?.onNewCheckout?.();

            return checkout;
        });

        await deliver("call-server", command("s1"), "build-box");
        // The server's own start goes on, to its agent.
        await vi.waitFor(() => expect(core.acpHostSpawnPlan).toHaveBeenCalled());

        expect(core.acpSetupEnvAsync).not.toHaveBeenCalled();
        expect(script.spawn).not.toHaveBeenCalled();
    });
});
