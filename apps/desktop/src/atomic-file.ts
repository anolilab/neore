/**
 * The one way this app replaces a state file: a temporary file beside it, written and fsynced, renamed over it, and the folder fsynced so the
 * rename itself survives a power cut. A rename alone can reach the disk before the new file's bytes do, and the file is then empty after the
 * restart (the checkpoint index, the receipt log). Windows cannot open a folder to sync it and does not need to.
 *
 * Windows also refuses to replace a file that another program has open (a virus scanner, a backup), for as long as it is. The rename is tried again
 * for about two seconds, and the main process never stands still for it.
 */
import { closeSync, fsyncSync, openSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { open, rename, rm } from "node:fs/promises";
import path from "node:path";

/** What the async write uses of the file system: a test passes its own to see the order of the calls. */
export interface AtomicFs {
    open: (file: string, flags: string, mode?: number) => Promise<Pick<FileHandle, "close" | "sync" | "writeFile">>;
    rename: (from: string, to: string) => Promise<void>;
    rm: (file: string, options: { force: boolean }) => Promise<void>;
}

/** The same for {@link writeFileAtomicSync}. */
export interface AtomicSyncFs {
    closeSync: (fd: number) => void;
    fsyncSync: (fd: number) => void;
    openSync: (file: string, flags: string, mode?: number) => number;
    renameSync: (from: string, to: string) => void;
    rmSync: (file: string, options: { force: boolean }) => void;
    writeFileSync: (fd: number, content: string | Uint8Array) => void;
}

export interface AtomicOptions {
    /** The file's mode when it is made; the system's default when absent. */
    mode?: number;
    /** `process.platform` by default. */
    platform?: NodeJS.Platform;
}

/** The new file is in place, and only making its folder durable failed: the file holds the new content. */
export class ReplacedNotSyncedError extends Error {
    public constructor(cause: unknown) {
        super("the file was replaced but its folder could not be synced", { cause });
        this.name = "ReplacedNotSyncedError";
    }
}

const realFs: AtomicFs = { open: async (file, flags, mode) => await open(file, flags, mode), rename, rm };
const realSyncFs: AtomicSyncFs = { closeSync, fsyncSync, openSync, renameSync, rmSync, writeFileSync };

/** Folders some file systems will not open or sync: a quirk of the volume, not a lost write. */
const FOLDER_SYNC_UNSUPPORTED = new Set(["EBADF", "EINVAL", "EISDIR", "ENOTSUP", "EPERM"]);

/** The temporary files of the writes under way. */
const temporaries = new Set<string>();

/** What an open says of a temporary file that something is in the way of: the next name may be free. */
const IN_THE_WAY = new Set(["EACCES", "EBUSY", "EISDIR", "EPERM"]);
const MAX_SLOTS = 8;

/** The first name no other write has, so two of one file never share it: one that a crash left is used again, and they never pile up. */
const takeTemporary = (file: string): string => {
    for (let slot = 1; ; slot += 1) {
        const temporary = `${file}.${String(slot)}.tmp`;

        if (!temporaries.has(temporary)) {
            temporaries.add(temporary);

            return temporary;
        }
    }
};

/**
 * After a temporary file of `tried` could not be opened: whether the next name is worth a try. The names tried stay taken until one works, and for the rest of
 * the run then, as what is in the way there may stay.
 */
const triesNext = (tried: ReadonlyArray<string>, error: unknown): boolean => {
    if (tried.length < MAX_SLOTS && IN_THE_WAY.has((error as NodeJS.ErrnoException).code ?? "")) {
        return true;
    }

    for (const temporary of tried) {
        temporaries.delete(temporary);
    }

    return false;
};

const openTemporary = async (file: string, mode: number | undefined, fs: AtomicFs): Promise<{ handle: Awaited<ReturnType<AtomicFs["open"]>>; temporary: string }> => {
    const tried: string[] = [];

    for (;;) {
        const temporary = takeTemporary(file);

        tried.push(temporary);

        try {
            // eslint-disable-next-line no-await-in-loop -- one name after the other
            return { handle: await fs.open(temporary, "w", mode), temporary };
        } catch (error) {
            if (!triesNext(tried, error)) {
                throw error;
            }
        }
    }
};

const openTemporarySync = (file: string, mode: number | undefined, fs: AtomicSyncFs): { fd: number; temporary: string } => {
    const tried: string[] = [];

    for (;;) {
        const temporary = takeTemporary(file);

        tried.push(temporary);

        try {
            return { fd: fs.openSync(temporary, "w", mode), temporary };
        } catch (error) {
            if (!triesNext(tried, error)) {
                throw error;
            }
        }
    }
};

const unsupported = (error: unknown): boolean => FOLDER_SYNC_UNSUPPORTED.has((error as NodeJS.ErrnoException).code ?? "");

/** What Windows says of a file another program holds. */
const HELD = new Set(["EACCES", "EBUSY", "EPERM"]);
const RENAME_PAUSE_MS = 50;
/** Two seconds of them. */
const RENAME_TRIES = 40;

/** Whether waiting helps. It does not for a folder in the file's place or a read-only file, of which Windows says the same. */
const isHeld = (error: unknown, file: string, platform: NodeJS.Platform = process.platform): boolean => {
    if (platform !== "win32" || !HELD.has((error as NodeJS.ErrnoException).code ?? "")) {
        return false;
    }

    try {
        const target = statSync(file);

        // The owner's write bit: Windows has no other, and takes it from a read-only file.
        // eslint-disable-next-line no-bitwise -- a mode is a set of bits
        return target.isFile() && (target.mode & 0o200) !== 0;
    } catch {
        // Not there, so it is the temporary file that is held; or held so that not even this is said of it.
        return true;
    }
};

/** The caller waits, so writes it makes one after the other land in that order. */
const renameTrying = async (temporary: string, file: string, fs: AtomicFs, platform: NodeJS.Platform | undefined): Promise<void> => {
    for (let tries = 0; ; tries += 1) {
        try {
            // eslint-disable-next-line no-await-in-loop -- one try after the other
            await fs.rename(temporary, file);

            return;
        } catch (error) {
            if (tries === RENAME_TRIES || !isHeld(error, file, platform)) {
                throw error;
            }
        }

        // eslint-disable-next-line no-await-in-loop -- as above
        await new Promise((resolve) => {
            setTimeout(resolve, RENAME_PAUSE_MS);
        });
    }
};

/** Replaces `file` with `content`, whole or not at all. The folder must exist. Throws {@link ReplacedNotSyncedError} when only the last step failed. */
export const writeFileAtomic = async (file: string, content: string | Uint8Array, options: AtomicOptions = {}, fs: AtomicFs = realFs): Promise<void> => {
    const { handle, temporary } = await openTemporary(file, options.mode, fs);

    try {
        try {
            await handle.writeFile(content);
            // On disk, not in the page cache: the rename must not be able to land before the bytes do.
            await handle.sync();
        } finally {
            await handle.close();
        }

        await renameTrying(temporary, file, fs, options.platform);
        temporaries.delete(temporary);
    } catch (error) {
        try {
            await fs.rm(temporary, { force: true });
            temporaries.delete(temporary);
        } catch {
            // The leftover is a temporary file, and its name stays taken; the error that matters is the write's.
        }

        throw error;
    }

    if ((options.platform ?? process.platform) === "win32") {
        return;
    }

    try {
        const directory = await fs.open(path.dirname(file), "r");

        try {
            await directory.sync();
        } finally {
            await directory.close();
        }
    } catch (error) {
        if (!unsupported(error)) {
            throw new ReplacedNotSyncedError(error);
        }
    }
};

/** The number of the last synchronous write, and of the newest one of each file that is on disk. */
const writes = { landed: new Map<string, number>(), last: 0 };

/** Tries `land` until it works or its time is up, and once more as the app quits. */
const landLater = (file: string, land: () => void, drop: () => void, platform: NodeJS.Platform | undefined): void => {
    let tries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const attempt = (isLast: boolean): void => {
        try {
            land();
        } catch (error) {
            if (!isLast && isHeld(error, file, platform)) {
                wait();

                return;
            }

            drop();
            console.error(`[neore-desktop] ${path.basename(file)} was not saved: another program holds it (${(error as NodeJS.ErrnoException).code ?? "unknown"})`);
        }

        clearTimeout(timer);
        process.off("exit", tryOnQuit);
    };
    const wait = (): void => {
        tries += 1;
        timer = setTimeout(attempt, RENAME_PAUSE_MS, tries === RENAME_TRIES);
    };
    const tryOnQuit = (): void => attempt(true);

    process.once("exit", tryOnQuit);
    wait();
};

/**
 * As {@link writeFileAtomic}, for the places that write on a timer or at quit, where nothing can be awaited. A file that is held is replaced
 * after the return, and a failure of that is only logged.
 */
export const writeFileAtomicSync = (file: string, content: string | Uint8Array, options: AtomicOptions = {}, fs: AtomicSyncFs = realSyncFs): void => {
    const { fd, temporary } = openTemporarySync(file, options.mode, fs);

    writes.last += 1;

    const number = writes.last;
    const drop = (): void => {
        try {
            fs.rmSync(temporary, { force: true });
            temporaries.delete(temporary);
        } catch {
            // The leftover is a temporary file, and its name stays taken; the error that matters is the write's.
        }
    };
    /** An older state never lands over a newer one, and gives way only once that one is there. */
    const land = (): void => {
        if ((writes.landed.get(file) ?? 0) > number) {
            drop();

            return;
        }

        fs.renameSync(temporary, file);
        writes.landed.set(file, number);
        temporaries.delete(temporary);
    };

    try {
        try {
            fs.writeFileSync(fd, content);
            fs.fsyncSync(fd);
        } finally {
            fs.closeSync(fd);
        }
    } catch (error) {
        drop();

        throw error;
    }

    try {
        land();
    } catch (error) {
        if (isHeld(error, file, options.platform)) {
            landLater(file, land, drop, options.platform);

            return;
        }

        drop();

        throw error;
    }

    if ((options.platform ?? process.platform) === "win32") {
        return;
    }

    try {
        const directory = fs.openSync(path.dirname(file), "r");

        try {
            fs.fsyncSync(directory);
        } finally {
            fs.closeSync(directory);
        }
    } catch (error) {
        if (!unsupported(error)) {
            throw new ReplacedNotSyncedError(error);
        }
    }
};
