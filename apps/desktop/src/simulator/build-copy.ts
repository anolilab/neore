/**
 * The build an agent asks to install. The person is shown a path; what is installed has to be what lay there then. So its files are listed
 * when the person is asked, and copied from open handles that are checked against that list, into a folder of the app's own. The tools get
 * the copy. A link in a build is refused: it could lead to a file outside the shared folder.
 */
import { randomUUID } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { constants, rmSync } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { chmod, lstat, mkdir, open, readdir, rm } from "node:fs/promises";
import path from "node:path";

import { SimulatorError } from "./simulator-error.js";

const MAX_FILES = 20_000;
const MAX_BYTES = 2n * 1024n * 1024n * 1024n;
const CHUNK = 1024 * 1024;

interface BuildFile {
    identity: string;
    isExecutable: boolean;
    /** Relative to the build; empty for a build that is one file. */
    name: string;
}

export interface Build {
    bytes: number;
    files: BuildFile[];
    folders: string[];
    path: string;
}

const CHANGED = "The build changed after the user was asked, so it was not installed. Ask again.";

/** The time of the last change of the file's record cannot be set back, unlike the one of its content. */
const identityOf = (stats: BigIntStats): string => [stats.dev, stats.ino, stats.size, stats.mtimeNs, stats.ctimeNs].join(":");

export const readBuild = async (root: string): Promise<Build> => {
    const build: Build = { bytes: 0, files: [], folders: [], path: root };
    let bytes = 0n;
    const waiting = [""];

    while (waiting.length > 0) {
        const name = waiting.pop() as string;
        // eslint-disable-next-line no-await-in-loop -- one walk, bounded as it goes
        const stats = await lstat(path.join(root, name), { bigint: true });

        if (stats.isDirectory()) {
            build.folders.push(name);
            // eslint-disable-next-line no-await-in-loop -- as above
            const entries = await readdir(path.join(root, name));

            waiting.push(...entries.map((entry) => path.join(name, entry)));
        } else if (stats.isFile()) {
            bytes += stats.size;
            // eslint-disable-next-line no-bitwise -- the owner's bit of the mode
            build.files.push({ identity: identityOf(stats), isExecutable: (stats.mode & 0o100n) !== 0n, name });
        } else {
            throw new SimulatorError("The build has a link or a special file in it, and is not installed.");
        }

        if (build.files.length + build.folders.length + waiting.length > MAX_FILES || bytes > MAX_BYTES) {
            throw new SimulatorError("The build is too large to install from here.");
        }
    }

    return { ...build, bytes: Number(bytes) };
};

/** Opens a file of the build as it was listed, and no other that took its place: before `use` and after it. */
export const readListed = async <Result>(build: Build, name: string, use: (file: FileHandle, size: number) => Promise<Result>): Promise<Result> => {
    const listed = build.files.find((file) => file.name === name);

    if (listed === undefined) {
        throw new Error("no such file in the build");
    }

    const file = await openFile(path.join(build.path, name));

    try {
        const check = async (): Promise<number> => {
            const stats = await file.stat({ bigint: true });

            if (identityOf(stats) !== listed.identity) {
                throw new SimulatorError(CHANGED);
            }

            return Number(stats.size);
        };
        const result = await use(file, await check());

        // Once more: what was written while it was read shows here.
        await check();

        return result;
    } finally {
        await file.close();
    }
};

const openFile = async (file: string): Promise<FileHandle> => {
    try {
        // Never through a link, and never waiting for a pipe.
        // eslint-disable-next-line no-bitwise -- the flags of open(2)
        return await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    } catch {
        throw new SimulatorError(CHANGED);
    }
};

const copyTo = async (source: FileHandle, to: string, isExecutable: boolean): Promise<void> => {
    const target = await open(to, "wx", isExecutable ? 0o700 : 0o600);

    try {
        const buffer = Buffer.alloc(CHUNK);

        for (;;) {
            // eslint-disable-next-line no-await-in-loop -- one piece after the other
            const { bytesRead } = await source.read(buffer, 0, CHUNK);

            if (bytesRead === 0) {
                break;
            }

            // eslint-disable-next-line no-await-in-loop -- as above
            await target.writeFile(buffer.subarray(0, bytesRead));
        }
    } finally {
        await target.close();
    }
};

/** Copies the build as it was listed and hands the copy to `use`. The copy is gone when this returns. */
export const withBuildCopy = async (build: Build, folder: string, use: (copy: string) => Promise<void>): Promise<void> => {
    const own = path.join(folder, randomUUID());
    // The name is the build's own, in a folder of ours: a tool sees a path that starts with ours.
    const copy = path.join(own, path.basename(build.path));

    await mkdir(own, { mode: 0o700, recursive: true });
    await chmod(folder, 0o700);

    try {
        for (const name of build.folders) {
            // eslint-disable-next-line no-await-in-loop -- a folder before what is in it
            await mkdir(path.join(copy, name), { mode: 0o700, recursive: true });
        }

        for (const { isExecutable, name } of build.files) {
            // eslint-disable-next-line no-await-in-loop -- one at a time, or a large build opens thousands of files
            await readListed(build, name, async (source) => await copyTo(source, path.join(copy, name), isExecutable));
        }

        await use(copy);
    } finally {
        await rm(own, { force: true, recursive: true });
    }
};

/** What a crash left behind. */
export const clearBuildCopies = (folder: string): void => {
    rmSync(folder, { force: true, recursive: true });
};
