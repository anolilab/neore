/**
 * The shell's device relay (types in `bridge.ts`). Apart from `bridge.ts` so the web build's first load never carries
 * it: only the lazily loaded devices code imports it.
 */
import type {
    NativeDeviceProgress,
    NativeDeviceRelay,
    NativeDeviceStatus,
    NativeHostFilesReply,
    NativeHostFilesRequest,
    NativeHostProbe,
    NativeHostSpec,
    NativeImportedMcpServer,
    NativeMcpImportRequest,
    NativeShellServer,
    NativeSigned,
    UnlistenFunction,
} from "./bridge";
import { getNative, hasNativeCapability } from "./bridge";

/** Only a shell that advertises `device` has the relay; anywhere else every device call is inert. */
const getDeviceBridge = (): NativeDeviceRelay | undefined => {
    const native = getNative();
    const relay = native?.capabilities.includes("device") ? native.device : undefined;

    return relay !== undefined && typeof relay.execute === "function" ? relay : undefined;
};

/** `undefined` until the shell advertises `device`; also `undefined` when the core failed to load. */
export const getNativeDeviceStatus = async (): Promise<NativeDeviceStatus | undefined> => {
    try {
        return (await getDeviceBridge()?.status()) ?? undefined;
    } catch {
        return undefined;
    }
};

/** `false` until the shell advertises `device`, and when the shell refuses the pairing. */
export const pairNativeDevice = async (pairing: { accountLabel: string; deviceId: string; secret: string }): Promise<boolean> => {
    try {
        return (await getDeviceBridge()?.pair(pairing)) === true;
    } catch {
        return false;
    }
};

/** A disk read on a hung network home folder never returns, and the heartbeat must go out without it. */
const LOAD_DEADLINE_MS = 2000;

/** `undefined` outside the shell, in one too old to measure, and when it could not answer in time. */
export const getNativeDeviceLoad = async (): Promise<NativeSigned | undefined> => {
    try {
        return await Promise.race([
            getDeviceBridge()?.loadReport?.(),
            new Promise<undefined>((resolve) => {
                setTimeout(resolve, LOAD_DEADLINE_MS);
            }),
        ]);
    } catch {
        return undefined;
    }
};

/**
 * The kinds of tools the backend of this deployment takes (`backend/lunora/devices/lib/manifest.ts`) that one from before them refuses a whole
 * manifest for. The shell offers such a kind only when it is named here.
 */
const NEWER_TOOL_KINDS = ["simulator"];

/** `undefined` until the shell advertises `device`. With a device id: that server's manifest, signed with its own secret. */
export const getNativeDeviceManifest = async (deviceId?: string): Promise<(NativeSigned & { appVersion?: string }) | undefined> =>
    getDeviceBridge()?.manifest(deviceId, NEWER_TOOL_KINDS);

/**
 * Connects a server that is not paired yet. The shell asks the user to trust its key on first use and for a key
 * passphrase, in its own window. Rejects with the reason when it cannot connect.
 */
export const probeNativeHost = async (spec: NativeHostSpec): Promise<NativeHostProbe> => {
    const relay = getDeviceBridge();

    if (relay === undefined) {
        throw new Error("This desktop app cannot connect to servers");
    }

    return relay.hostProbe(spec);
};

/** Stores the probed server with the secret the backend minted for it. `false` when the user declined in the shell. */
export const pairNativeHost = async (pairing: { deviceId: string; secret: string; spec: NativeHostSpec }): Promise<boolean> => {
    try {
        return (await getDeviceBridge()?.hostPair(pairing)) === true;
    } catch {
        return false;
    }
};

/** Connects a paired server again. Rejects with the reason (a changed host key, a refused login…). */
export const connectNativeHost = async (deviceId: string): Promise<NativeHostProbe | undefined> => getDeviceBridge()?.hostConnect(deviceId);

export const disconnectNativeHost = async (deviceId: string): Promise<void> => {
    try {
        await getDeviceBridge()?.hostDisconnect(deviceId);
    } catch {
        // Already gone.
    }
};

/** Rejects until the shell advertises `device`; otherwise the shell's own rejection reaches the caller. */
export const executeOnNativeDevice = async (call: { envelope: string; signature: string }): Promise<NativeSigned> => {
    const relay = getDeviceBridge();

    if (relay === undefined) {
        throw new Error("This desktop app has no device execution yet");
    }

    return relay.execute(call);
};

/** Opens the shell's local window. A no-op until the shell advertises `device`. */
export const openNativeDeviceSettings = async (): Promise<void> => {
    try {
        await getDeviceBridge()?.openSettings();
    } catch {
        // The window did not open; the user can still open it from the shell's menu.
    }
};

/** Stops this computer's background commands, once it was removed on the web. A no-op in a shell that runs none. */
export const stopNativeShellJobs = async (): Promise<void> => {
    try {
        await getDeviceBridge()?.stopShellJobs?.();
    } catch {
        // They still stop on their own, unread.
    }
};

/** The commands this computer runs as servers in the background, and those that wake their chat, each with its chat. None outside the shell and in one too old to say. */
export const getNativeShellServers = async (): Promise<NativeShellServer[]> => {
    try {
        return (await getDeviceBridge()?.shellServers?.()) ?? [];
    } catch {
        return [];
    }
};

/** The signed ends of background commands that wake their chat. None outside the shell and in one that cannot wake a chat. */
export const getNativeShellWakeReports = async (): Promise<(NativeSigned & { jobId: string })[]> => {
    try {
        return (await getDeviceBridge()?.shellWakeReports?.()) ?? [];
    } catch {
        return [];
    }
};

