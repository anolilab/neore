/**
 * macOS: closing the lid sleeps the computer whatever an app asks for, so system sleep has to be switched off
 * (`pmset disablesleep`), which only root may do. Switching on shows the system's own admin prompt once and starts one root
 * shell script for at most as long as the switch lasts. Nothing is installed. Not offered yet (`index.ts`).
 *
 * That script alone changes the setting. It holds it off only while the app's "a run is in progress" file is there and the
 * computer is on mains, and gives it back when either ends, when the app switches off or dies, and at the limit. A script that
 * was killed (a power cut) leaves the setting behind: a marker written before the prompt makes the next start ask to restore it.
 *
 * `pmset` writes a preference that the system's power daemon applies to the kernel a moment later, and it exits 0 when the
 * write failed. So a write is read back with `pmset -g`, and what the kernel does is read from `ioreg`.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
export const WATCHDOG = String.raw`
PATH=/usr/bin:/bin:/usr/sbin
pid=$1 armed=$2 running=$3 end=$4 pause=$5
started=$(ps -o lstart= -p "$pid")
# held: the setting is ours to give back. owed: it was given back, and a shut laptop still has to be put to sleep.
held= owed= signalled=
# What is written, which also stays over a restart. A read that fails proves nothing.
is_on() { settings=$(pmset -g) && ! printf '%s\n' "$settings" | grep -Eq 'SleepDisabled[[:space:]]+1'; }
root_domain() { ioreg -r -c IOPMrootDomain -d 1; }
kernel_is_off() { case $(root_domain) in *'"SleepDisabled" = Yes'*) return 0 ;; esac; return 1; }
take() {
    # A setting somebody else switched off is theirs: it is not taken over, and so never given back.
    is_on || return 0
    # Ours from before the write, so that a signal in between finds it, and not ours only once the write is seen to have failed.
    held=1 owed=
    pmset -a disablesleep 1
    if is_on; then held=; fi
}
give_back() {
    [ -n "$held" ] || return 0
    pmset -a disablesleep 0
    is_on || return 1
    held= owed=1
}
# A lid that is shut already gives no new event, so the computer is put to sleep where shutting it should have. The kernel
# refuses that until it heard of the setting.
sleep_if_shut() {
    [ -n "$owed" ] || return 0
    state=$(root_domain)
    case $state in *'"AppleClamshellState" = No'*) owed=; return 0 ;; esac
    case $state in *'"AppleClamshellState" = Yes'*) ;; *) return 0 ;; esac
    case $state in *'"AppleClamshellCausesSleep" = Yes'*) ;; *) return 0 ;; esac
    waited=0
    while kernel_is_off; do
        [ "$waited" -lt 20 ] || return 1
        waited=$((waited + 1))
        sleep 0.5
    done
    pmset sleepnow
}
finish() {
    trap 'signalled=1' HUP INT TERM
    tries=0
    until give_back; do
        tries=$((tries + 1))
        [ "$tries" -lt 30 ] || return 0
        sleep 1
    done
    # Nothing is put to sleep while the system shuts down.
    tries=0
    until [ -n "$signalled" ] || sleep_if_shut; do
        tries=$((tries + 1))
        [ "$tries" -lt 5 ] || return 0
        sleep 1
    done
}
trap finish EXIT
trap 'signalled=1; exit 0' HUP INT TERM
while [ -n "$started" ] && [ -f "$armed" ] && [ "$(date +%s)" -lt "$end" ] && [ "$(ps -o lstart= -p "$pid")" = "$started" ]; do
    if [ -f "$running" ] && pmset -g ps | head -n 1 | grep -q "'AC Power'"; then
        [ -n "$held" ] || take
    else
        give_back && sleep_if_shut
    fi
    sleep "$pause" & wait $!
done
`;

/** Starts its first argument as a root shell script with the rest as its arguments, and does not wait for it. Nothing is quoted by hand. */
const LAUNCH = [
    "on run argv",
    // An empty environment: what the app was started with must not reach a root shell.
    'set line_ to "/usr/bin/env -i /bin/sh -c " & quoted form of item 1 of argv & " neore-lid"',
    "repeat with i from 2 to count of argv",
    'set line_ to line_ & " " & quoted form of item i of argv',
    "end repeat",
    'do shell script line_ & " > /dev/null 2>&1 &" with prompt "Neore wants to keep this Mac working with the lid closed while a run is in progress." with administrator privileges',
    "end run",
];

const RESTORE = [
    'do shell script "/usr/bin/pmset -a disablesleep 0" with prompt "Neore did not get to turn system sleep back on. It wants to do that now. If you switched it off yourself, choose Cancel." with administrator privileges',
];

/** What `pmset -g` prints of the written setting, and `ioreg` of what the kernel does. */
const SLEEP_DISABLED = /SleepDisabled\s+1/u;
const KERNEL_DISABLED = /"SleepDisabled" = Yes/u;
/** The error `osascript` ends with when the person chose Cancel. */
const CANCELLED = /\(-128\)/u;
/** The two files of one switch-on; one left by a crash is removed at the next start. */
const OWN_FILE = /^(?:on|running)-/u;

const NOT_ACCEPTED = "The administrator prompt was not accepted.";
const ALREADY_OFF = "System sleep is already switched off on this Mac, so Neore leaves it as it is.";
const WAITING = "Waiting for macOS to switch system sleep off.";
const NOT_OFF = "macOS did not switch system sleep off, so closing the lid puts this Mac to sleep.";
const GONE = "What held the lid has ended. Switch this off and on again.";

/** How long the script may take to act on a change: two of its looks. */
const SETTLE_MS = POLL_SECONDS * 2000;

