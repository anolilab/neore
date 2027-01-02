/**
 * The web side of the desktop shell in `apps/desktop` (Electron). Every export
 * is a NO-OP outside it, so callers need no platform check of their own.
 *
 * The shell's preload exposes `window.neoreNative` on the site origin only, and
 * it lists in `capabilities` what this build can do. Anything not listed here
 * (sign-in in the system browser, device execution) is inert: device calls
 * reach the shell only when it advertises `device`, and `device` is the relay
 * in `apps/desktop/src/preload.ts`.
 */

import type { AddProjectMachinesBridge } from "../../../../desktop/src/add-project-machines.types";

export type UnlistenFunction = () => void;

/** A file the shell read from disk for the page; `File` is built from it here. */
export interface NativeDroppedFile {
    data: Uint8Array<ArrayBuffer>;
    name: string;
}

/** What the Electron preload exposes (`apps/desktop/src/preload.ts`). */
export interface NativeBridge {
    /** What each coding agent last said is used of its plan (`agent-quotas.ts`). Only with the `agent-quotas` capability. */
    agentQuotas?: () => Promise<unknown>;
    /** How many resets the plans of this computer's Codex agents have left (`agent-resets.ts`). Only with the `agent-resets` capability. */
    agentResets?: () => Promise<unknown>;
    /** What the agents used here in the five hours that go on now (`agent-usage-window.ts`). Only with the `agent-usage-window` capability. */
    agentUsageWindow?: () => Promise<unknown>;
    capabilities: ReadonlyArray<string>;
    /** Puts a file of the app on the clipboard as a file (`copy-file.ts`). Only with the `copy-file` capability. */
    copyFile?: (request: { name: string; url: string }) => Promise<unknown>;
    device?: NativeDeviceRelay;
    /** The OS accent colour as `#rrggbb`, or `null` when the OS has none. Only with the `system-accent` capability. */
    getSystemAccentColor?: () => Promise<string | null>;
    /** The page's own questions to this computer, apart from the signed device relay. Each member only with its own capability (`mcp-import`, `host-files`, `inference-servers`, `usage`). */
    hostLocal?: NativeHostLocal;
    /** Which targets can open a folder of this computer. Only with the `open-folder` capability. */
    listOpenTargets?: (request: { deviceId: string }) => Promise<unknown>;
    /** `options` need a shell that has them: an older one shows the notification and ignores them. */
    notify: (title: string, body?: string, options?: NativeNotifyOptions) => Promise<void>;
    onCompose: (handler: () => void) => UnlistenFunction;
    /** A `neore://new?text=` link's text, for the composer to show and not send. Optional: older shells lack it. */
    onDraft?: (handler: () => void) => UnlistenFunction;
    /** Files dropped on the dock icon (macOS). Optional: older shells lack it. */
    onFiles?: (handler: () => void) => UnlistenFunction;
    /** Commands from the shell's application menu. Only with the `menu-commands` capability. */
    onMenuCommand?: (handler: (command: NativeMenuCommand) => void) => UnlistenFunction;
    /** A clicked notification named an in-app path; pair with `takePendingNavigate`. Optional: older shells lack it. */
    onNavigate?: (handler: () => void) => UnlistenFunction;

