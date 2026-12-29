import type { StartHandoff } from "../commands";
import type { Git } from "../commit";
import { runGitCommand } from "../commit";
import { gitIn, need, requireMovableRepo } from "../move/enumerate";
import { MoveRefused } from "../move/types";
import { approvedFolder } from "../worktree";
import type { Store } from "./private-git";
import { openPrivateGit } from "./private-git";
import { handoffRef, isCommitId, requireOrigin } from "./repo";
import { sealOf } from "./repo-key";
import { withScratch } from "./scratch";
import { HandoffRefused } from "./types";

/** The longest a fetch may take: the start it belongs to is being waited for. */
const FETCH_TIMEOUT_MS = 3 * 60_000;
const BRANCH_MISSING = /couldn't find remote ref/u;

/**
 * The phrases a start is refused with when the work of another computer cannot be brought in. The backend keeps the same texts in its fixed list
 * (`backend/lunora/acp/lib/worktree.ts`); a test there reads this file.
 */
export const RECEIVE_PHRASES = {
    branch_changed: "the handoff branch no longer holds the work that was saved",
    branch_missing: "the handoff branch is not on the remote",
    different_repository: "that folder is not the repository the work was saved from",
    fetch_failed: "the saved work could not be fetched from the remote",
    no_remote: "the repository has no remote to fetch the saved work from",
} as const;

export class ReceiveFailed extends Error {
    public constructor(reason: keyof typeof RECEIVE_PHRASES) {
        super(RECEIVE_PHRASES[reason]);
        this.name = "ReceiveFailed";
    }
}

export interface Received {
    /** The local branch that holds the work: what the new worktree starts from. */
    branch: string;
    /** Takes that branch away again once a worktree of its own holds the commit. */
    drop: () => Promise<void>;
}

/** The work is among the repository's objects, checked, and no ref names it yet. */
export interface Fetched {
    /** Puts the branch there. Short, and without the network: for the caller to do inside the folder's lock. */
    place: () => Promise<Received>;
}

const reasonOf = (error: unknown): keyof typeof RECEIVE_PHRASES => {
    if (error instanceof HandoffRefused) {
        return error.phrase === "different_repository" || error.phrase === "no_remote" ? error.phrase : "fetch_failed";
    }

    return error instanceof MoveRefused && error.phrase === "not_a_repository" ? "different_repository" : "fetch_failed";
};

/**
 * Fetches the branch another computer pushed, and nothing else (no tags, no hook, no other ref), for a branch of the same name here (`place`). The folder
 * must be the same repository by its own remote, and the branch must hold the very commit that was pushed, which is judged before anything here is written.
 * Rejects with one of {@link RECEIVE_PHRASES}.
 */
export const receiveHandoff = async (
    request: { folderPath: string; handoff: StartHandoff },
    env: { git?: Git; key: () => Promise<string | undefined>; scratch: string; store: Store },
): Promise<Fetched> => {
    const { handoff } = request;
    const git = env.git ?? runGitCommand;
    const signal = AbortSignal.timeout(FETCH_TIMEOUT_MS);

    try {
        const key = await env.key();

        if (key === undefined) {
            throw new ReceiveFailed("fetch_failed");
        }

        const folderPath = await approvedFolder(request.folderPath, process.platform);
        const run = gitIn(folderPath, git, signal);

        await requireMovableRepo(run, folderPath);

        const address = await requireOrigin(run, key, handoff.repoKey);
        const ref = handoffRef(handoff.id);
        const commit = await withScratch(env, async (scratch) => {
            const own = await openPrivateGit({ folder: folderPath, git, receives: env.store, scratch, signal });
            const remote = own.remote(address);
            const fetched = await remote(
                ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--", address.url, [ref, ref].join(":")],
                // Ended whole: a program of git's that outlives it would write into the folder that is removed next.
                { ownGroup: true, stderr: true, timeoutMs: FETCH_TIMEOUT_MS },
            );

            if (fetched.code !== 0) {
                throw new ReceiveFailed(BRANCH_MISSING.test(fetched.stderr ?? "") ? "branch_missing" : "fetch_failed");
            }

            const listed = await need(remote, ["rev-parse", "--verify", "-q", ref], {});
            const tip = listed.trim();

            if (!isCommitId(tip) || sealOf(key, tip) !== handoff.seal) {
                throw new ReceiveFailed("branch_changed");
            }

            await own.keep();

            return tip;
        });

        const here = gitIn(folderPath, git, undefined);

        return {
            place: async () => {
                // A start that was cut off after this left the same ref: writing it again changes nothing.
                await need(here, ["update-ref", "--no-deref", ref, commit], {});

                return {
                    branch: ref.slice("refs/heads/".length),
                    drop: async () => {
                        try {
                            await here(["update-ref", "--no-deref", "-d", ref, commit]);
                        } catch {
                            // A branch left behind is the person's to delete; the work is in the worktree.
                        }
                    },
                };
            },
        };
    } catch (error) {
        throw error instanceof ReceiveFailed ? error : new ReceiveFailed(reasonOf(error));
    }
};
