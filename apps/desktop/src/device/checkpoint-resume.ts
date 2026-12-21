/**
 * Finishing or undoing a restore the app stopped in, from the local window only. The window names a folder, a worktree and a restore by id and an
 * action; this finds the root in the core's own view, asks the person once in a native dialog (Cancel is the default), and runs the engine's `resume`,
 * which holds it to what an apply is held to. What comes back is a fixed sentence with counts, never a path or the text of a git or file error.
 */
import type { CheckpointRoot, Checkpoints } from "../acp/checkpoints";
import type { AcpView } from "../acp/types";

export type ResumeAction = "finish" | "undo";

/** One restore the app stopped in. `undoable` is false for the restore an undo itself was cut short in: that is finished, never undone in turn. */
export interface InterruptedRestore {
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
    checkpoints: Pick<Checkpoints, "blockedNow" | "resume">;
    /** One native question with Cancel as the default; resolves whether the person accepted. */
    confirm: (question: { accept: string; detail: string; message: string }) => Promise<boolean>;
    view: () => AcpView;
}

const REFUSED_WORDS: Record<string, string> = {
    checkpoint_gone: "That interrupted restore is no longer there.",
    not_enabled: "Turn on checkpoints for this folder first.",
    session_running: "A coding session or a commit is working in this folder. Try again when it has finished.",
};

const OTHER_REFUSAL = "The restore could not be carried on. It is still listed here.";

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
export const interruptedRestores = async (checkpoints: Pick<Checkpoints, "interrupted">, view: AcpView): Promise<Record<string, InterruptedRestore[]>> => {
    const found: Record<string, InterruptedRestore[]> = {};

    for (const root of rootsOf(view)) {
        // eslint-disable-next-line no-await-in-loop -- one store at a time: they are small and read from the same disk
        const journals = await checkpoints.interrupted(root);

        for (const journal of journals) {
            const listed = found[root.folderId] ?? [];

            listed.push({
                restoreId: journal.id,
                undoable: journal.undoOf === undefined,
                ...(root.worktreeId !== undefined && { worktreeId: root.worktreeId }),
            });
            found[root.folderId] = listed;
        }
    }

    return found;
};

const question = (action: ResumeAction, folderLabel: string): { accept: string; detail: string; message: string } =>
    action === "finish"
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

/** The sentence a finished step ends with: what it did and how many files, and that files changed since were left alone. */
const doneWords = (action: ResumeAction, phrase: string, restored: number, skipped: number): string => {
    const counts = `${files(restored)} put ${action === "finish" ? "back" : "as they were"}, ${files(skipped)} left as they are`;

    if (phrase === "partly_restored") {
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

    try {
        const outcome = await dependencies.checkpoints.resume(root, request.restoreId, request.action);

        if (outcome.status === "refused") {
            return { message: REFUSED_WORDS[outcome.phrase] ?? OTHER_REFUSAL, status: "refused" };
        }

        const { phrase, restored, skipped } = outcome.result;

        if (phrase !== "restored" && phrase !== "partly_restored") {
            return { message: OTHER_REFUSAL, status: "refused" };
        }

        return { message: doneWords(request.action, phrase, restored, skipped), status: "done" };
    } catch {
        // A file or git error carries paths and tree ids: it is not shown. The journal is still there, so the row stays as it was.
        return { message: OTHER_REFUSAL, status: "refused" };
    }
};