    /**
     * Notes on places of a page are waiting (`shell-inbox.ts`); subscribing says the page takes them, and only then does the desktop app offer
     * to make them. Only with the `page-notes` capability.
     */
    onPageNotes?: (handler: () => void) => UnlistenFunction;
    onSignIn: (handler: () => void) => UnlistenFunction;
    /** Each change of the OS accent colour. Only with the `system-accent` capability. */
    onSystemAccentColor?: (handler: (hex: string | null) => void) => UnlistenFunction;
    /** The computer woke from sleep; the event carries nothing. Only with the `wake` capability. */
    onWake?: (handler: () => void) => UnlistenFunction;
    /** Opens a host thread's folder, by ids only. Only with the `open-folder` capability. */
    openFolder?: (request: { deviceId: string; folderId: string; target: string }) => Promise<unknown>;
    openPageWindow: (pageId: string) => Promise<void>;
    /** Opens a page that another computer of the person's shares, in a window of its own. Only with the `preview-window` capability. */
    openSharedPreview?: (request: NativeSharedPreview) => Promise<unknown>;
    openThreadWindow: (threadId: string) => Promise<void>;
    /** The dock / launcher badge: the number of chats waiting for the person. Optional: older shells lack it. */
    setBadge?: (count: number) => Promise<void>;
    /** What became of a batch of page notes: its id and one fixed word. Only with the `page-notes` capability. */
    settlePageNotes?: (answer: { id: string; result: string }) => Promise<void>;
    startBrowserSignIn: () => Promise<void>;
    /** The batch of page notes that waits, once. Read back as untrusted (`features/chat/core/utils/page-note-intake.ts`). */
    takePageNotes?: () => Promise<unknown>;
    takePendingCompose: () => Promise<string | undefined>;
    takePendingDraft?: () => Promise<string | undefined>;
    takePendingFiles?: () => Promise<NativeDroppedFile[]>;
    takePendingNavigate?: () => Promise<string | undefined>;
    takePendingSignIn: () => Promise<NativeSignIn | undefined>;
    /** Uses one reset of an agent's plan, after the shell asked the person (`agent-resets.ts`). Only with the `agent-resets` capability. */
    useAgentReset?: (id: string) => Promise<unknown>;
}

/** A shared preview as the backend named it (`acp.preview.openPreviewView`). The shell checks every field again. */
export interface NativeSharedPreview {
    action: string;
    /** Where the other computer is reached without the relay. */
    direct?: { key: string; places: { address: string; port: number }[] };
    port: number;
    ticket: string;
}

export interface NativeShellServer {
    id: string;
    threadId: string;
    wake?: boolean;
}

/** The device relay the shell exposes when it advertises `device` (`apps/desktop/src/preload.ts`). Relay only. */
export interface NativeDeviceRelay {
    execute: (call: { envelope: string; signature: string }) => Promise<NativeSigned>;
    hostConnect: (deviceId: string) => Promise<NativeHostProbe>;
    hostDisconnect: (deviceId: string) => Promise<void>;
    hostPair: (pairing: { deviceId: string; secret: string; spec: NativeHostSpec }) => Promise<boolean>;
    hostProbe: (spec: NativeHostSpec) => Promise<NativeHostProbe>;
    /** The backend's word that these commands' chats are still there. Absent in an older shell. */
    keepShellServers?: (ids: ReadonlyArray<string>) => Promise<void>;
    /** This computer's signed load warnings, for the next heartbeat; absent in an older shell. */
    loadReport?: () => Promise<NativeSigned>;
    /** `newerKinds`: the kinds of tools this deployment takes beyond the first ones. An older shell ignores it. */
    manifest: (deviceId?: string, newerKinds?: string[]) => Promise<NativeSigned & { appVersion?: string }>;
    onChanged: (handler: () => void) => UnlistenFunction;
    onProgress: (handler: (report: NativeDeviceProgress) => void) => UnlistenFunction;
    openSettings: () => Promise<void>;
    pair: (pairing: { accountLabel: string; deviceId: string; secret: string }) => Promise<boolean>;
    /** The backend took the end of this command: it is not reported again. Absent in an older shell. */
    settleShellWakeReport?: (jobId: string) => Promise<void>;
    /** The commands started as servers that still run in the background, and those that wake their chat (`wake`). Absent in an older shell. */
    shellServers?: () => Promise<NativeShellServer[]>;
    /** The signed ends of background commands that wake their chat. Absent in a shell that cannot wake one. */
    shellWakeReports?: () => Promise<(NativeSigned & { jobId: string })[]>;
    status: () => Promise<NativeDeviceStatus | null>;
    /** Stops the shell commands left running in the background. Absent in a shell that runs none. */
    stopShellJobs?: () => Promise<void>;
}

