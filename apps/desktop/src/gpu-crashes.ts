/**
 * A graphics driver that keeps crashing must not take the app down. Chromium counts the crashes of its GPU process: it moves to software
 * rendering first, and once nothing is left to fall back to it ends the whole app ("GPU process isn't usable. Goodbye."), and with it
 * every coding agent, terminal and running command. Measured on Electron 45: the sixth crash ends it.
 *
 * The switch takes only that last step away: the fallbacks still happen, and after them the process is started again for as long as it
 * takes. A window may flicker or go blank meanwhile; the work behind it goes on.
 */

/** Chromium's `switches::kDisableGpuProcessCrashLimit`. */
export const GPU_CRASH_SWITCH = "disable-gpu-process-crash-limit";

/** The first ones say what happens, and from there one in this many says that it goes on: a driver can crash many times a minute. */
const LOGGED_FULLY = 5;
const LOGGED_EVERY = 100;

interface GoneDetails {
    exitCode: number;
    reason: string;
    type: string;
}

interface GpuApp {
    commandLine: { appendSwitch: (name: string) => void };
    on: (event: "child-process-gone", listener: (event: unknown, details: GoneDetails) => void) => unknown;
}

/** Call before the app is ready: Chromium reads its switches when it starts. */
export const surviveGpuCrashes = (app: GpuApp, log: (message: string) => void): void => {
    let crashes = 0;

    app.commandLine.appendSwitch(GPU_CRASH_SWITCH);
    app.on("child-process-gone", (_event, { exitCode, reason, type }) => {
        if (type !== "GPU" || reason === "clean-exit") {
            return;
        }

        crashes += 1;

        if (crashes <= LOGGED_FULLY || crashes % LOGGED_EVERY === 0) {
            log(`the graphics process ended (${reason}, code ${String(exitCode)}), ${String(crashes)} so far; it is started again`);
        }
    });
};
