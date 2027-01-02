/**
 * The lid switch for the system the app runs on. Linux only for now: macOS is there to be tried with `NEORE_LID_AWAKE_MAC=1`
 * and Windows is not offered (`docs/agents/desktop-keep-awake.md`).
 */
import path from "node:path";

import type { PowerMonitor } from "electron";

import type { LidPlatform } from "./lid-awake";
import { LidAwake } from "./lid-awake";
import { createLinuxLid, linuxIsOnMains } from "./linux";
import { createMacLid } from "./mac";

interface LidAwakeOptions {
    dataDirectory: string;
    env?: NodeJS.ProcessEnv;
    log: (message: string) => void;
    onChange: () => void;
    platform?: NodeJS.Platform;
    /** Electron's `powerMonitor`; unused on Linux, where the kernel's list is read. */
    power: Pick<PowerMonitor, "isOnBatteryPower"> | undefined;
}

export const createLidAwake = ({ dataDirectory, env = process.env, log, onChange, platform = process.platform, power }: LidAwakeOptions): LidAwake => {
    const mac = platform === "darwin" ? createMacLid(path.join(dataDirectory, "lid-awake")) : undefined;
    let system: LidPlatform | undefined;

    if (platform === "linux") {
        system = createLinuxLid();
    } else if (env.NEORE_LID_AWAKE_MAC === "1") {
        system = mac;
    }

    // A Mac that was tried with the switch is repaired also when it is not offered now.
    const restore = async (): Promise<void> => {
        try {
            await mac?.restoreLeftover?.();
        } catch (error) {
            log(`[lid-awake] system sleep could not be turned back on: ${error instanceof Error ? error.message : "unknown"}`);
        }
    };

    // Never rejects: a failure is logged there, and the next start looks again.
    void restore();

    const isOnMains = platform === "linux" ? (): boolean => linuxIsOnMains() : (): boolean => power?.isOnBatteryPower() === false;

    return new LidAwake(system, isOnMains, log, onChange);
};