/** What a person ticked in the review on their computer: the whole of what the page learns about a server. */
export interface NativeImportedMcpServer {
    name: string;
    protocol: "http" | "sse";
    url: string;
}

/** Which agents' files to look at, by tool id, and whether the user-level or the project-level ones. Never a path. */
export interface NativeMcpImportRequest {
    scope: "project" | "user";
    tools: ReadonlyArray<string>;
}

/** A short ticket the backend signed for one open thread's folder: ids and times, never a path. The computer checks it. */
export interface NativeFilesTicket {
    payload: string;
    signature: string;
}

/** What the page asks of the files of an open thread on this computer: an operation and a path relative to the thread's folder. Never a folder. */
export interface NativeHostFilesRequest {
    after?: string;
    limit?: number;
    op: "list" | "read" | "save" | "search";
    query?: string;
    rel?: string;
    ticket: NativeFilesTicket;
}

/** `meta` describes the answer (`device-core/src/folder_view.rs`); `bytes` is set for text, an image or a PDF. Held in component state only, never stored. */
export interface NativeHostFilesReply {
    bytes?: Uint8Array;
    meta: unknown;
}

/** `apps/desktop/src/preload.ts#hostLocal`. */
export interface NativeHostLocal {
    hostFiles?: (request: NativeHostFilesRequest) => Promise<NativeHostFilesReply>;
    inferenceServers?: () => Promise<unknown>;
    mcpImport?: (request: NativeMcpImportRequest) => Promise<unknown>;
    /** What the coding agents here use, now or in the past week (`device-usage.ts`). Only with the `usage` capability. */
    usage?: (view: string) => Promise<unknown>;
    /** Ends the agent of a session, or what an ended one left running; without a session, all of what ended ones left. */
    usageStop?: (request: { force: boolean; sessionId?: string }) => Promise<unknown>;
}

/** A reply shorter than this finished while the user was probably still watching. */
export const LONG_REPLY_MS = 15_000;

/** The shell's preload API; `undefined` outside the desktop shell. */
export const getNative = (): NativeBridge | undefined => {
    const candidate = (globalThis as { neoreNative?: Partial<NativeBridge> }).neoreNative;

    return typeof candidate?.notify === "function" && typeof candidate.takePendingCompose === "function" && typeof candidate.onCompose === "function"
        ? (candidate as NativeBridge)
        : undefined;
};

export const isNativeShell = (): boolean => getNative() !== undefined;

const ADD_PROJECT_METHODS = [
    "browseMachineFolders",
    "connectAddProjectMachine",
    "createMachineFolder",
    "listAddProjectMachines",
    "shareMachineFolder",
] as const;

/** The machine picker of "Add project", or undefined in a browser and in a shell that lacks it. */
export const getAddProjectBridge = (): AddProjectMachinesBridge | undefined => {
    const device = getNative()?.device as Partial<AddProjectMachinesBridge> | undefined;

    return device !== undefined && ADD_PROJECT_METHODS.every((method) => typeof device[method] === "function")
        ? (device as AddProjectMachinesBridge)
        : undefined;
};

/**
 * What the shell can do, from `capabilities` (`vibrancy`, `system-accent`, `menu-commands`, …). Known synchronously,
 * so the boot script and render code can branch on it; always `false` outside the shell.
 */
export const hasNativeCapability = (capability: string): boolean => getNative()?.capabilities.includes(capability) === true;

/** Whether the shell opened a shared preview in a window of its own. */
export const openNativeSharedPreview = async (request: NativeSharedPreview): Promise<boolean> => {
    const native = getNative();

    if (!hasNativeCapability("preview-window") || typeof native?.openSharedPreview !== "function") {
        return false;
    }

    try {
        return (await native.openSharedPreview(request)) === true;
    } catch {
        return false;
    }
};

