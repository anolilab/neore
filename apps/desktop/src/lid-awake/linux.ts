/**
 * Linux: the login service's `handle-lid-switch` lock, held by a `systemd-inhibit` child. It needs no admin rights in a local
 * session and changes no setting.
 *
 * The child reads a pipe from this process and ends when the pipe closes, so the system lets the lock go by itself however the
 * app dies. It looks at the power source itself and `timeout` ends it at the limit, so a hung app cannot keep the lock on
 * battery or past the limit.
 */
import type { ChildProcess } from "node:child_process";
import { execFile, spawn } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import type { LidPlatform } from "./lid-awake";

const runFile = promisify(execFile);

const LOCK = ["--what=handle-lid-switch", "--who=Neore", "--mode=block", "--why=A run is in progress", "--no-ask-password"];

const REFUSED = "The system did not let Neore hold the lid. It allows this only to a session at this computer.";

const SUPPLIES = "/sys/class/power_supply";

/** How often the command under the lock looks at the power source, in seconds. */
const LOOK_SECONDS = "5";

/**
 * Runs under the lock. `$1` is the kernel's list of power supplies, `$2` the seconds between looks. It ends when the app's pipe
 * closes or the laptop is off mains, by the rule of {@link linuxIsOnMains}.
 */
const HOLDER = `
supplies=$1 pause=$2
exec 3<&0
( cat <&3 >/dev/null; kill $$ ) &
watcher=$!
value() { cat "$1" 2>/dev/null; }
on_mains() {
    charger=
    for supply in "$supplies"/*; do
        if [ "$(value "$supply/type")" = Battery ]; then
            [ "$(value "$supply/scope")" = Device ] || [ "$(value "$supply/status")" != Discharging ] || return 1
        elif [ "$(value "$supply/online")" = 1 ]; then
            charger=1
        fi
    done
    [ -n "$charger" ]
}
while on_mains; do sleep "$pause"; done
kill "$watcher" 2>/dev/null
exit 0
`;

export interface LinuxSystem {
    /** Runs a short command and answers what it printed; rejects when it fails. */
    run: (command: string, args: string[]) => Promise<string>;
    spawn: (command: string, args: string[]) => ChildProcess;
}

const realSystem: LinuxSystem = {
    run: async (command, args) => {
        const { stdout } = await runFile(command, args, { timeout: 10_000 });

        return stdout;
    },
    // Never detached: the pipe is what ties the lock to this process.
    spawn: (command, args) => spawn(command, args, { stdio: ["pipe", "ignore", "ignore"] }),
};

/** Another program that holds the lid lock decides what closing the lid does (some desktops do), and a second lock changes nothing. */
const otherLidHolder = async (system: LinuxSystem): Promise<string | undefined> => {
    const answer = await system.run("busctl", [
        "--system",
        "--json=short",
        "call",
        "org.freedesktop.login1",
        "/org/freedesktop/login1",
        "org.freedesktop.login1.Manager",
        "ListInhibitors",
    ]);
    const { data } = JSON.parse(answer) as { data: [[what: string, who: string, why: string, mode: string][]] };
    const other = data[0].find(([what, who, , mode]) => mode === "block" && who !== "Neore" && what.split(":").includes("handle-lid-switch"));

    return other?.[1];
};

export const createLinuxLid = (system: LinuxSystem = realSystem, supplies = SUPPLIES, lookSeconds = LOOK_SECONDS): LidPlatform => {
    let child: ChildProcess | undefined;
    let failure: string | undefined;

    const release = (): void => {
        const held = child;

        child = undefined;
        held?.stdin?.end();
        held?.kill();
    };

    return {
        arm: async () => {
            let holder: string | undefined;

            try {
                holder = await otherLidHolder(system);
            } catch {
                throw new Error("Neore cannot keep this computer working with the lid closed: it needs systemd's login service.");
            }

            if (holder !== undefined) {
                throw new Error(`${holder} decides what closing the lid does on this computer, so Neore cannot change it.`);
            }

            // A lock taken and given back at once: a refusal is told now, not after the lid was closed.
            try {
                await system.run("systemd-inhibit", [...LOCK, "true"]);
            } catch {
                throw new Error(REFUSED);
            }

            failure = undefined;
        },
        disarm: release,
        hold: (wanted, until) => {
            if (!wanted) {
                release();
                failure = undefined;

                return undefined;
            }

            if (child !== undefined) {
                failure = undefined;

                return undefined;
            }

            const seconds = Math.ceil((until - Date.now()) / 1000);
            const limit = String(Math.max(1, seconds));
            const started = system.spawn("systemd-inhibit", [...LOCK, "timeout", limit, "sh", "-c", HOLDER, "neore-lid", supplies, lookSeconds]);
            // A child that ends while it is still wanted is started again at the next tick. One that ends with 0 saw the laptop off
            // mains; anything else did not hold the lid.
            const lost = (code: unknown): void => {
                if (child !== started) {
                    return;
                }

                child = undefined;
                failure = code === 0 ? undefined : REFUSED;
            };

            child = started;
            started.on("error", lost);
            started.on("exit", lost);
            // A child that is already gone must not crash the app at the next write or end.
            started.stdin?.on("error", () => {});

            return failure;
        },
    };
};

/** One file of a power supply, or "" when it has none. */
const read = (folder: string, name: string): string => {
    try {
        return readFileSync(path.join(folder, name), "utf8").trim();
    } catch {
        return "";
    }
};

/**
 * Whether the laptop is on mains, from the kernel's own list: a charger is online and no battery of the computer is draining.
 * Electron does not report the power source's changes on Linux. Throws, and so reads as the battery, when there is no list.
 */
export const linuxIsOnMains = (folder = SUPPLIES): boolean => {
    const supplies = readdirSync(folder).map((name) => path.join(folder, name));
    const hasCharger = supplies.some((supply) => read(supply, "type") !== "Battery" && read(supply, "online") === "1");
    // A mouse or a headset has a battery too; its scope is `Device`.
    const isDraining = supplies.some(
        (supply) => read(supply, "type") === "Battery" && read(supply, "scope") !== "Device" && read(supply, "status") === "Discharging",
    );

    return hasCharger && !isDraining;
};
