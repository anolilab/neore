import type { AcpView, AcpWorktree } from "./types";
import type { ContainerIdentity, Inspection, RemovalState, RemoveResult, UnreadableReason, WorktreeRequest } from "./worktree";
import { dropEmptyContainer, removeWorktree, settleRemoval, WorktreeRefused } from "./worktree";
import type { WorktreeLocks } from "./worktree-locks";
import { folderKey, worktreeKey } from "./worktree-locks";
import type { WorktreeHead } from "./worktree-save";

/** The part of the core the removal needs. */
export interface RegistryCore {
    acpView: () => string;

    /**
     * Marks a worktree whose folder git is about to delete, or takes the mark back: a marked one runs no session and takes none of the folder's ten places. The
     * branch and the commit its work is on, when they were read, are kept with the mark and go with it.
     */
    acpWorktreeRemoving: (folderId: string, id: string, isRemoving: boolean, branch?: string, commit?: string) => boolean;
    acpWorktreeUnregister: (folderId: string, id: string) => boolean;
}

export type Removal = (request: Parameters<typeof removeWorktree>[0]) => Promise<RemoveResult>;

/** What the window shows after "Remove": fixed phrases and counts, never a path or a line of git's output. */
export type RemovalOutcome =
    /** `blocked`: something other than unsaved work stands in the way. `stopped`: git deleted only a part of the folder. `refused`: the worktree was not looked at. */
    { message: string; status: "blocked" | "kept" | "refused" | "stopped" } | { status: "missing" | "removed" };

const IN_USE = "A program is running in that worktree, such as a terminal or a development server. Close it first.";
const REMOVE_FAILED = "Git refused to remove the worktree. It may be locked in git, or something in it changed just then.";

export const STILL_REMOVING = "Removing it was interrupted, and git may still be deleting it. The next cleanup looks again.";

/** What the person is told of a folder that git deleted only a part of. The app deletes nothing by itself, so the rest is theirs. */
const HALF_REMOVED =
    "Removing it stopped halfway. Everything that was committed is on its branch. What is left of the folder is not a worktree any more: take out what you need, then delete it yourself.";

/** The reasons a person can do something about; any other is said in general. */
const UNREADABLE_BECAUSE: Partial<Record<UnreadableReason, string>> = {
    folder_locked: "Kept: a folder in it cannot be opened or changed by this account.",
    links_on_windows: "Kept: its installed packages hold links to other folders, which git would delete through on Windows.",
    mounted: "Kept: a disk or another folder is mounted in it.",
    path_too_deep: "Kept: a path in it is longer than this system takes.",
    programs_unknown: "Kept: it could not be told whether a program is running in it.",
    too_many_entries: "Kept: it holds more files than this app looks through.",
};

const plural = (count: number, one: string, many: string): string => `${String(count)} ${count === 1 ? one : many}`;

/** Why a worktree was kept, from what the inspection counted. */
export const keptMessage = (inspection: Inspection): string => {
    if (inspection.status === "unreadable") {
        return UNREADABLE_BECAUSE[inspection.reason] ?? "Kept: the worktree could not be checked for unsaved work.";
    }

    if (inspection.status !== "unsaved") {
        return "Kept.";
    }

    const parts = [
        inspection.tracked > 0 && plural(inspection.tracked, "changed file", "changed files"),
        inspection.untracked > 0 && plural(inspection.untracked, "new file", "new files"),
        inspection.ignoredFiles > 0 && `${plural(inspection.ignoredFiles, "ignored file", "ignored files")} with content`,
        inspection.repositories > 0 && plural(inspection.repositories, "git repository of its own", "git repositories of their own"),
        inspection.hidden > 0 && plural(inspection.hidden, "hidden change", "hidden changes"),
        inspection.inProgress && "a merge, rebase or similar in progress",
        inspection.unreachable && "a commit no branch holds",
    ].filter((part): part is string => part !== false);

    return `Kept: it holds unsaved work (${parts.join(", ")}). Save or discard it in the folder first.`;
};

/** What a removal means to the person. */
const outcomeOf = (result: RemoveResult): RemovalOutcome => {
    switch (result.status) {
        case "in_use": {
            return { message: IN_USE, status: "blocked" };
        }
        case "kept": {
            return { message: keptMessage(result.inspection), status: "kept" };
        }
        case "stopped": {
            return { message: HALF_REMOVED, status: "stopped" };
        }
        default: {
            return { status: result.status };
        }
    }
};

/** How many of a folder's ten places these worktrees take: one that git deleted only a part of takes none. */
export const placesTaken = (worktrees: ReadonlyArray<AcpWorktree>): number => worktrees.filter(({ removing }) => removing !== true).length;

/** The worktree the core lists under this folder id and worktree id. */
export const registeredWorktree = (view: Pick<AcpView, "worktrees">, folderId: string, id: string): AcpWorktree | undefined =>
    view.worktrees?.find((candidate) => candidate.folderId === folderId && candidate.id === id);

/** The approval of a folder, by the id the core lists it under. */
export const approvalOf = (view: Pick<AcpView, "consents">, folderId: string): AcpView["consents"][number] | undefined =>
    view.consents.find((candidate) => candidate.folderId === folderId);

