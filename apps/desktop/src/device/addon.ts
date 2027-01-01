import type { AgentRuns } from "../acp/process";
import type { ProcessReader } from "./load-agents";
import type { DeviceCoreConstructor } from "./types";
import type { StopProcess } from "./usage/stop";

interface Addon {
    agentRunEnd: (mark: string) => Promise<void>;
    agentRunMark: () => [name: string, value: string, mark: string] | null;
    agentRunsKill: () => void;
    agentRunWatch: (pid: number, mark: string) => void;
    DeviceCore: DeviceCoreConstructor;
    gitReceive: (request: string) => Promise<boolean>;
    isSecretPath: (path: string) => boolean;
    lowPowerMode: () => boolean;
    processStop: StopProcess;
    processUsage: ProcessReader["table"];
    toolIdentity: (path: string) => string | null;
}

/**
 * Loads `@neore/device-core-node` at runtime. The name is assembled at run time so
 * esbuild does not try to bundle the `.node` binary into `main.cjs`; the package
 * resolves from `apps/desktop/node_modules`.
 */
const loadAddon = (): Addon => {
    const name = ["@neore", "device-core-node"].join("/");

    // eslint-disable-next-line n/global-require, import/no-dynamic-require, @typescript-eslint/no-require-imports -- the addon is a native module resolved by name at runtime
    return require(name) as Addon;
};

export const loadDeviceCore = (): DeviceCoreConstructor => loadAddon().DeviceCore;

/** The core's `toolIdentity`: what a tool file is now, for the npm install to check it is still that file. */
export const loadToolIdentity = (): Addon["toolIdentity"] => loadAddon().toolIdentity;

/** The core's `gitReceive`: puts a fetched pack and a remote-tracking ref into a repository, through no link (`fs/git_store.rs`). */
export const loadGitReceive = (): Addon["gitReceive"] => loadAddon().gitReceive;

/** The core's `isSecretPath`: whether a relative path holds a credential name on the shared list (`secret_names.rs`). */
export const loadSecretPath = (): Addon["isSecretPath"] => loadAddon().isSecretPath;

/** The core's `processUsage`: what the processes of a few trees use (`usage.rs`). */
export const loadProcessUsage = (): Addon["processUsage"] => loadAddon().processUsage;

/** The core's `processStop`: ends a process an agent started, judged by its pid and its start (`usage.rs`). */
export const loadProcessStop = (): Addon["processStop"] => loadAddon().processStop;

/** The core's `lowPowerMode`: whether the system asks programs to save power. */
export const loadLowPowerMode = (): Addon["lowPowerMode"] => loadAddon().lowPowerMode;

/** The core's hold on what the agents start (`agent_run.rs`). `killAll` ends every agent and terminal with it, before it returns. */
export const loadAgentRuns = (): AgentRuns & { killAll: () => void } => {
    const addon = loadAddon();

    return {
        end: (mark) => addon.agentRunEnd(mark),
        killAll: () => {
            addon.agentRunsKill();
        },
        mark: () => {
            const made = addon.agentRunMark();

            return made && { mark: made[2], name: made[0], value: made[1] };
        },
        watch: (pid, mark) => {
            addon.agentRunWatch(pid, mark);
        },
    };
};
