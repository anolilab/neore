/** What a worktree's folder holds that git does not say: how much of the ignored files is work, and what git could not delete or must not. Reads only. */
import { constants } from "node:fs";
import path from "node:path";

import { originalFiles } from "../original-fs";
import { isMountedIn } from "./working-folders";

const { access, lstat, open, readdir } = originalFiles;

/** Why the look ended with no answer. The words for the person are in `worktree-registry.ts`. */
export type LookReason = "folder_locked" | "links_on_windows" | "mounted" | "path_too_deep" | "too_many_entries";

export class LookEnded extends Error {
    public readonly reason: LookReason;

    public constructor(reason: LookReason) {
        super(reason);
        this.name = "LookEnded";
        this.reason = reason;
    }
}

export interface Contents {
    bytes: number;
    /** Ignored files with content, outside the folders that a tool makes again. */
    files: number;
    /** With `since`: whether a file in a folder that a tool makes again was written after it. A run's own report can be in such a folder. */
    hasNewer: boolean;
    /** Git repositories other than the worktree itself: git deletes one in a tracked folder without a word. */
    repositories: number;
}

const DEPENDENCIES = "node_modules";
const GIT_ENTRY = ".git";
/** The file a tool marks its cache folder with, and how a valid one starts (https://bford.info/cachedir/). */
const CACHE_TAG = "CACHEDIR.TAG";
const CACHE_SIGNATURE = "Signature: 8a477f597d28d172789f06886806bc55";
/** What a repository without a working tree of its own has at its top (`git init --bare`). */
const BARE_REPOSITORY = ["HEAD", "objects", "refs"];
/** The longest path the system takes, in bytes with the end mark. Windows has none that git's long paths do not cover. */
const PATH_BYTES: Partial<Record<NodeJS.Platform, number>> = { darwin: 1024, linux: 4096 };

/**
 * A name under `root`, one character per byte, so a name that is not UTF-8 is still the one on disk. On Windows, where every name is text, it is a path
 * in the form that may be longer than 260 characters, which Node gives a string only.
 */
const under = (root: string, raw: string): Buffer | string => {
    const name = Buffer.from(raw, "latin1");

    return process.platform === "win32" ? path.toNamespacedPath(path.join(root, name.toString("utf8"))) : Buffer.concat([Buffer.from(`${root}${path.sep}`), name]);
};

/** Whether the file starts with the signature. A link, a folder, a pipe and a file that cannot be read do not. */
const hasCacheSignature = async (tag: Buffer | string): Promise<boolean> => {
    try {
        const found = await lstat(tag);

        if (!found.isFile()) {
            return false;
        }

        // eslint-disable-next-line no-bitwise -- open flags are combined with `|`; Windows has neither of the last two
        const handle = await open(tag, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));

        try {
            const { buffer, bytesRead } = await handle.read(Buffer.alloc(CACHE_SIGNATURE.length), 0, CACHE_SIGNATURE.length, 0);

            return buffer.toString("latin1", 0, bytesRead) === CACHE_SIGNATURE;
        } finally {
            await handle.close();
        }
    } catch {
        return false;
    }
};

/** What is asked of a folder: only what holds for all, also what its files hold, or that a tool makes it again, so its files are nothing to lose. */
type Kind = "counted" | "plain" | "rebuildable";

interface LookOptions {
    /** What git ignores, a folder that it ignores as a whole by its own name with a `/` at the end. */
    ignored: ReadonlyArray<string>;
    /** Whether a rule ignores whatever is in this folder. Git also lists a folder that no rule names when each file in it happens to be ignored by itself. */
    isRuledOut: (folder: string) => Promise<boolean>;
    maxEntries: number;
    platform: NodeJS.Platform;
    /** Looks at when each file of those folders was written, in epoch ms. Left out, none is looked at: there can be very many. */
    since?: number;
}

/**
 * Looks through every folder of the worktree. In the ignored ones, a folder named exactly `node_modules` or one with a valid cache tag does not count,
 * when a rule ignores all of it. Follows no link. Throws {@link LookEnded} for what git
 * would delete although it is not the worktree's (a disk mounted in it), and for what would stop git half way (a folder that cannot be read or changed).
 */
