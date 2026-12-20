import type { AcpView, AcpWorktree } from "./types";
import type { Inspection, RemoveResult } from "./worktree";
import { removeWorktree, WorktreeRefused } from "./worktree";

/** The part of the core the removal needs. */
export interface RegistryCore {
    acpView: () => string;
    acpWorktreeUnregister: (folderId: string, id: string) => boolean;
}

export type Removal = (request: Parameters<typeof removeWorktree>[0]) => Promise<RemoveResult>;

/** What the window shows after "Remove": fixed phrases and counts, never a path or a line of git's output. */
export type RemovalOutcome = { message: string; status: "kept" | "refused" } | { status: "missing" | "removed" };

const plural = (count: number, one: string, many: string): string => `${String(count)} ${count === 1 ? one : many}`;

/** Why a worktree was kept, from what the inspection counted. */
export const keptMessage = (inspection: Inspection): string => {
    if (inspection.status === "unreadable") {
        return "Kept: the worktree could not be checked for unsaved work.";
    }

    if (inspection.status !== "unsaved") {
        return "Kept.";
    }

    const parts = [
        inspection.tracked > 0 && plural(inspection.tracked, "changed file", "changed files"),
        inspection.untracked > 0 && plural(inspection.untracked, "new file", "new files"),
        inspection.ignoredFiles > 0 && `${plural(inspection.ignoredFiles, "ignored file", "ignored files")} with content`,
        inspection.hidden > 0 && plural(inspection.hidden, "hidden change", "hidden changes"),
        inspection.inProgress && "a merge, rebase or similar in progress",
        inspection.unreachable && "a commit no branch holds",
    ].filter((part): part is string => part !== false);

    return `Kept: it holds unsaved work (${parts.join(", ")}). Save or discard it in the folder first.`;
};

/** The worktree the core lists under this folder id and worktree id. */
export const registeredWorktree = (view: AcpView, folderId: string, id: string): AcpWorktree | undefined =>
    view.worktrees?.find((candidate) => candidate.folderId === folderId && candidate.id === id);

/**
 * Removes one registered worktree from disk when it is clean, and then from the registry. The window names the folder and the id,
 * nothing else: the path, the container identity and the repository come from the core's own list. The branch is never deleted.
 * A folder that is gone is only forgotten.
 */
export const removeRegistered = async (
    core: RegistryCore,
    folderId: string,
    id: string,
    options: { remove?: Removal; running?: (worktree: AcpWorktree) => boolean } = {},
): Promise<RemovalOutcome> => {
    const view = JSON.parse(core.acpView()) as AcpView;
    const worktree = registeredWorktree(view, folderId, id);
    const consent = view.consents.find((candidate) => candidate.folderId === folderId);

    if (worktree === undefined || consent === undefined) {
        return { message: "That worktree is not registered.", status: "refused" };
    }

    if (options.running?.(worktree) === true) {
        return { message: "A coding agent or a commit is running in that worktree. Wait for it, or stop it first.", status: "refused" };
    }

    let result: RemoveResult;

    try {
        result = await (options.remove ?? removeWorktree)({ container: { dev: worktree.containerDev, ino: worktree.containerIno }, folderPath: consent.folderPath, id });
    } catch (error) {
        if (error instanceof WorktreeRefused) {
            return { message: error.message, status: "refused" };
        }

        throw error;
    }

    if (result.status === "kept") {
        return { message: keptMessage(result.inspection), status: "kept" };
    }

    core.acpWorktreeUnregister(folderId, id);

    return { status: result.status };
};
