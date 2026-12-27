/**
 * The seam between the device IPC handlers and whatever runs the device calls. Every call the main
 * process makes goes through a `HostTransport`; `index.ts` never touches the addon directly.
 *
 * `local` is the only implementation: the napi addon in this process (`device-core-node`). Structured
 * values cross the addon as JSON strings and are parsed here, so a transport hands back typed values.
 */
import { loadDeviceCore } from "./addon";
import type { LoadWarnings } from "./load";
import type { HeaviestAgents } from "./load-agents";
import type { BrowsePage, CoreEvent, CreatedFolder, DeviceCore as DeviceCoreHandle, DeviceStatus, Download, FileRead, FilesPage, HostProbe, HostSpec, HostUpgrade, Prompt, SettingsView, Signed, TouchIdAnswer } from "./types";

export interface HostTransport {
    auditTail: () => string[];
    /** Closing the approval window is a "no" to everything it was asking. */
    denyPrompts: () => void;
    /** Verifies, asks about, runs and signs one relayed call. */
    execute: (envelope: string, signature: string) => Promise<Signed>;
    /** Deletes every saved session of Neore's own agent on THIS computer, whoever opened it: how many went. */
    forgetAllSessions: () => Promise<number>;
    /** Deletes the saved sessions of Neore's own agent on THIS computer that have these ids: how many went. */
    forgetSessions: (ids: string[]) => Promise<number>;
    /** One page of the folder names inside an absolute path on a connected server; not confined to its shared folders. */
    hostBrowse: (deviceId: string, path: string, after?: string) => Promise<BrowsePage>;
    /** Connects a paired server again. */
    /** `retry` is the local window's Retry: it starts the reconnect attempts over. A page's connect counts as one more attempt. */
    hostConnect: (deviceId: string, retry: boolean) => Promise<HostProbe>;
    hostDisconnect: (deviceId: string) => void;
    /** Downloads a folder of a connected server as one tar archive into `destination`, a file the person chose. Symlinks are left out. */
    hostDownload: (deviceId: string, path: string, destination: string) => Promise<Download>;
    /** A file of a connected server as text. */
    hostFileRead: (deviceId: string, path: string) => Promise<FileRead>;
    /** One page of a folder on a connected server, in name order; `after` is the previous page's `next`. */
    hostFilesList: (deviceId: string, path: string, after?: string) => Promise<FilesPage>;
    /** Every saved session on a connected server, whoever opened it. */
    hostForgetAllSessions: (deviceId: string) => Promise<number>;
    /** Drops the pinned host key, so the next connection asks to trust whatever the server presents. */
    hostForgetKey: (deviceId: string) => void;
    /** Deletes Neore's own agent's saved sessions on a connected server (one by id, or all), over its live connection only: how many went. */
    hostForgetSessions: (deviceId: string, ids: string[]) => Promise<number>;
    /** Makes a port the server serves to itself reachable from this computer alone, over the connection that is up; resolves the port here. */
    hostForward: (deviceId: string, port: number) => Promise<number>;
    /** Ends every forward to a server. */
    hostForwardClose: (deviceId: string) => Promise<void>;
    /** Creates an absolute folder (and its parents) on a connected server. */
    hostMakeDir: (deviceId: string, path: string) => Promise<CreatedFolder>;
    /** Stores a probed server as a device of its own, after a local confirmation. */
    hostPair: (spec: HostSpec, deviceId: string, secret: string) => Promise<boolean>;
    /** Connects a server that is not paired yet, asking to trust its key and for a key passphrase. */
    hostProbe: (spec: HostSpec) => Promise<HostProbe>;
    hostRemove: (deviceId: string) => void;
    /** The `ssh` arguments of a shell on a paired server, after connecting it (which asks to trust its key). */
    hostTerminal: (deviceId: string) => Promise<string[]>;
    /** The same arguments for a new shell on a connection that is still up; never connects. */
    hostTerminalAttach: (deviceId: string) => Promise<string[]>;
    /** Installs the pinned host software on a paired server and removes its older versions; refused while a session is open. */
    hostUpgrade: (deviceId: string) => Promise<HostUpgrade>;
    readonly kind: "local";
    /** This computer's load warnings, signed for the backend. */
    loadReport: (warnings: LoadWarnings, heaviest: HeaviestAgents) => Signed;
    /** This computer's signed tool list, or a server's (signed with that server's own secret), without the simulators' unless the backend takes them. */
    manifest: (deviceId: string | undefined, takesSimulators: boolean) => Promise<Signed>;
    pair: (deviceId: string, secret: string, accountLabel: string) => Promise<boolean>;
    promptAnswer: (id: number, answer: string) => void;
    promptCurrent: () => Prompt | null;
    /** The text typed for a passphrase or `sudo` prompt. Goes to ssh or sudo; `keep` lets the chat use a `sudo` password again, `save` has the core save it for Touch ID. It goes nowhere else. */
    promptSecret: (id: number, secret: string, keep: boolean, save: boolean) => void;
    /** Asks for a finger for the `sudo` prompt on show, and answers it with the saved password, which never comes here. */
    promptTouchId: (id: number, keep: boolean) => Promise<TouchIdAnswer>;
    reapIdleServers: () => Promise<boolean>;
    settingsGet: () => SettingsView;
    settingsUpdate: (update: string) => SettingsView;
    status: () => DeviceStatus;
    stop: () => void;
}

