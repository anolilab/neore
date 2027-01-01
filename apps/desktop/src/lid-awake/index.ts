/** The lid switch for the system the app runs on. Windows is not offered (`docs/agents/desktop-keep-awake.md`). */
import path from "node:path";

import type { PowerMonitor } from "electron";

import type { LidPlatform } from "./lid-awake";
import { LidAwake } from "./lid-awake";
import { createLinuxLid, linuxIsOnMains } from "./linux";
import { createMacLid } from "./mac";

export interface LidAwakeOptions {
    dataDirectory: string;
    log: (message: string) => void;
    onChange: () => void;
    platform?: NodeJS.Platform;
    /** Electron's `powerMonitor`; unused on Linux, where the kernel's list is read. */
    power: Pick<PowerMonitor, "isOnBatteryPower"> | undefined;
}

export const createLidAwake = ({ dataDirectory, log, onChange, platform = process.platform, power }: LidAwakeOptions): LidAwake => {
    let system: LidPlatform | undefined;

    if (platform === "linux") {
        system = createLinuxLid();
    } else if (platform === "darwin") {
        system = createMacLid(path.join(dataDirectory, "lid-awake"));
    }

    const restore = async (): Promise<void> => {
        try {
            await system?.restoreLeftover?.();
        } catch (error) {
            log(`[lid-awake] system sleep could not be turned back on: ${error instanceof Error ? error.message : "unknown"}`);
        }
    };

    restore();

    const isOnMains = platform === "linux" ? (): boolean => linuxIsOnMains() : (): boolean => power?.isOnBatteryPower() === false;

    return new LidAwake(system, isOnMains, log, onChange);
};
