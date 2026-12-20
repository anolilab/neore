import { lstat, readlink } from "node:fs/promises";
import path from "node:path";

import type { DeviceCore } from "../../device/types";
import { modeOf, readRegular } from "./capture";
import { orUndefined } from "./quiet";
import type { Entry } from "./tree";
import { blobOid } from "./tree";
import type { CheckpointRoot, Expect, Stamp } from "./types";

/** A write the confined writer refused. `phrase` is its fixed word (`changed`, `outside_folder`, `secret`, `path`, `io`, `not_enabled`, ...). */
export class WriteRefused extends Error {
    public readonly phrase: string;

    public constructor(phrase: string) {
        super(phrase);
        this.phrase = phrase;
    }
}

/**
 * Every change a restore makes to the person's folder goes through this: the Rust confined writer (`device-core/src/fs/writer.rs`), which
 * opens each component below the root without following a link and replaces a file by renaming a new one over it. There is no other writer.
 */
export interface RootWriter {
    remove: (relativePath: string, expect: Expect) => void;
    removeEmptyDir: (relativePath: string) => void;
    stat: (relativePath: string) => Stamp | null;
    writeFile: (relativePath: string, bytes: Buffer, executable: boolean, expect: Expect) => void;
    writeLink: (relativePath: string, target: string, expect: Expect) => void;
}

export const expectText = (expect: Expect): string => (typeof expect === "string" ? expect : JSON.stringify(expect.is));

type WriterCore = Pick<DeviceCore, "checkpointRemove" | "checkpointRemoveEmptyDir" | "checkpointStat" | "checkpointWriteFile" | "checkpointWriteLink">;

/** The core's writer for one root. The core takes the folder from the approval by these ids and refuses when the folder's switch is off. */
export const coreWriter = (core: WriterCore, root: Pick<CheckpointRoot, "folderId" | "worktreeId">): RootWriter => {
    const call = <Result>(work: () => Result): Result => {
        try {
            return work();
        } catch (error) {
            throw new WriteRefused(error instanceof Error ? error.message : "io");
        }
    };

    return {
        remove: (relativePath, expect) => {
            call(() => core.checkpointRemove(root.folderId, root.worktreeId, relativePath, expectText(expect)));
        },
        removeEmptyDir: (relativePath) => {
            call(() => core.checkpointRemoveEmptyDir(root.folderId, root.worktreeId, relativePath));
        },
        stat: (relativePath) => {
            const text = call(() => core.checkpointStat(root.folderId, root.worktreeId, relativePath));

            return text === null ? null : (JSON.parse(text) as Stamp);
        },
        writeFile: (relativePath, bytes, executable, expect) => {
            call(() => core.checkpointWriteFile(root.folderId, root.worktreeId, relativePath, bytes, executable, expectText(expect)));
        },
        writeLink: (relativePath, target, expect) => {
            call(() => core.checkpointWriteLink(root.folderId, root.worktreeId, relativePath, target, expectText(expect)));
        },
    };
};

/** What a path is on disk now as a recorded entry (mode and blob id), or `undefined` when nothing readable is there. Reads, never writes. */
export const entryOnDisk = async (root: string, relativePath: string): Promise<Entry | undefined> => {
    const abs = path.join(root, relativePath);
    const info = await orUndefined(async () => await lstat(abs, { bigint: true }));

    if (info === undefined) {
        return undefined;
    }

    if (info.isSymbolicLink()) {
        const target = await orUndefined(async () => await readlink(abs, { encoding: "buffer" }));

        return target === undefined ? undefined : { mode: "120000", oid: blobOid(target) };
    }

    if (!info.isFile()) {
        return undefined;
    }

    const bytes = await readRegular(abs, info);

    return bytes === undefined ? undefined : { mode: modeOf(info.mode), oid: blobOid(bytes) };
};
