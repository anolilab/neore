/**
 * The only thing the web app can reach. Runs sandboxed: only `electron` and a
 * few built-ins can be required, so this file is bundled to one CJS file
 * (`scripts/build.mjs`). It exposes nothing on any origin but the site, and
 * every method is still checked against the sender in the main process.
 */
import type { IpcRendererEvent } from "electron";
import { contextBridge, ipcRenderer } from "electron";

import type { MenuCommand } from "./app-menu.js";
import { CAPABILITIES_ARG, CHANNEL, SITE_ORIGIN_ARG } from "./channels.js";
import { DEVICE_CHANNEL } from "./device/channels.js";
import { CHAT_SERVERS_CHANNEL } from "./inference/channels.js";

const argument = (prefix: string): string | undefined => process.argv.find((value) => value.startsWith(prefix))?.slice(prefix.length);

const siteOrigin = argument(SITE_ORIGIN_ARG);

/**
 * What the main process says this build can do. Read from the window's own
 * arguments, so it is known synchronously and cannot be set by the page.
 */
const capabilities = (argument(CAPABILITIES_ARG) ?? "").split(",").filter((name) => name !== "");

/** Subscribes to a main-process event; the returned function unsubscribes. */
const listen = <Payload>(channel: string, handler: (payload: Payload) => void): () => void => {
    const listener = (_event: IpcRendererEvent, payload: Payload) => handler(payload);

    ipcRenderer.on(channel, listener);

    return () => ipcRenderer.removeListener(channel, listener);
};

/**
 * The device RELAY only: status, pairing, the servers this computer speaks for, manifest, execute and opening the local
 * window. Answering prompts and changing settings belong to the device window's
 * own preload, which the site cannot reach. Exposed only with the `device` capability.
 */
const deviceRelay = {
    browseMachineFolders: (request: { after?: string; machineId: string; path: string }) => ipcRenderer.invoke(DEVICE_CHANNEL.browseMachineFolders, request),
    connectAddProjectMachine: (sshAlias: string) => ipcRenderer.invoke(DEVICE_CHANNEL.connectAddProjectMachine, sshAlias),
    createMachineFolder: (request: { machineId: string; path: string }) => ipcRenderer.invoke(DEVICE_CHANNEL.createMachineFolder, request),
    execute: (call: { envelope: string; signature: string }) => ipcRenderer.invoke(DEVICE_CHANNEL.execute, call),
    hostConnect: (deviceId: string) => ipcRenderer.invoke(DEVICE_CHANNEL.hostConnect, deviceId),
    hostDisconnect: (deviceId: string) => ipcRenderer.invoke(DEVICE_CHANNEL.hostDisconnect, deviceId),
    hostPair: (pairing: { deviceId: string; secret: string; spec: Record<string, unknown> }) => ipcRenderer.invoke(DEVICE_CHANNEL.hostPair, pairing),
    hostProbe: (spec: Record<string, unknown>) => ipcRenderer.invoke(DEVICE_CHANNEL.hostProbe, spec),
    keepShellServers: (ids: string[]) => ipcRenderer.invoke(DEVICE_CHANNEL.keepShellServers, ids),
    listAddProjectMachines: () => ipcRenderer.invoke(DEVICE_CHANNEL.listAddProjectMachines),
    loadReport: () => ipcRenderer.invoke(DEVICE_CHANNEL.loadReport),
    manifest: (deviceId?: string, newerKinds?: string[]) => ipcRenderer.invoke(DEVICE_CHANNEL.manifest, deviceId, newerKinds),
    onChanged: (handler: () => void): () => void => listen(DEVICE_CHANNEL.changed, () => handler()),
    onProgress: (handler: (report: { callId: string; deviceId: string; payload: string; signature: string }) => void): () => void =>
        listen(DEVICE_CHANNEL.progress, handler),
    openSettings: () => ipcRenderer.invoke(DEVICE_CHANNEL.openSettings),
    pair: (pairing: { accountLabel: string; deviceId: string; secret: string }) => ipcRenderer.invoke(DEVICE_CHANNEL.pair, pairing),
    settleShellWakeReport: (jobId: string) => ipcRenderer.invoke(DEVICE_CHANNEL.settleShellWakeReport, jobId),
    shareMachineFolder: (request: { machineId: string; path: string }) => ipcRenderer.invoke(DEVICE_CHANNEL.shareMachineFolder, request),
    shellServers: () => ipcRenderer.invoke(DEVICE_CHANNEL.shellServers),
    shellWakeReports: () => ipcRenderer.invoke(DEVICE_CHANNEL.shellWakeReports),
    status: () => ipcRenderer.invoke(DEVICE_CHANNEL.status),
    stopShellJobs: () => ipcRenderer.invoke(DEVICE_CHANNEL.stopShellJobs),
};

/**
 * The page's own questions to THIS computer, apart from the signed device relay: no result of one is stored on the backend.
 * Each member is exposed only with its own capability (`mcp-import`, `host-files`, `inference-servers`, `usage`), which only the main
 * window has; the main process checks the sender again, the person's switch in the local window, and asks them before anything is read.
 */
