/**
 * Whether a local shell is running a command, so a quit would lose something. A shell at its prompt is its own terminal's
 * foreground process group; a command it runs is another one. Jobs left in the background are not counted. Windows has no
 * process groups to ask, so a child process of the shell counts there.
 */
import { execFile } from "node:child_process";

export type Run = (file: string, args: string[]) => Promise<string>;

const TIMEOUT_MS = 3000;
const SPACES = /\s+/u;

const run: Run = (file, args) =>
    new Promise((resolve, reject) => {
        execFile(file, args, { timeout: TIMEOUT_MS, windowsHide: true }, (error, stdout) => {
            if (error === null) {
                resolve(stdout);
            } else {
                reject(error);
            }
        });
    });

/** A check that fails reads as busy: asking once too often costs a click, not asking costs the work. */
export const anyShellBusy = async (pids: number[], platform: NodeJS.Platform = process.platform, exec: Run = run): Promise<boolean> => {
    if (pids.length === 0) {
        return false;
    }

    try {
        if (platform === "win32") {
            const filter = pids.map((pid) => `ParentProcessId=${String(pid)}`).join(" or ");
            const out = await exec("powershell.exe", [
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                `@(Get-CimInstance Win32_Process -Filter '${filter}').Count`,
            ]);

            return out.trim() !== "0";
        }

        const out = await exec("ps", ["-o", "pid=,tpgid=", "-p", pids.join(",")]);

        return out
            .trim()
            .split("\n")
            .some((line) => {
                const [pid, foreground] = line.trim().split(SPACES, 2);

                return pid !== foreground;
            });
    } catch {
        return true;
    }
};