/** The commands the shell's application menu sends to the page. */
export type NativeMenuCommand = "new-chat" | "settings";

/** What the shell may do with a notification beyond showing it. The shell checks every field again. */
export interface NativeNotifyOptions {
    /** Show it even while the window has focus: for an alert about a chat the person is not looking at. */
    alwaysShow?: boolean;
    /** A second notification with the same key is not shown, ever: a re-render or a re-delivery never repeats an alert. */
    dedupeKey?: string;
    /** The in-app path a click opens (`/chat/<id>`); anything that is not a path of this site is dropped by the shell. */
    path?: string;

    /**
     * The legacy name of `dedupeKey`, which shells older than the rename read instead. A caller that wants a repeat
     * dropped sends the same value in both. It is not a "replace" key: do not forward a browser notification's tag.
     * Drop it once no shell older than that change is in use.
     */
    tag?: string;
}

export interface NativeNotification extends NativeNotifyOptions {
    body?: string;
    title: string;
}

/**
 * Shows a system notification from the native shell. The shell drops it while
 * its window is focused, so callers need not check visibility. Never throws: a
 * notification is best-effort and must not break the flow that triggered it.
 */
export const notifyNative = async ({ body, title, ...options }: NativeNotification): Promise<void> => {
    try {
        // Always the three-argument call: no shell can tell the arities apart (an older preload ignores a third argument).
        await getNative()?.notify(title, body, { ...options });
    } catch {
        // Permission denied (not the app's origin), notifications disabled, …
    }
};

/**
 * Whether a finished reply is worth a notification: it ran long, or the page
 * was not visible when it finished.
 */
export const shouldNotifyReplyFinished = (durationMs: number, documentHidden: boolean): boolean => documentHidden || durationMs >= LONG_REPLY_MS;

/**
 * Sets the dock / launcher badge to the number of chats waiting for the person (the shell clamps it to 0..999 and skips Windows).
 * Never throws: the badge is cosmetic, so a refused call must not break the page.
 */
export const setNativeBadge = async (count: number): Promise<void> => {
    try {
        await getNative()?.setBadge?.(count);
    } catch {
        // Not the app's origin, or the shell is too old to have the badge.
    }
};

/** Whether the shell can open a thread in its own window. Known synchronously, so a menu can show or hide the item. */
export const supportsThreadWindows = (): boolean => getNative()?.capabilities.includes("thread-windows") === true;

/** Opens the thread in its own shell window. `false` unless the shell advertises `thread-windows`, or when it refuses the id. */
export const openThreadWindow = async (threadId: string): Promise<boolean> => {
    if (!supportsThreadWindows()) {
        return false;
    }

    try {
        await getNative()?.openThreadWindow(threadId);

        return true;
    } catch {
        return false;
    }
};

/** Opens the page in its own shell window. `false` unless the shell advertises `page-windows`, or when it refuses the id. */
export const openPageWindow = async (pageId: string): Promise<boolean> => {
    if (!hasNativeCapability("page-windows")) {
        return false;
    }

    try {
        await getNative()?.openPageWindow(pageId);

        return true;
    } catch {
        return false;
    }
};

/** A place the shell can open a folder with: an id the shell knows and a label to show. Never a command. */
export interface NativeOpenTarget {
    id: string;
    label: string;
}

export type NativeOpenFolderReason = "editor-missing" | "failed" | "folder-gone";

export type NativeOpenFolderResult = { ok: true } | { ok: false; reason: NativeOpenFolderReason };

const OPEN_REASONS: ReadonlySet<string> = new Set(["editor-missing", "failed", "folder-gone"]);

/**
 * The file manager and the installed editors that can open a folder of the computer `deviceId`, the last pick first. `[]` outside
 * the shell, without the `open-folder` capability, and for a computer that is not this one (the shell compares the id itself).
 */
