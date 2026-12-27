import { lstat } from "node:fs/promises";

import type { AcpView } from "../types";
import { worktreePath } from "../worktree";
import { approvalOf, registeredWorktree } from "../worktree-registry";
import type { RootIds } from "./upkeep";

/** Whether nothing is at the path. A path that cannot be looked at is not known to be free. */
const isFree = async (target: string): Promise<boolean> => {
    try {
        await lstat(target);

        return false;
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === "ENOENT";
    }
};

/**
 * Whether the worktree of these ids is certainly gone, so that nothing can be restored to it. That the registry does not list it is not enough: a
 * settings file that could not be read lists none. Its folder must be approved and there (a disk that is not connected takes both away), and nothing
 * may be where the worktree was, nor under the name an undo gives it meanwhile.
 */
export const isWorktreeGone = async (view: Pick<AcpView, "consents" | "worktrees">, { folderId, worktreeId }: RootIds): Promise<boolean> => {
    const consent = approvalOf(view, folderId);

    if (worktreeId === undefined || consent === undefined || registeredWorktree(view, folderId, worktreeId) !== undefined) {
        return false;
    }

    try {
        const folder = await lstat(consent.folderPath);

        if (!folder.isDirectory()) {
            return false;
        }
    } catch {
        return false;
    }

    const root = worktreePath(consent.folderPath, worktreeId);

    return (await isFree(root)) && (await isFree(`${root}.undo`));
};