export const lookThrough = async (root: string, { ignored, isRuledOut, maxEntries, platform, since }: LookOptions): Promise<Contents> => {
    if (await isMountedIn(root)) {
        throw new LookEnded("mounted");
    }

    const contents: Contents = { bytes: 0, files: 0, hasNewer: false, repositories: 0 };
    const { dev } = await lstat(root);
    const looked = new Set<string>();
    let seen = 0;

    const countFile = async (raw: string): Promise<void> => {
        let size = 0;
        let isKnown = false;

        try {
            const found = await lstat(under(root, raw));

            size = found.size;
            isKnown = !found.isDirectory() && (size > 0 || !found.isSymbolicLink());
        } catch {
            // What cannot be measured counts as holding something.
        }

        contents.files += !isKnown || size > 0 ? 1 : 0;
        contents.bytes += isKnown ? size : 0;
    };

    const noteAge = async (raw: string): Promise<void> => {
        if (since === undefined || contents.hasNewer) {
            return;
        }

        try {
            const { ctimeMs, mtimeMs } = await lstat(under(root, raw));

            // An installed package keeps the time it was made with: when the file came here is said by the other one.
            contents.hasNewer = Math.max(ctimeMs, mtimeMs) > since;
        } catch {
            contents.hasNewer = true;
        }
    };

    const entriesOf = async (folder: string): Promise<{ isFolder: boolean; isLink: boolean; name: string }[]> => {
        const at = folder === "" ? root : under(root, folder);

        try {
            const found = await lstat(at);

            if (!found.isDirectory()) {
                throw new LookEnded("folder_locked");
            }

            if (found.dev !== dev) {
                throw new LookEnded("mounted");
            }

            // eslint-disable-next-line no-bitwise -- access modes are combined with `|`
            await access(at, constants.R_OK | constants.W_OK | constants.X_OK);

            const entries = await readdir(at, { encoding: "buffer", withFileTypes: true });

            return entries.map((entry) => {
                return { isFolder: entry.isDirectory(), isLink: entry.isSymbolicLink(), name: entry.name.toString("latin1") };
            });
        } catch (error) {
            if (error instanceof LookEnded) {
                throw error;
            }

            throw new LookEnded((error as NodeJS.ErrnoException).code === "ENAMETOOLONG" ? "path_too_deep" : "folder_locked");
        }
    };

    const kindOf = async (folder: string, names: ReadonlyArray<string>, above: Kind): Promise<Kind> => {
        if (above !== "counted") {
            return above;
        }

        // Exact names: another letter case is somebody's own folder.
        const isMadeAgain =
            folder.slice(folder.lastIndexOf("/") + 1) === DEPENDENCIES || (names.includes(CACHE_TAG) && (await hasCacheSignature(under(root, `${folder}/${CACHE_TAG}`))));

        return isMadeAgain && (await isRuledOut(Buffer.from(folder, "latin1").toString("utf8"))) ? "rebuildable" : "counted";
    };

    const lookAt: Record<Kind, (raw: string) => Promise<void>> = { counted: countFile, plain: async () => {}, rebuildable: noteAge };

    const walk = async (folder: string, above: Kind): Promise<void> => {
        const entries = await entriesOf(folder);
        const names = entries.map(({ name }) => name);
        const longest = (PATH_BYTES[platform] ?? Infinity) - Buffer.byteLength(root) - folder.length - 2;

        seen += entries.length;

        if (seen > maxEntries) {
            throw new LookEnded("too_many_entries");
        }

        if (names.some((name) => name.length >= longest)) {
            throw new LookEnded("path_too_deep");
        }

        const kind = await kindOf(folder, names, above);
        const isGit = (name: string): boolean => name.toLowerCase() === GIT_ENTRY;
        const isRepo = folder !== "" && names.some((name) => isGit(name));

        // A project may track such a set of files as an example; installed or cached, it is somebody's repository.
        if (isRepo || (kind === "rebuildable" && BARE_REPOSITORY.every((name) => names.includes(name)))) {
            contents.repositories += 1;
        }

        // Git for Windows goes through a junction as if it were a folder, and deletes what it leads to.
        if (kind === "rebuildable" && platform === "win32" && entries.some(({ isLink }) => isLink)) {
            throw new LookEnded("links_on_windows");
        }

        for (const { isFolder, name } of entries) {
            const raw = folder === "" ? name : `${folder}/${name}`;

            if (isFolder && !isGit(name) && !looked.has(raw)) {
                // eslint-disable-next-line no-await-in-loop -- one folder at a time keeps the count of what was seen exact
                await walk(raw, kind);
            } else if (!isFolder) {
                // eslint-disable-next-line no-await-in-loop -- as above
                await lookAt[kind](raw);
            }
        }
    };

    for (const name of ignored) {
        // Without the slash git ends a folder with: a path that ends in one leads through a link.
        const raw = Buffer.from(name.endsWith("/") ? name.slice(0, -1) : name).toString("latin1");

        // eslint-disable-next-line no-await-in-loop -- in turn, as above
        await (name.endsWith("/") ? walk(raw, "counted") : countFile(raw));
        looked.add(raw);
    }

    // Git writes a name in its own way at times (accents on macOS): such a folder is looked through again here, and never missed above.
    await walk("", "plain");

    return contents;
};