const hostLocal = {
    hostFiles: capabilities.includes("host-files")
        ? (request: unknown) => ipcRenderer.invoke(DEVICE_CHANNEL.hostFiles, request)
        : undefined,
    inferenceServers: capabilities.includes("inference-servers") ? () => ipcRenderer.invoke(CHAT_SERVERS_CHANNEL) : undefined,
    mcpImport: capabilities.includes("mcp-import")
        ? (request: { scope: "project" | "user"; tools: string[] }) => ipcRenderer.invoke(DEVICE_CHANNEL.mcpImport, request)
        : undefined,
    usage: capabilities.includes("usage") ? (view: string) => ipcRenderer.invoke(DEVICE_CHANNEL.usage, view) : undefined,
    usageStop: capabilities.includes("usage")
        ? (request: { force: boolean; sessionId?: string }) => ipcRenderer.invoke(DEVICE_CHANNEL.usageStop, request)
        : undefined,
};

/** Live `onMenuCommand` subscriptions of this document: the main process holds its commands while there are none. */
const menuSubscriptions = new Set<() => void>();

const subscribeToMenuCommands = (handler: (command: MenuCommand) => void): () => void => {
    const unsubscribe = listen(CHANNEL.menuCommand, handler);

    menuSubscriptions.add(unsubscribe);
    // The main process holds the window's commands until this arrives.
    ipcRenderer.send(CHANNEL.menuCommandsReady);

    return () => {
        // Calling the same unsubscribe twice must not count another subscriber out.
        if (!menuSubscriptions.delete(unsubscribe)) {
            return;
        }

        unsubscribe();

        if (menuSubscriptions.size === 0) {
            ipcRenderer.send(CHANNEL.menuCommandsUnready);
        }
    };
};

/** Live `onPageNotes` subscriptions of this document: the browser panel offers pointing only while there is one. */
const noteSubscriptions = new Set<() => void>();

const subscribeToPageNotes = (handler: () => void): () => void => {
    const unsubscribe = listen(CHANNEL.pageNotes, () => handler());

    noteSubscriptions.add(unsubscribe);
    ipcRenderer.send(CHANNEL.pageNotesReady);

    return () => {
        if (!noteSubscriptions.delete(unsubscribe)) {
            return;
        }

        unsubscribe();

        if (noteSubscriptions.size === 0) {
            ipcRenderer.send(CHANNEL.pageNotesUnready);
        }
    };
};

