/**
 * Finishing or undoing a restore the app stopped in, from the local window only. The window names a folder, a worktree and a restore by id and an
 * action; this finds the root in the core's own view, asks the person once in a native dialog (Cancel is the default), and runs the engine's `resume`,
 * which holds it to what an apply is held to. What comes back is a fixed sentence with counts, never a path or the text of a git or file error.
 */
import type { CheckpointRoot, Checkpoints } from "../acp/checkpoints";
import type { StopReason } from "../acp/checkpoints/types";
import type { AcpView } from "../acp/types";

/** `remove` deletes a restore record that cannot be read: nothing can be finished or undone for it. */
export type ResumeAction = "finish" | "remove" | "undo";

/** One restore the app stopped in. `undoable` is false for the restore an undo itself was cut short in: that is finished, never undone in turn. */
export interface InterruptedRestore {
    /** The file of a restore record that cannot be read. Such a record can only be removed. */
    file?: string;
    restoreId: string;
    undoable: boolean;
    worktreeId?: string;
}

export interface ResumeRequest {
    action: ResumeAction;
    folderId: string;
    restoreId: string;
    worktreeId?: string;
}

export interface ResumeResult {
    message: string;
    status: "done" | "refused";
}

export interface ResumeDependencies {
    checkpoints: Pick<Checkpoints, "blockedNow" | "removeUnreadable" | "resume">;
    /** One native question with Cancel as the default; resolves whether the person accepted. */
    confirm: (question: { accept: string; detail: string; message: string }) => Promise<boolean>;
    view: () => AcpView;
}

const REFUSED_WORDS: Record<string, string> = {
    checkpoint_gone: "That interrupted restore is no longer there.",
    interrupted: "A restore record in this folder cannot be read, so nothing is carried on until it is removed. Remove it from the list here.",
    not_enabled: "Turn on checkpoints for this folder first.",
    session_running: "A coding session or a commit is working in this folder. Try again when it has finished.",
};

const OTHER_REFUSAL = "The restore could not be carried on. It is still listed here.";

const STILL_LISTED = "The restore is still listed here.";

/** What a person can do about a restore that had to stop. No file is named: nothing here is a path. */
const STOPPED_WORDS: Readonly<Record<StopReason, string>> = {
    closed: `The folder cannot be opened now. Connect its drive, or allow this app to open it, and try again. ${STILL_LISTED}`,
    denied: `The folder of a file may not be read or changed. Allow it, and try again. ${STILL_LISTED}`,
    fault: OTHER_REFUSAL,
    in_the_way: `A link or another file is in the way of a file, or the folder of the file cannot be opened. Change that, and try again. ${STILL_LISTED}`,
    not_enabled: `Checkpoints were turned off for this folder. Turn them on, and try again. ${STILL_LISTED}`,
};

const files = (count: number): string => `${String(count)} ${count === 1 ? "file" : "files"}`;

/** The roots of every approved folder: the folder itself and each worktree made for it, found in the core's view and named by id. */
const rootsOf = (view: AcpView): (CheckpointRoot & { folderLabel: string })[] => {
    const seen = new Set<string>();
    const roots: (CheckpointRoot & { folderLabel: string })[] = [];

    const worktrees = view.worktrees ?? [];

    for (const consent of view.consents) {
        if (seen.has(consent.folderId)) {
            continue;
        }

        seen.add(consent.folderId);
        roots.push({ folderId: consent.folderId, folderLabel: consent.folderLabel, path: consent.folderPath });

        for (const worktree of worktrees) {
            if (worktree.folderId === consent.folderId) {
                roots.push({ folderId: consent.folderId, folderLabel: consent.folderLabel, path: worktree.path, worktreeId: worktree.id });
            }
        }
    }

    return roots;
};

/** The restores the app stopped in, by folder id. A folder with none is absent. Read when the window opens and after each change. */
export const interruptedRestores = async (checkpoints: Pick<Checkpoints, "interrupted" | "unreadable">, view: AcpView): Promise<Record<string, InterruptedRestore[]>> => {
    const found: Record<string, InterruptedRestore[]> = {};

    for (const root of rootsOf(view)) {
        // eslint-disable-next-line no-await-in-loop -- one store at a time: they are small and read from the same disk
        const journals = await checkpoints.interrupted(root);

        // eslint-disable-next-line no-await-in-loop -- as above
        const unreadable = await checkpoints.unreadable(root);
        const listed = found[root.folderId] ?? [];
        const where = root.worktreeId === undefined ? {} : { worktreeId: root.worktreeId };

        for (const journal of journals) {
            listed.push({ restoreId: journal.id, undoable: journal.undoOf === undefined, ...where });
        }

        for (const { file, id } of unreadable) {
            listed.push({ file, restoreId: id, undoable: false, ...where });
        }

        if (listed.length > 0) {
            found[root.folderId] = listed;
        }
    }

    return found;
};

