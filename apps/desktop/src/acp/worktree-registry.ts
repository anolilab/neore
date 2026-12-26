import type { AcpView, AcpWorktree } from "./types";
import type { ContainerIdentity, Inspection, RemoveResult } from "./worktree";
import { dropEmptyContainer, removeWorktree, WorktreeRefused } from "./worktree";
import type { WorktreeLocks } from "./worktree-locks";
import { folderKey, worktreeKey } from "./worktree-locks";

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
export const registeredWorktree = (view: Pick<AcpView, "worktrees">, folderId: string, id: string): AcpWorktree | undefined =>
    view.worktrees?.find((candidate) => candidate.folderId === folderId && candidate.id === id);

/** The approval of a folder, by the id the core lists it under. */
export const approvalOf = (view: Pick<AcpView, "consents">, folderId: string): AcpView["consents"][number] | undefined =>
    view.consents.find((candidate) => candidate.folderId === folderId);

interface RemoveRegisteredOptions {
    /**
     * Runs inside the worktree's lock, once the outcome is known and before the lock is given up, for what must happen before anything else can
     * start in or remove that worktree (telling the backend what became of it). It never changes the outcome: a failure is the caller's to log.
     */
    after?: (outcome: RemovalOutcome, worktree: AcpWorktree) => Promise<void>;

    /**
     * Runs inside the lock, once nothing runs in the worktree, before it is looked at for removal: a refusal (its message) ends the removal, nothing
     * else changes the outcome. "Commit to the branch and remove" saves the work here, so the whole of it is one hold of the lock.
     */
    before?: (worktree: AcpWorktree, folderPath: string) => Promise<string | undefined>;
    /** Takes the empty container of the repository's worktrees away once its last one is gone; tests swap it. */
    dropContainer?: (folderPath: string, recorded: ContainerIdentity) => Promise<void>;
    /** Whether the person chose to keep the worktree. Asked inside the lock, so a Keep that was made while the removal waited for it is seen. Only the cleanup asks; the window's Remove is the person's later word. */
    kept?: (worktree: AcpWorktree) => Promise<boolean>;
    /** The locks of the worktree and of its repository's folder, shared with a start in it; absent only in a test that has no second party. */
    locks?: WorktreeLocks;
    remove?: Removal;
    /** Whether a session or a commit works in the worktree now. Asked inside the lock, so a start that held it has registered its session. */
    running?: (worktree: AcpWorktree) => boolean;
}

/**
 * Removes one registered worktree from disk when it is clean, and then from the registry. The window names the folder and the id,
 * nothing else: the path, the container identity and the repository come from the core's own list. The branch is never deleted.
 * A folder that is gone is only forgotten.
 */
export const removeRegistered = async (core: RegistryCore, folderId: string, id: string, options: RemoveRegisteredOptions = {}): Promise<RemovalOutcome> => {
    const { locks } = options;

    /**
     * Takes the worktree out of the registry and, when it was the repository's last, its empty container with it (the registry holds its identity
     * no longer). Under the repository's lock, which a start that makes a worktree there also takes: the container is shared, and only this part of
     * a removal touches it, so the git work and the commit before it hold nothing of the repository.
     */
    const forgetWorktree = async (worktree: AcpWorktree, folderPath: string): Promise<void> => {
        const forget = async (): Promise<void> => {
            core.acpWorktreeUnregister(folderId, id);

            if (!(JSON.parse(core.acpView()) as AcpView).worktrees?.some((other) => other.folderId === folderId)) {
                await (options.dropContainer ?? dropEmptyContainer)(folderPath, { dev: worktree.containerDev, ino: worktree.containerIno });
            }
        };

        await (locks === undefined ? forget() : locks.run(folderKey(folderId), forget));
    };

    const work = async (): Promise<RemovalOutcome> => {
        const view = JSON.parse(core.acpView()) as AcpView;
        const worktree = registeredWorktree(view, folderId, id);
        const consent = approvalOf(view, folderId);

        if (worktree === undefined || consent === undefined) {
            return { message: "That worktree is not registered.", status: "refused" };
        }

        if (options.running?.(worktree) === true) {
            return { message: "A coding agent or a commit is running in that worktree. Wait for it, or stop it first.", status: "refused" };
        }

        if ((await options.kept?.(worktree)) === true) {
            return { message: "The person chose to keep that worktree.", status: "refused" };
        }

        const refusal = await options.before?.(worktree, consent.folderPath);

        if (refusal !== undefined) {
            return { message: refusal, status: "refused" };
        }

        let result: RemoveResult;

        try {
            result = await (options.remove ?? removeWorktree)({
                container: { dev: worktree.containerDev, ino: worktree.containerIno },
                folderPath: consent.folderPath,
                id,
            });
        } catch (error) {
            if (error instanceof WorktreeRefused) {
                return { message: error.message, status: "refused" };
            }

            throw error;
        }

        let outcome: RemovalOutcome;

        if (result.status === "kept") {
            outcome = { message: keptMessage(result.inspection), status: "kept" };
        } else {
            outcome = { status: result.status };
            await forgetWorktree(worktree, consent.folderPath);
        }

        await options.after?.(outcome, worktree);

        return outcome;
    };

    // The worktree's own lock outside, the repository's inside: a start takes them in the same order.
    return locks === undefined ? await work() : await locks.run(worktreeKey(folderId, id), work);
};
