/**
 * macOS: closing the lid sleeps the computer whatever an app asks for, so system sleep has to be switched off
 * (`pmset disablesleep`), which only root may do. Switching on shows the system's own admin prompt once and starts one root
 * shell script for at most as long as the switch lasts. Nothing is installed.
 *
 * That script alone changes the setting. It holds it off only while the app's "a run is in progress" file is there and the
 * computer is on mains, and gives it back when either ends, when the app switches off or dies, and at the limit. A script that
 * was killed (a power cut) leaves the setting behind: a marker written before the prompt makes the next start ask to restore it.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import type { LidPlatform } from "./lid-awake";

const runFile = promisify(execFile);

/** How often the root script looks, and so how long after a run ends the setting is given back. */
const POLL_SECONDS = 5;

/**
 * Runs as root. Its arguments: the app's pid, the file that says the switch is on, the file that says a run is in progress,
 * the time it ends at (seconds since 1970), the seconds between looks. It reads no file, only whether one is there, and writes none.
 */
export const WATCHDOG = `
PATH=/usr/bin:/bin:/usr/sbin
pid=$1 armed=$2 running=$3 end=$4 pause=$5
started=$(ps -o lstart= -p "$pid")
held= signalled=
is_disabled() { pmset -g | grep -Eq 'SleepDisabled[[:space:]]+1'; }
restore() {
    [ -n "$held" ] || return 0
    pmset -a disablesleep 0 || return 0
    held=
    [ -z "$signalled" ] || return 0
    # A lid that is shut already gives no new event, so the computer is put to sleep where shutting it should have.
    state=$(ioreg -r -k AppleClamshellState -d 4)
    case $state in *'"AppleClamshellState" = Yes'*) ;; *) return 0 ;; esac
    case $state in *'"AppleClamshellCausesSleep" = Yes'*) pmset sleepnow ;; esac
}
trap restore EXIT
trap 'signalled=1; exit 0' HUP INT TERM
while [ -n "$started" ] && [ -f "$armed" ] && [ "$(date +%s)" -lt "$end" ] && [ "$(ps -o lstart= -p "$pid")" = "$started" ]; do
    if [ -f "$running" ] && pmset -g ps | head -n 1 | grep -q "'AC Power'"; then
        # A setting somebody else switched off is theirs: it is not taken over, and so never given back.
        if [ -z "$held" ] && ! is_disabled; then pmset -a disablesleep 1 && held=1; fi
    else
        restore
    fi
    sleep "$pause" & wait $!
done
`;

/** Starts its first argument as a root shell script with the rest as its arguments, and does not wait for it. Nothing is quoted by hand. */
const LAUNCH = [
    "on run argv",
    'set line_ to "/bin/sh -c " & quoted form of item 1 of argv & " neore-lid"',
    "repeat with i from 2 to count of argv",
    'set line_ to line_ & " " & quoted form of item i of argv',
    "end repeat",
    'do shell script line_ & " > /dev/null 2>&1 &" with prompt "Neore wants to keep this Mac working with the lid closed while a run is in progress." with administrator privileges',
    "end run",
];

const RESTORE = [
    'do shell script "/usr/bin/pmset -a disablesleep 0" with prompt "Neore did not get to turn system sleep back on. It wants to do that now. If you switched it off yourself, choose Cancel." with administrator privileges',
];

const SLEEP_DISABLED = /SleepDisabled\s+1/u;

const NOT_ACCEPTED = "The administrator prompt was not accepted.";

export interface MacSystem {
    pid: number;
    /** Runs a command and answers what it printed; rejects when it fails. */
    run: (command: string, args: string[]) => Promise<string>;
    wait: (ms: number) => Promise<void>;
}

const realSystem: MacSystem = {
    pid: process.pid,
    // No timeout: the admin prompt waits for the person.
    run: async (command, args) => {
        const { stdout } = await runFile(command, args);

        return stdout;
    },
    wait: async (ms) => {
        await new Promise((resolve) => {
            setTimeout(resolve, ms);
        });
    },
};

const lines = (script: string[]): string[] => script.flatMap((line) => ["-e", line]);

export const createMacLid = (folder: string, system: MacSystem = realSystem): LidPlatform => {
    const marker = path.join(folder, "sleep-may-be-off");
    let files: { armed: string; running: string } | undefined;
    let arms = 0;

    const isSleepDisabled = async (): Promise<boolean> => SLEEP_DISABLED.test(await system.run("/usr/bin/pmset", ["-g"]));

    const disarm = (): void => {
        if (files === undefined) {
            return;
        }

        const { armed, running } = files;

        files = undefined;
        rmSync(running, { force: true });
        rmSync(armed, { force: true });
    };

    return {
        arm: async (until) => {
            disarm();
            arms += 1;

            const wasMarked = existsSync(marker);

            // With a marker the 1 may be ours, from a script that has not looked yet or was killed.
            if (!wasMarked && (await isSleepDisabled())) {
                throw new Error("System sleep is already switched off on this Mac, so Neore leaves it as it is.");
            }

            // New names each time, so a script of an earlier switch-on can only end.
            const id = randomUUID();
            const made = { armed: path.join(folder, `on-${id}`), running: path.join(folder, `running-${id}`) };

            mkdirSync(folder, { mode: 0o700, recursive: true });
            writeFileSync(marker, "");
            writeFileSync(made.armed, "");

            try {
                await system.run("/usr/bin/osascript", [
                    ...lines(LAUNCH),
                    WATCHDOG,
                    String(system.pid),
                    made.armed,
                    made.running,
                    // An absolute time: however long the prompt stays open, the script ends when the switch does.
                    String(Math.floor(until / 1000)),
                    String(POLL_SECONDS),
                ]);
            } catch {
                rmSync(made.armed, { force: true });

                if (!wasMarked) {
                    rmSync(marker, { force: true });
                }

                throw new Error(NOT_ACCEPTED);
            }

            files = made;
        },
        disarm,
        hold: (wanted) => {
            if (files === undefined) {
                return undefined;
            }

            if (wanted) {
                writeFileSync(files.running, "");
            } else {
                rmSync(files.running, { force: true });
            }

            return undefined;
        },
        restoreLeftover: async () => {
            if (!existsSync(marker)) {
                return;
            }

            const armsBefore = arms;

            if (await isSleepDisabled()) {
                // A script of the app that just quit gives it back within one look.
                await system.wait(POLL_SECONDS * 2000);

                if (await isSleepDisabled()) {
                    await system.run("/usr/bin/osascript", lines(RESTORE));
                }
            }

            // A switch-on meanwhile wrote the marker for itself.
            if (arms === armsBefore) {
                rmSync(marker, { force: true });
            }
        },
    };
};