const question = (action: ResumeAction, folderLabel: string): { accept: string; detail: string; message: string } => {
    if (action === "remove") {
        return {
            accept: "Remove it",
            detail:
                "The record of a restore the app stopped in cannot be read, so nothing can be finished or undone for it. Removing it lets new restores start and old checkpoints be let go again. If it was an unfinished restore, the files it had not put back stay as they are.",
            message: `Remove the restore record that cannot be read in “${folderLabel}”?`,
        };
    }

    return action === "finish"
        ? {
              accept: "Finish restore",
              detail:
                  "The app stopped while it was putting files back. This makes the file changes that were still left, and leaves a file as it is when it has changed since. Once it starts it cannot be stopped or taken back half-way. Afterwards you can restore to an earlier point again.",
              message: `Finish the interrupted restore in “${folderLabel}”?`,
          }
        : {
              accept: "Undo restore",
              detail:
                  "This puts back what the restore already changed, from the copy of the folder made just before it, and leaves a file as it is when it has changed since. Once it starts it cannot be stopped or taken back half-way.",
              message: `Undo the interrupted restore in “${folderLabel}”?`,
          };
};

/** The sentence a finished step ends with: what it did and how many files, and that files changed since were left alone. */
const doneWords = (action: ResumeAction, phrase: string, restored: number, skipped: number): string => {
    const counts = `${files(restored)} put ${action === "finish" ? "back" : "as they were"}, ${files(skipped)} left as they are`;

    // `outside_folder` too: a link or a file stands in the way of every file, and the restore is over.
    if (phrase !== "restored") {
        return `${action === "finish" ? "Restore finished" : "Restore undone"}, but some files changed since and were left as they are: ${counts}.`;
    }

    return `${action === "finish" ? "Restore finished" : "Restore undone"}: ${counts}.`;
};

/** Finishes or undoes one interrupted restore after the person confirms. Never throws: whatever goes wrong is a fixed sentence. */
export const resumeRestore = async (dependencies: ResumeDependencies, request: ResumeRequest): Promise<ResumeResult> => {
    const root = rootsOf(dependencies.view()).find((candidate) => candidate.folderId === request.folderId && candidate.worktreeId === request.worktreeId);

    if (root === undefined) {
        return { message: "That folder is not approved on this computer.", status: "refused" };
    }

    // Judged before the person is asked, so a question is never put for something that would be refused; the engine judges it again under the lock.
    const blocked = dependencies.checkpoints.blockedNow(root);

    if (blocked !== undefined) {
        return { message: REFUSED_WORDS[blocked] ?? OTHER_REFUSAL, status: "refused" };
    }

    if (!(await dependencies.confirm(question(request.action, root.folderLabel)))) {
        return { message: "Cancelled.", status: "refused" };
    }

    if (request.action === "remove") {
        try {
            return (await dependencies.checkpoints.removeUnreadable(root, request.restoreId))
                ? { message: "The restore record was removed.", status: "done" }
                : { message: OTHER_REFUSAL, status: "refused" };
        } catch {
            return { message: OTHER_REFUSAL, status: "refused" };
        }
    }

    try {
        const outcome = await dependencies.checkpoints.resume(root, request.restoreId, request.action);

        if (outcome.status === "refused") {
            return { message: REFUSED_WORDS[outcome.phrase] ?? OTHER_REFUSAL, status: "refused" };
        }

        if (outcome.status === "stopped") {
            return { message: STOPPED_WORDS[outcome.why], status: "refused" };
        }

        const { phrase, restored, skipped } = outcome.result;

        return { message: doneWords(request.action, phrase, restored, skipped), status: "done" };
    } catch {
        // A file or git error carries paths and tree ids: it is not shown. The journal is still there, so the row stays as it was.
        return { message: OTHER_REFUSAL, status: "refused" };
    }
};