if (siteOrigin !== undefined && document.location.origin === siteOrigin) {
    contextBridge.exposeInMainWorld("neoreNative", {
        /** What each coding agent of this computer last said is used of its account's plan. Exposed only with the `agent-quotas` capability. */
        agentQuotas: capabilities.includes("agent-quotas") ? () => ipcRenderer.invoke(CHANNEL.agentQuotas) : undefined,
        /** How many resets the plans of this computer's Codex agents have left. Exposed only with the `agent-resets` capability. */
        agentResets: capabilities.includes("agent-resets") ? () => ipcRenderer.invoke(CHANNEL.agentResets) : undefined,
        /** What Claude Code and Codex used on this computer in the five-hour window that goes on now. Exposed only with the `agent-usage-window` capability. */
        agentUsageWindow: capabilities.includes("agent-usage-window") ? () => ipcRenderer.invoke(CHANNEL.agentUsageWindow) : undefined,
        /** What this build can do. The web side must read this, not assume it. */
        capabilities,

        /** Puts a file of the app on the clipboard as a file. Exposed only with the `copy-file` capability. */
        copyFile: capabilities.includes("copy-file")
            ? (request: { name: string; url: string }) => ipcRenderer.invoke(CHANNEL.copyFile, { name: request.name, url: request.url })
            : undefined,
        device: capabilities.includes("device") ? deviceRelay : undefined,
        /** The system accent colour as `#rrggbb`, or `null`. Exposed only with the `system-accent` capability. */
        getSystemAccentColor: capabilities.includes("system-accent")
            ? (): Promise<string | null> => ipcRenderer.invoke(CHANNEL.getSystemAccentColor)
            : undefined,
        hostLocal: Object.values(hostLocal).some((member) => member !== undefined) ? hostLocal : undefined,

        /** Which targets can open a folder of this computer, ids and labels only. Exposed only with the `open-folder` capability. */
        listOpenTargets: capabilities.includes("open-folder")
            ? (request: { deviceId: string }) => ipcRenderer.invoke(CHANNEL.listOpenTargets, { deviceId: request.deviceId })
            : undefined,

        /**
         * `options.path` is an in-app path to open when the notification is clicked, `dedupeKey` makes a repeat of it a
         * no-op, and `alwaysShow` shows it while the window has focus. The main process checks all three. An older shell
         * ignores them. `tag` is the legacy name of `dedupeKey`; the main process reads it only when `dedupeKey` is absent.
         */
        notify: (title: string, body?: string, options?: { alwaysShow?: boolean; dedupeKey?: string; path?: string; tag?: string }) =>
            ipcRenderer.invoke(CHANNEL.notify, {
                alwaysShow: options?.alwaysShow,
                body,
                dedupeKey: options?.dedupeKey,
                path: options?.path,
                tag: options?.tag,
                title,
            }),
        onCompose: (handler: () => void): () => void => listen(CHANNEL.compose, () => handler()),
        /** A deep link's text for the composer, which is not sent. Pair with `takePendingDraft`. */
        onDraft: (handler: () => void): () => void => listen(CHANNEL.draft, () => handler()),
        onFiles: (handler: () => void): () => void => listen(CHANNEL.files, () => handler()),

        /**
         * The application menu's New Chat and Settings… items; subscribing tells the main process this page listens, and
         * the last unsubscribe that it stopped.
         */
        onMenuCommand: capabilities.includes("menu-commands") ? subscribeToMenuCommands : undefined,

        /** A clicked notification named an in-app path. Pair with `takePendingNavigate`. */
        onNavigate: (handler: () => void): () => void => listen(CHANNEL.navigate, () => handler()),

        /**
         * Notes a person wrote on places of a page in the browser panel. Subscribing says the page takes them; `takePageNotes` hands each batch
         * out once, and `settlePageNotes` says what became of it in one fixed word. Exposed only with the `page-notes` capability.
         */
        onPageNotes: capabilities.includes("page-notes") ? subscribeToPageNotes : undefined,
        onSignIn: (handler: () => void): () => void => listen(CHANNEL.signIn, () => handler()),
        /** The system accent colour changed. Exposed only with the `system-accent` capability. */
        onSystemAccentColor: capabilities.includes("system-accent")
            ? (handler: (hex: string | null) => void): () => void => listen(CHANNEL.systemAccentColor, handler)
            : undefined,

        /** The computer woke from sleep; the event carries nothing. Exposed only with the `wake` capability. */
        onWake: capabilities.includes("wake") ? (handler: () => void): () => void => listen(CHANNEL.wake, () => handler()) : undefined,

        /**
         * Opens a host thread's folder: the page sends ids only; the main process finds the path in its own consents and the
         * program in its own table. Exposed only with the `open-folder` capability.
         */
        openFolder: capabilities.includes("open-folder")
            ? (request: { deviceId: string; folderId: string; target: string }) =>
                ipcRenderer.invoke(CHANNEL.openFolder, { deviceId: request.deviceId, folderId: request.folderId, target: request.target })
            : undefined,

        /** Opens a page in its own window. The site checks the `page-windows` capability first (`bridge.ts`); the main process checks the sender and the id. */
        openPageWindow: (pageId: string): Promise<void> => ipcRenderer.invoke(CHANNEL.openPageWindow, pageId),

        /**
         * Opens a page that another computer of the person's shares, in a window of its own: directly from that computer where the two reach each other, else
         * through the relay. `false` when neither is there. Exposed only with the `preview-window` capability.
         */
        openSharedPreview: capabilities.includes("preview-window")
            ? (request: { action: string; direct?: { key: string; places: { address: string; port: number }[] }; port: number; ticket: string }): Promise<boolean> =>
                ipcRenderer.invoke(CHANNEL.openSharedPreview, { action: request.action, direct: request.direct, port: request.port, ticket: request.ticket })
            : undefined,
        /** Opens a thread in its own window. The site checks the `thread-windows` capability first (`bridge.ts`); the main process checks the sender and the id. */
        openThreadWindow: (threadId: string): Promise<void> => ipcRenderer.invoke(CHANNEL.openThreadWindow, threadId),
        /** Number of chats waiting for the person, for the dock / launcher badge; the main process clamps it to 0..999. */
        setBadge: (count: number): Promise<void> => ipcRenderer.invoke(CHANNEL.setBadge, count),
        settlePageNotes: capabilities.includes("page-notes")
            ? (answer: { id: string; result: string }) => ipcRenderer.invoke(CHANNEL.settlePageNotes, { id: answer.id, result: answer.result })
            : undefined,
        startBrowserSignIn: (): Promise<void> => ipcRenderer.invoke(CHANNEL.startBrowserSignIn),
        takePageNotes: capabilities.includes("page-notes") ? () => ipcRenderer.invoke(CHANNEL.takePageNotes) : undefined,
        takePendingCompose: (): Promise<string | undefined> => ipcRenderer.invoke(CHANNEL.takePendingCompose),
        takePendingDraft: (): Promise<string | undefined> => ipcRenderer.invoke(CHANNEL.takePendingDraft),
        takePendingFiles: (): Promise<{ data: Uint8Array; name: string }[]> => ipcRenderer.invoke(CHANNEL.takePendingFiles),
        takePendingNavigate: (): Promise<string | undefined> => ipcRenderer.invoke(CHANNEL.takePendingNavigate),
        takePendingSignIn: (): Promise<{ code: string; codeVerifier: string; redirectUri: string } | undefined> =>
            ipcRenderer.invoke(CHANNEL.takePendingSignIn),
        /** Uses one reset of an agent's plan. The shell asks the person first; the answer says how it went. Exposed only with the `agent-resets` capability. */
        useAgentReset: capabilities.includes("agent-resets") ? (id: string) => ipcRenderer.invoke(CHANNEL.useAgentReset, id) : undefined,
    });
}