export const listOpenTargets = async (deviceId: string): Promise<NativeOpenTarget[]> => {
    const native = getNative();

    if (!hasNativeCapability("open-folder") || typeof native?.listOpenTargets !== "function") {
        return [];
    }

    try {
        const targets = await native.listOpenTargets({ deviceId });

        return Array.isArray(targets)
            ? targets.filter((target): target is NativeOpenTarget => typeof target?.id === "string" && typeof target.label === "string")
            : [];
    } catch {
        return [];
    }
};

/**
 * Opens the folder with the id `folderId` of the computer `deviceId` in the target `target` (an id from `listOpenTargets`). The page
 * names ids only: the shell finds the path and the program. `false` without the `open-folder` capability or when the call throws.
 */
export const openFolder = async (request: { deviceId: string; folderId: string; target: string }): Promise<NativeOpenFolderResult | false> => {
    const native = getNative();

    if (!hasNativeCapability("open-folder") || typeof native?.openFolder !== "function") {
        return false;
    }

    try {
        const result = (await native.openFolder(request)) as { ok?: unknown; reason?: unknown } | undefined;

        if (result?.ok === true) {
            return { ok: true };
        }

        // An unknown reason from a newer shell reads as the generic one.
        return { ok: false, reason: OPEN_REASONS.has(String(result?.reason)) ? (result?.reason as NativeOpenFolderReason) : "failed" };
    } catch {
        return false;
    }
};

/** A system-browser sign-in the shell received: the code, and the verifier that proves this app started it. */
export interface NativeSignIn {
    code: string;
    codeVerifier: string;
    redirectUri: string;
}

// ─── Device execution ───────────────────────────────────────────────────────
//
// The shell's relay: the main process (`registerDeviceIpc`), the preload's `deviceRelay`, and
// the Rust core. Each function forwards to it when the shell advertises `device`, and answers
// "not available" otherwise, so the devices UI shows pairing as unavailable instead of failing a
// call. The page only relays signed envelopes; the core verifies them and asks the user locally.
// The types are here; the functions are in `device-bridge.ts`, off the first load.

export type NativeDevicePlatform = "linux" | "macos" | "windows";

/** Where the connection of a server the person connected stands when it is not simply up. */
export interface NativeHostReconnect {
    /** The attempt in the window, once one is scheduled or running. */
    attempt: number | null;
    maxAttempts: number;
    phase: "connecting" | "gaveUp" | "waiting";
    /** Why the last attempt failed: set while waiting or connecting after a failure, and when it gave up. Free text from ssh. */
    reason: string | null;
}

/** A server this computer speaks for, and whether the shell is connected to it right now. */
export interface NativeHostStatus {
    connected: boolean;
    deviceId: string;
    name: string;
    /** Set while the shell reconnects a lost connection, or after it gave up. Absent from an older shell. */
    reconnect?: NativeHostReconnect;
}

export interface NativeDeviceStatus {
    accountLabel?: string | null;
    /** The backend device this shell is paired as; absent when unpaired. */
    deviceId?: string | null;
    /** The servers reached over SSH that this shell holds the secrets of. Absent from an older shell. */
    hosts?: NativeHostStatus[];
    platform: NativeDevicePlatform;
}

/** Where a server is and how to log in. The shell validates it and asks the user before anything connects. */
export interface NativeHostSpec {
    address: string;
    identityFile?: string;
    name: string;
    port?: number;
    user: string;
}

/** What a connected server reported about itself. */
export interface NativeHostProbe {
    platform: NativeDevicePlatform;
    sandboxAvailable: boolean;
    sandboxDetail: string;
    version: string;
}

/** A payload and its HMAC, exactly as the shell or the backend signed it. */
export interface NativeSigned {
    payload: string;
    signature: string;
}

/** A signed "prompting" / "running" report for one call, relayed as-is to `reportDeviceCallProgress`. */
export interface NativeDeviceProgress extends NativeSigned {
    callId: string;
    /** The device the report is for: this computer, or a server it speaks for. */
    deviceId: string;
}