/** The backend took this command's end. One not settled is reported again with the next beat. */
export const settleNativeShellWakeReport = async (jobId: string): Promise<void> => {
    try {
        await getDeviceBridge()?.settleShellWakeReport?.(jobId);
    } catch {
        // Reported again; the backend answers that it has it.
    }
};

/** Lets these servers go on without a read for some more minutes. One the shell hears nothing about ends by itself. */
export const keepNativeShellServers = async (ids: ReadonlyArray<string>): Promise<void> => {
    try {
        await getDeviceBridge()?.keepShellServers?.(ids);
    } catch {
        // They end on their own.
    }
};

/** Signed progress reports for calls this page relayed; a no-op until the shell advertises `device`. */
export const onNativeDeviceProgress = (handler: (report: NativeDeviceProgress) => void): UnlistenFunction =>
    getDeviceBridge()?.onProgress(handler) ?? (() => {});

/** Calls `handler` once on subscribe, then on each shell change; only the one call outside the shell. */
export const onNativeDeviceChanged = (handler: () => void): UnlistenFunction => {
    handler();

    return getDeviceBridge()?.onChanged(handler) ?? (() => {});
};

/** Whether the shell can look for MCP servers in other agents' settings on this computer. Known synchronously, so a control can show or hide. */
export const supportsMcpImport = (): boolean => hasNativeCapability("mcp-import") && typeof getNative()?.hostLocal?.mcpImport === "function";

/**
 * Asks this computer for the MCP servers its other coding agents have set up. The computer asks the person, in its own window,
 * which files may be read and which servers to send, so this resolves with the ticked ones only (`[]` when none were, or the
 * person said no) and rejects when the computer refuses (the switch in its window is off). Nothing but a name, a protocol and
 * an address comes back, and a shell that sends anything else is not believed. `[]` outside the shell, which has none.
 */
export const importMcpServersFromComputer = async (request: NativeMcpImportRequest): Promise<NativeImportedMcpServer[]> => {
    const mcpImport = getNative()?.hostLocal?.mcpImport;

    if (!supportsMcpImport() || mcpImport === undefined) {
        return [];
    }

    const answer = await mcpImport({ scope: request.scope, tools: [...request.tools] });

    if (!Array.isArray(answer)) {
        return [];
    }

    return answer.flatMap((row: unknown) => {
        const { name, protocol, url } = (row ?? {}) as Partial<NativeImportedMcpServer>;

        return typeof name === "string" && typeof url === "string" && (protocol === "http" || protocol === "sse") ? [{ name, protocol, url }] : [];
    });
};

/** A model server of the person's network, as the computer offers it to their chats: no address, no key. */
export interface NativeInferenceServer {
    id: string;
    models: string[];
    name: string;
}

export interface NativeInferenceServers {
    /** The computer's own loopback address the servers are reached through (`http://127.0.0.1:<port>`). */
    origin: string;
    servers: NativeInferenceServer[];
}

const LOOPBACK_ORIGIN = /^http:\/\/127\.0\.0\.1:\d{1,5}$/u;

/** Whether the shell can offer model servers of the person's network. Known synchronously. */
export const supportsInferenceServers = (): boolean =>
    hasNativeCapability("inference-servers") && typeof getNative()?.hostLocal?.inferenceServers === "function";

/** The servers the person offers to their chats, in the computer's own window; `undefined` while they offer none, and outside the shell. */
export const readNativeInferenceServers = async (): Promise<NativeInferenceServers | undefined> => {
    if (!supportsInferenceServers()) {
        return undefined;
    }

    const answer = (await getNative()?.hostLocal?.inferenceServers?.()) as Partial<NativeInferenceServers> | null | undefined;

    // Requests carry the chat's text there: nothing but this computer's own address is believed.
    if (typeof answer?.origin !== "string" || !LOOPBACK_ORIGIN.test(answer.origin) || !Array.isArray(answer.servers)) {
        return undefined;
    }

    return {
        origin: answer.origin,
        servers: answer.servers.flatMap((row: Partial<NativeInferenceServer> | null) =>
            typeof row?.id === "string" && typeof row.name === "string" && Array.isArray(row.models)
                ? [{ id: row.id, models: row.models.filter((model) => typeof model === "string"), name: row.name }]
                : [],
        ),
    };
};

/** Whether the shell can show the files of an open thread's folder on this computer. Known synchronously, so a control can show or hide. */
export const supportsHostFiles = (): boolean => hasNativeCapability("host-files") && typeof getNative()?.hostLocal?.hostFiles === "function";

/** Whether this build of the app can hand over a whole file for a copy. An older one only shows files. */
export const supportsHostFileSave = (): boolean => hasNativeCapability("host-files-save") && supportsHostFiles();

/**
 * Asks this computer for the files of an open thread: a listing, a file or a name search, by a ticket and a path relative to the thread's
 * folder. The computer asks the person the first time in each run of the app and refuses when the folder's switch in its window is off,
 * so this rejects with its words. `undefined` outside the shell and in a shell without the capability, which have no files to show. A reply
 * that is not an object with a `meta` is not believed.
 */
export const requestHostFiles = async (request: NativeHostFilesRequest): Promise<NativeHostFilesReply | undefined> => {
    const hostFiles = getNative()?.hostLocal?.hostFiles;

    if (!supportsHostFiles() || hostFiles === undefined) {
        return undefined;
    }

    const answer = (await hostFiles(request)) as Partial<NativeHostFilesReply> | null;

    if (typeof answer !== "object" || answer === null || typeof answer.meta !== "object" || answer.meta === null) {
        return undefined;
    }

    return { ...(answer.bytes instanceof Uint8Array && { bytes: answer.bytes }), meta: answer.meta };
};
