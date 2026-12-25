/**
 * The branch the folder is on, read from the repository's own files. `git` itself is not run: a repository's configuration can
 * make it run programs, and this folder may be anyone's.
 */
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

const HEAD = /^ref: refs\/heads\/(.{1,250})\n?$/u;
const COMMIT = /^[\da-f]{40,64}\n?$/u;
/** Never a network path (`\\\\server\\share`): on Windows, looking at one sends the person's login there. */
const POINTER = /^gitdir: (?![\\/]{2})(.{1,4000})\n?$/u;

/** The start of a regular file, or nothing. */
const readSmall = async (path: string): Promise<string | undefined> => {
    try {
        const handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));

        try {
            const stat = await handle.stat();

            if (!stat.isFile()) {
                return undefined;
            }

            const { buffer, bytesRead } = await handle.read(Buffer.alloc(4096), 0, 4096, 0);

            return buffer.toString("utf8", 0, bytesRead);
        } finally {
            await handle.close();
        }
    } catch {
        return undefined;
    }
};

/** The branch of the repository `folder` is in, a short commit id when it is on none, or nothing. The name is the repository's word. */
export const gitBranch = async (folder: string): Promise<string | undefined> => {
    let at = folder;

    for (let depth = 0; depth < 64; depth += 1) {
        // A linked worktree has a file here that names the real folder.
        const pointer = POINTER.exec((await readSmall(join(at, ".git"))) ?? "")?.[1];
        // `resolve` leaves an absolute path as it is.
        const git = resolve(at, pointer ?? ".git");
        const head = await readSmall(join(git, "HEAD"));

        if (head !== undefined) {
            return HEAD.exec(head)?.[1] ?? (COMMIT.test(head) ? head.slice(0, 8) : undefined);
        }

        const parent = dirname(at);

        if (parent === at) {
            return undefined;
        }

        at = parent;
    }

    return undefined;
};
