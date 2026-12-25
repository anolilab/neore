import { createHash } from "node:crypto";

import type { MoveEntry } from "./enumerate";
import { byRaw } from "./enumerate";

/**
 * The plan's token: a SHA-256 over the commit the worktree starts from and, sorted by path, every file the move deals with and what becomes of it. A
 * file that is copied also has what it was on disk (kind, mode, size, times, inode); a file that stays has its name, its change and its reason, and
 * nothing of how it looks, since nothing is done with it. What git lists as ignored is not in it at all: a log that keeps growing must not refuse a move.
 * It is the only thing a plan leaves behind: it goes to the backend inside the signed answer and comes back with the apply, which makes the same list
 * again and refuses unless the token is the same.
 */
export const fingerprintOf = (head: string, entries: ReadonlyArray<MoveEntry>): string => {
    const hash = createHash("sha256");

    hash.update(`head ${head}\n`);

    const sorted = entries.toSorted(byRaw);

    for (const entry of sorted) {
        if (entry.ignored === true) {
            continue;
        }

        // The raw name is one character per byte, so a name that is not UTF-8 is told apart from every other.
        hash.update(Buffer.from(`${entry.raw}\0${entry.change}\0${entry.fate}\0${entry.why ?? ""}\0${entry.look}\n`, "latin1"));
    }

    return hash.digest("hex");
};