/**
 * Loads the addon and wraps it. Throws when the addon cannot load; the caller keeps the shell running.
 * `hostBundle` is the folder with the `neore-host` binaries and their checksums that this build ships.
 */
export const createLocalTransport = (dataDirectory: string, onEvent: (event: CoreEvent) => void, hostBundle?: string): HostTransport & { core: DeviceCoreHandle } => {
    const DeviceCore = loadDeviceCore();
    const core = new DeviceCore(dataDirectory, (json) => onEvent(JSON.parse(json) as CoreEvent), hostBundle);

    return {
        auditTail: () => core.auditTail(),
        // The coding-agent handlers address this computer's core directly; they are not part of the seam.
        core,
        denyPrompts: () => core.denyPrompts(),
        execute: async (envelope, signature) => JSON.parse(await core.execute(envelope, signature)) as Signed,
        forgetAllSessions: async () => await core.agentSessionsForgetAll(),
        forgetSessions: async (ids) => await core.agentSessionsForget(ids),
        hostBrowse: async (deviceId, path, after) => JSON.parse(await core.hostBrowse(deviceId, path, after)) as BrowsePage,
        hostConnect: async (deviceId, retry) => JSON.parse(await core.hostConnect(deviceId, retry)) as HostProbe,
        hostDisconnect: (deviceId) => core.hostDisconnect(deviceId),
        hostDownload: async (deviceId, path, destination) => JSON.parse(await core.hostDownload(deviceId, path, destination)) as Download,
        hostFileRead: async (deviceId, path) => JSON.parse(await core.hostFileRead(deviceId, path)) as FileRead,
        hostFilesList: async (deviceId, path, after) => JSON.parse(await core.hostFilesList(deviceId, path, after)) as FilesPage,
        hostForgetAllSessions: async (deviceId) => await core.hostForgetAllSessions(deviceId),
        hostForgetKey: (deviceId) => core.hostForgetKey(deviceId),
        hostForgetSessions: async (deviceId, ids) => await core.hostForgetSessions(deviceId, ids),
        hostForward: async (deviceId, port) => await core.hostForward(deviceId, port),
        hostForwardClose: async (deviceId) => await core.hostForwardClose(deviceId),
        hostMakeDir: async (deviceId, path) => JSON.parse(await core.hostMakeDir(deviceId, path)) as CreatedFolder,
        hostPair: (spec, deviceId, secret) => core.hostPair(JSON.stringify(spec), deviceId, secret),
        hostProbe: async (spec) => JSON.parse(await core.hostProbe(JSON.stringify(spec))) as HostProbe,
        hostRemove: (deviceId) => core.hostRemove(deviceId),
        hostTerminal: async (deviceId) => JSON.parse(await core.hostTerminal(deviceId)) as string[],
        hostTerminalAttach: async (deviceId) => JSON.parse(await core.hostTerminalAttach(deviceId)) as string[],
        hostUpgrade: async (deviceId) => JSON.parse(await core.hostUpgrade(deviceId)) as HostUpgrade,
        kind: "local",
        loadReport: ({ highCpu, lowDisk, lowMemory }, { cpu, memory }) => JSON.parse(core.signLoadReport(lowMemory, lowDisk, highCpu, memory, cpu)) as Signed,
        manifest: async (deviceId, takesSimulators) => JSON.parse(await core.manifest(deviceId, takesSimulators)) as Signed,
        pair: (deviceId, secret, accountLabel) => core.pair(deviceId, secret, accountLabel),
        promptAnswer: (id, answer) => core.promptAnswer(id, answer),
        promptCurrent: () => {
            const json = core.promptCurrent();

            return json === null ? null : (JSON.parse(json) as Prompt);
        },
        promptSecret: (id, secret, keep, save) => core.promptSecret(id, secret, keep, save),
        promptTouchId: async (id, keep) => JSON.parse(await core.promptTouchId(id, keep)) as TouchIdAnswer,
        reapIdleServers: () => core.reapIdleServers(),
        settingsGet: () => JSON.parse(core.settingsGet()) as SettingsView,
        settingsUpdate: (update) => JSON.parse(core.settingsUpdate(update)) as SettingsView,
        status: () => JSON.parse(core.status()) as DeviceStatus,
        stop: () => core.stop(),
    };
};
