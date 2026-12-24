import type { SourceLook } from "./enumerate";
import type { MoveCore } from "./environment";

/** What the core read of a name without following it (`Observed` in `device-core/src/fs/writer.rs`): the digest is of a file's bytes or a link's target text. */
export interface Observed {
    hardLinked: boolean;
    kind: "dir" | "file" | "link" | "other";
    /** Permission bits, `0o777` at most. */
    mode: number;
    sha256: string;
    size: number;
}

/** The core refused a file step with its fixed word (`changed`, `outside_folder`, `too_large`, `path`, `secret`, `io`, `not_enabled`, ...). */
export class MoveFileRefused extends Error {
    public readonly phrase: string;

    public constructor(phrase: string) {
        super(phrase);
        this.name = "MoveFileRefused";
        this.phrase = phrase;
    }
}

/**
 * Every file step of a move for one worktree: the core opens each component below both roots without following a link, takes the roots from
 * the approval by these ids, and there is no other way this module touches a file of the folder or of the worktree.
 */
export interface MoveFiles {
    /** Copies the file or link from the approved folder into the worktree, byte for byte and mode for mode, only while the source is the one the plan saw (`changed` otherwise); what was read from the source comes back. */
    copy: (relativePath: string, source: SourceLook) => Promise<Observed>;
    /** What the name is in the approved folder (`folder`) or in the worktree; `undefined` when nothing is there. */
    observe: (root: "folder" | "worktree", relativePath: string) => Promise<Observed | undefined>;
    remove: (relativePath: string) => Promise<void>;
    removeEmptyDir: (relativePath: string) => Promise<void>;
}

const call = async <Result>(work: () => Promise<Result> | Result): Promise<Result> => {
    try {
        return await work();
    } catch (error) {
        throw new MoveFileRefused(error instanceof Error ? error.message : "io");
    }
};

export const coreFiles = (core: MoveCore, folderId: string, worktreeId: string): MoveFiles => {
    return {
        copy: async (relativePath, source) => JSON.parse(await call(async () => await core.acpMoveCopyAsync(folderId, worktreeId, relativePath, JSON.stringify(source)))) as Observed,
        observe: async (root, relativePath) => {
            const text = await call(async () => await core.acpMoveObserveAsync(folderId, root === "folder" ? undefined : worktreeId, relativePath));

            return (JSON.parse(text) as Observed | null) ?? undefined;
        },
        remove: async (relativePath) => {
            await call(() => {
                core.acpMoveRemove(folderId, worktreeId, relativePath);
            });
        },
        removeEmptyDir: async (relativePath) => {
            await call(() => {
                core.acpMoveRemoveEmptyDir(folderId, worktreeId, relativePath);
            });
        },
    };
};
