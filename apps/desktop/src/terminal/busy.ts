/**
 * Whether a local shell is running a command, so a quit would lose something. A shell at its prompt is its own terminal's
 * foreground process group; a command it runs is another one. Jobs left in the background are not counted. Windows has no
 * process groups to ask, so a child process of the shell counts there.
 *
 * A check that fails or takes too long reads as idle: an idle shell must never hold up a quit. PowerShell's first query on a
 * cold Windows machine can take several seconds.
 */
import { execFile } from "node:child_process";

export type Run = (file: string, args: string[]) => Promise<string>;

const TIMEOUT_MS = 5000;
const SPACES = /\s+/u;

const run: Run = (file, args) =>
    new Promise((resolve, reject) => {
        const child = execFile(file, args, { timeout: TIMEOUT_MS, windowsHide: true }, (error, stdout) => {
            if (error === null) {
                resolve(stdout);
            } else {
                reject(error);
            }
        });

        // Windows PowerShell can wait for its input to end before it exits.
        child.stdin?.end();
    });

export const anyShellBusy = async (pids: number[], platform: NodeJS.Platform = process.platform, exec: Run = run): Promise<boolean> => {
    if (pids.length === 0) {
        return false;
    }

    try {
        if (platform === "win32") {
            const parents = pids.map((pid) => `ParentProcessId=${String(pid)}`).join(" or ");
            // A console host is Windows' own, not a command the person ran.
            // It goes inside a single-quoted PowerShell string, where a quote is written twice.
            const filter = `(${parents}) and Name <> ''conhost.exe''`;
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
    } catch (error) {
        console.warn(`[terminal] could not tell whether a shell is busy: ${String(error)}`);

        return false;
    }
};