export interface MacSystem {
    pid: number;
    /** Runs a command and answers what it printed; rejects when it fails. */
    run: (command: string, args: string[]) => Promise<string>;
    wait: (ms: number) => Promise<void>;
}

export const macSystem: MacSystem = {
    pid: process.pid,
    // No timeout: the admin prompt waits for the person. No environment: `osascript` would hand it on to the root shell.
    run: async (command, args) => {
        const { stdout } = await runFile(command, args, { env: {}, maxBuffer: 16 * 1024 * 1024 });

        return stdout;
    },
    wait: async (ms) => {
        await new Promise((resolve) => {
            setTimeout(resolve, ms).unref();
        });
    },
};

const lines = (script: string[]): string[] => script.flatMap((line) => ["-e", line]);

export const createMacLid = (folder: string, system: MacSystem = macSystem): LidPlatform => {
    const marker = path.join(folder, "sleep-may-be-off");
    let files: { armed: string; running: string } | undefined;
    let arms = 0;
    // What the last look found, and since when a hold is wanted.
    let seen: "gone" | "holding" | "off" | undefined;
    let wantedSince: number | undefined;

    const isSleepDisabled = async (): Promise<boolean> => SLEEP_DISABLED.test(await system.run("/usr/bin/pmset", ["-g"]));

    const rootDomain = async (): Promise<string> => await system.run("/usr/sbin/ioreg", ["-r", "-c", "IOPMrootDomain", "-d", "1"]);

    /** Drops the marker once the script of a switch-off is seen to have given the setting back. */
    const forgetMarker = async (): Promise<void> => {
        const armsBefore = arms;

        try {
            await system.wait(SETTLE_MS);

            const isBack = !(await isSleepDisabled());

            if (isBack && arms === armsBefore) {
                rmSync(marker, { force: true });
            }
        } catch {
            // The marker stays, and the next start looks again.
        }
    };

    const disarm = (): void => {
        seen = undefined;
        wantedSince = undefined;

        if (files === undefined) {
            return;
        }

        const { armed, running } = files;

        files = undefined;
        rmSync(running, { force: true });
        rmSync(armed, { force: true });
        // Never rejects: when it cannot look, the marker stays and the next start repairs what is left.
        void forgetMarker();
    };

    /** Whether the script still runs and the kernel has sleep switched off: the file the app writes proves neither. */
    const look = async (armed: string): Promise<void> => {
        let found: typeof seen = "off";

        try {
            const [processes, domain] = await Promise.all([system.run("/bin/ps", ["-axww", "-o", "command="]), rootDomain()]);

            if (!processes.includes(armed)) {
                found = "gone";
            } else if (KERNEL_DISABLED.test(domain)) {
                found = "holding";
            }
        } catch {
            // Not seen to hold.
        }

        if (files?.armed === armed) {
            seen = found;
        }
    };

    const removeOwnFiles = (): void => {
        const names = existsSync(folder) ? readdirSync(folder) : [];

        for (const name of names) {
            if (OWN_FILE.test(name)) {
                rmSync(path.join(folder, name), { force: true });
            }
        }
    };

    /** Asks for the setting back through the admin prompt. Throws when that did not get it back and was not refused. */
    const askToRestore = async (): Promise<void> => {
        try {
            await system.run("/usr/bin/osascript", lines(RESTORE));
        } catch (error) {
            // Cancel is an answer: the setting is the person's from now on, and the marker goes, so nothing asks again.
            if (CANCELLED.test((error as Error).message)) {
                return;
            }

            throw error;
        }

        if (await isSleepDisabled()) {
            throw new Error("the setting did not change");
        }
    };

    return {
        arm: async (until) => {
            disarm();

            const domain = await rootDomain();

            if (!domain.includes("AppleClamshellState")) {
                throw new Error("This Mac has no lid.");
            }

            const wasMarked = existsSync(marker);

            if (await isSleepDisabled()) {
                // With a marker the 1 may be ours, from a script of the app that just quit: it gives it back within one look.
                if (wasMarked) {
                    await system.wait(SETTLE_MS);
                }

                // Left behind or the person's own: either way no script would take it over, nor end it on battery.
                if (!wasMarked || (await isSleepDisabled())) {
                    throw new Error(ALREADY_OFF);
                }
            }

            arms += 1;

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

                // A marker from before stands for a restore that is still owed.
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

            if (!wanted) {
                rmSync(files.running, { force: true });
                seen = undefined;
                wantedSince = undefined;

                return undefined;
            }

            writeFileSync(files.running, "");
            wantedSince ??= Date.now();
            // Never rejects: a look that fails counts as "off", which the next answer of `hold` says.
            void look(files.armed);

            if (seen === "holding") {
                return undefined;
            }

            if (seen === "gone") {
                return GONE;
            }

            return Date.now() - wantedSince < SETTLE_MS ? WAITING : NOT_OFF;
        },
        restoreLeftover: async () => {
            const armsBefore = arms;

            // Before the first wait, so no switch-on of this run has files yet. A script that still waits for one ends.
            removeOwnFiles();

            if (!existsSync(marker)) {
                return;
            }

            if (await isSleepDisabled()) {
                // A script of the app that just quit gives it back within one look.
                await system.wait(SETTLE_MS);

                // A switch-on meanwhile has the setting now, and a restore would end its hold.
                if (arms === armsBefore && (await isSleepDisabled())) {
                    await askToRestore();
                }
            }

            // A switch-on meanwhile wrote the marker for itself.
            if (arms === armsBefore) {
                rmSync(marker, { force: true });
            }
        },
    };
};
