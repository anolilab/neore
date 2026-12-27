import type { DeviceCore } from "../../device/types";
import type { CheckpointRoot, Expect, Stamp } from "./types";

/** A write the confined writer refused. `phrase` is its fixed word (`changed`, `denied`, `outside_folder`, `secret`, `path`, `io`, `not_enabled`, ...). */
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
    /**
     * Puts back the file a cut-off write (`isReplaced`) or removal of this path left aside: only the one that is `was`, and only while nothing has
     * the name. Refused with `changed` when that file is there and may not go back.
     */
    putBack: (relativePath: string, was: Stamp, isReplaced: boolean) => boolean;
    remove: (relativePath: string, expect: Expect) => void;
    removeEmptyDir: (relativePath: string) => void;
    stat: (relativePath: string) => Stamp | null;
    writeFile: (relativePath: string, bytes: Buffer, executable: boolean, expect: Expect) => void;
    writeLink: (relativePath: string, target: string, expect: Expect) => void;
}

export const expectText = (expect: Expect): string => (typeof expect === "string" ? expect : JSON.stringify(expect.is));

type WriterCore = Pick<DeviceCore, "checkpointPutBack" | "checkpointRemove" | "checkpointRemoveEmptyDir" | "checkpointStat" | "checkpointWriteFile" | "checkpointWriteLink">;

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
        putBack: (relativePath, was, isReplaced) => call(() => core.checkpointPutBack(root.folderId, root.worktreeId, relativePath, expectText({ is: was }), isReplaced)),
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