export interface RemoveRegisteredOptions {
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

    /**
     * Runs inside the lock once the folder is gone, before the registry forgets the worktree: the last moment at which what has to be told of it can be written
     * down with the app going down at any time.
     */
    gone?: (worktree: AcpWorktree, outcome: RemovalOutcome) => Promise<void>;
    /** Whether the person chose to keep the worktree. Asked inside the lock, so a Keep that was made while the removal waited for it is seen. Only the cleanup asks; the window's Remove is the person's later word. */
    kept?: (worktree: AcpWorktree) => Promise<boolean>;
    /** The locks of the worktree and of its repository's folder, shared with a start in it; absent only in a test that has no second party. */
    locks?: WorktreeLocks;
    /** Only finds out what became of a removal that was begun before: a worktree that is whole goes back to the person and is not removed. */
    onlySettle?: boolean;

    /**
     * Runs inside the lock before anything else is done or looked at, also for a worktree whose removal was begun before: a refusal (its message) ends the
     * removal. A retire ends the chat's agent here, once it has judged that it may.
     */
    prepare?: (worktree: AcpWorktree) => Promise<string | undefined>;
    remove?: Removal;
    /** Whether a session or a commit works in the worktree now. Asked inside the lock, so a start that held it has registered its session. */
    running?: (worktree: AcpWorktree) => boolean;
    /** Says what became of a removal that was begun before; tests swap it. */
    settle?: (request: WorktreeRequest) => Promise<RemovalState>;
    /** The branch and the commit the work is on, once they are known: written down with the mark that git begins to delete. */
    work?: () => WorktreeHead | undefined;
}

/**
 * Finds out what became of a removal that was begun before, and gives a worktree that is whole back to the person. The outcome when the removal at hand
 * ends here: while the mark stands the folder belongs to the removal that set it, and nothing is committed or deleted there.
 */
const settleBegun = async (core: RegistryCore, worktree: AcpWorktree, request: WorktreeRequest, options: RemoveRegisteredOptions): Promise<RemovalOutcome | undefined> => {
    const state = await (options.settle ?? settleRemoval)(request);

    if (state === "leftovers" || state === "waiting") {
        const unsettled: RemovalOutcome = state === "leftovers" ? { message: HALF_REMOVED, status: "stopped" } : { message: STILL_REMOVING, status: "blocked" };

        await options.after?.(unsettled, worktree);

        return unsettled;
    }

    if (state === "missing") {
        return undefined;
    }

    core.acpWorktreeRemoving(worktree.folderId, worktree.id, false);

    return options.onlySettle === true ? { message: "That worktree is whole again.", status: "refused" } : undefined;
};

/** What holds a whole worktree back before it is looked at: something works there, or the person's own word. */
const standsInTheWay = async (worktree: AcpWorktree, { kept, running }: RemoveRegisteredOptions): Promise<string | undefined> => {
    if (running?.(worktree) === true) {
        return "A coding agent or a commit is running in that worktree. Wait for it, or stop it first.";
    }

    return (await kept?.(worktree)) === true ? "The person chose to keep that worktree." : undefined;
};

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

        const unprepared = await options.prepare?.(worktree);

        if (unprepared !== undefined) {
            return { message: unprepared, status: "refused" };
        }

        const request = { container: { dev: worktree.containerDev, ino: worktree.containerIno }, folderPath: consent.folderPath, id };

        const unsettled = worktree.removing === true ? await settleBegun(core, worktree, request, options) : undefined;

        if (unsettled !== undefined) {
            return unsettled;
        }

        const refusal = (await standsInTheWay(worktree, options)) ?? (await options.before?.(worktree, consent.folderPath));

        if (refusal !== undefined) {
            return { message: refusal, status: "refused" };
        }

        let result: RemoveResult;
        let begun = false;

        try {
            result = await (options.remove ?? removeWorktree)({
                ...request,
                onBegin: () => {
                    begun = true;

                    const head = options.work?.();

                    core.acpWorktreeRemoving(folderId, id, true, ...(head === undefined ? [] : [head.branch, head.commit]));
                },
            });
        } catch (error) {
            if (!(error instanceof WorktreeRefused)) {
                throw error;
            }

            // The mark comes back only where git provably deleted nothing: it refused, or it never started (and this call is the one that marked it: an
            // entry marked by an earlier removal may be half deleted). Any other failure may have come after a first deletion.
            if (error.reason === "remove_failed" || (begun && error.reason === "git_missing")) {
                core.acpWorktreeRemoving(folderId, id, false);
            }

            const blocked: RemovalOutcome = { message: error.reason === "remove_failed" ? REMOVE_FAILED : error.message, status: "blocked" };

            await options.after?.(blocked, worktree);

            return blocked;
        }

        const outcome = outcomeOf(result);

        if (outcome.status === "missing" || outcome.status === "removed") {
            await options.gone?.(worktree, outcome);
            await forgetWorktree(worktree, consent.folderPath);
        }

        await options.after?.(outcome, worktree);

        return outcome;
    };

    // The worktree's own lock outside, the repository's inside: a start takes them in the same order.
    return locks === undefined ? await work() : await locks.run(worktreeKey(folderId, id), work);
};
