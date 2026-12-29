/**
 * What this computer has going on in a folder that is about to go: a program that works in it (a terminal, a development server), a folder mounted in it,
 * or a git that deletes it already.
 */
import { execFile } from "node:child_process";
import { readdir, readFile, readlink } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { windowsSystem32 } from "../terminal/shell";
import { isWithin } from "./path-inside";
import { runLsof, runPs } from "./ports/system";

const TIMEOUT_MS = 20_000;
const CLOSING_QUOTE = /"$/u;
const PROCESS_ID = /^\d+$/u;
/** Where lsof may have written a character of a path in its own way: `\\t`, `\\\\`, `^A`. */
const ESCAPE = /[\\^]/u;
/** How the kernel writes a space, a tab, a newline and a backslash in its list of mounts. */
const OCTAL = /\\([0-7]{3})/gu;

/** What `read` finds of each running program, on Linux. */
const fromProc = async (read: (folder: string) => Promise<string>): Promise<string[]> => {
    const readOrEmpty = async (id: string): Promise<string> => {
        try {
            return await read(`/proc/${id}`);
        } catch {
            // Another account's process, or one that has just ended.
            return "";
        }
    };
    const entries = await readdir("/proc");
    const found = await Promise.all(entries.filter((entry) => PROCESS_ID.test(entry)).map(async (id) => await readOrEmpty(id)));

    return found.filter((text) => text !== "");
};

const fromLsof = async (): Promise<string[]> => {
    // Without a UTF-8 locale lsof writes every other letter of a path as an escape.
    const output = await runLsof(["-w", "-a", "-d", "cwd", "-u", String(process.getuid?.()), "-F", "n"], { locale: "en_US.UTF-8", timeoutMs: TIMEOUT_MS });

    return output
        .split("\n")
        .filter((line) => line.startsWith("n"))
        .map((line) => line.slice(1));
};

/**
 * Whether a program of this account has its working folder in `root`. Throws when that cannot be told: this app's own folder is always in the list, so an
 * empty one is no answer, and a path that lsof wrote in its own way may be one in `root`. Always `false` on Windows, which has no such
 * list.
 */
export const isWorkedIn = async (root: string): Promise<boolean> => {
    if (process.platform === "win32") {
        return false;
    }

    const isExact = process.platform === "linux";
    const folders = await (isExact ? fromProc(async (folder) => await readlink(`${folder}/cwd`)) : fromLsof());

    if (folders.some((folder) => isWithin(root, folder))) {
        return true;
    }

    const isUnclear = (folder: string): boolean => {
        const escape = isExact ? -1 : folder.search(ESCAPE);

        return escape !== -1 && root.startsWith(folder.slice(0, escape));
    };

    if (folders.length === 0 || folders.some((folder) => isUnclear(folder))) {
        throw new Error("the working folders of the running programs could not be read");
    }

    return false;
};

/** The mount points of `/proc/self/mountinfo`: `<id> <parent> <major:minor> <root> <mount point> ...`. */
export const mountPointsOf = (mountinfo: string): string[] =>
    mountinfo
        .split("\n")
        .map((line) => (line.split(" ", 5)[4] ?? "").replaceAll(OCTAL, (_escape, code: string) => String.fromCodePoint(Number.parseInt(code, 8))))
        .filter((folder) => folder !== "");

/** Whether something is mounted in `root`, on Linux: a folder of the same disk can be, which the disk's number does not show. */
export const isMountedIn = async (root: string): Promise<boolean> =>
    process.platform === "linux" && mountPointsOf(await readFile("/proc/self/mountinfo", "utf8")).some((folder) => isWithin(root, folder));

/** The command lines of every running git, on Windows. */
const fromWindows = async (): Promise<string[]> => {
    const powershell = path.win32.join(windowsSystem32(), "WindowsPowerShell", "v1.0", "powershell.exe");
    const query = `Get-CimInstance Win32_Process -Filter "Name='git.exe'" -ErrorAction Stop | ForEach-Object CommandLine`;
    const answer = promisify(execFile)(powershell, ["-NoProfile", "-NonInteractive", "-Command", query], { timeout: TIMEOUT_MS, windowsHide: true });

    // Windows PowerShell can wait for its input to end before it exits.
    answer.child.stdin?.end();

    const { stdout } = await answer;

    return stdout.split("\n");
};

/** The command line of every program, on macOS. */
const fromPs = async (): Promise<string[]> => {
    const output = await runPs(["-axww", "-o", "command="]);

    return output.split("\n");
};

/** Whether this is git removing the worktree with this id. The id alone is compared: a tool may write the rest of the path in its own way. */
export const isRemovalOf = (id: string, commandLine: string): boolean => {
    const line = commandLine.trimEnd().replace(CLOSING_QUOTE, "");

    return line.includes(" worktree remove -- ") && (line.endsWith(`/${id}`) || line.endsWith(`\\${id}`));
};

/** Whether a git is still deleting the worktree with this id: one that an earlier run of this app started goes on without it. Throws when that cannot be told. */
export const isBeingDeleted = async (id: string): Promise<boolean> => {
    if (process.platform === "win32") {
        const gits = await fromWindows();

        return gits.some((line) => isRemovalOf(id, line));
    }

    const lines = await (process.platform === "linux"
        ? fromProc(async (folder) => {
              const words = await readFile(`${folder}/cmdline`, "utf8");

              return words.replaceAll("\0", " ");
          })
        : fromPs());

    // This app is always in the list.
    if (lines.length === 0) {
        throw new Error("the running programs could not be read");
    }

    return lines.some((line) => isRemovalOf(id, line));
};
