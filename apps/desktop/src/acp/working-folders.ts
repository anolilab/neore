/** What this computer has going on in a folder that is about to go: a program that works in it (a terminal, a development server), or a folder mounted in it. */
import { readdir, readFile, readlink } from "node:fs/promises";

import { isWithin } from "./path-inside";
import { runLsof } from "./ports/system";

const TIMEOUT_MS = 20_000;
const PROCESS_ID = /^\d+$/u;
/** Where lsof may have written a character of a path in its own way: `\\t`, `\\\\`, `^A`. */
const ESCAPE = /[\\^]/u;
/** How the kernel writes a space, a tab, a newline and a backslash in its list of mounts. */
const OCTAL = /\\([0-7]{3})/gu;

const linkOrEmpty = async (link: string): Promise<string> => {
    try {
        return await readlink(link);
    } catch {
        // Another account's process, or one that has just ended.
        return "";
    }
};

const fromProc = async (): Promise<string[]> => {
    const entries = await readdir("/proc");
    const links = await Promise.all(entries.filter((entry) => PROCESS_ID.test(entry)).map(async (id) => await linkOrEmpty(`/proc/${id}/cwd`)));

    return links.filter((folder) => folder !== "");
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
    const folders = await (isExact ? fromProc() : fromLsof());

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
