import type { Git } from "./commit";
import { runGitCommand } from "./commit";
import { everAt, madeHere } from "./worktree-loose";
import type { SaveRequest } from "./worktree-save";
import { readerIn, SAVE_PHRASES, WorktreeSaveRefused } from "./worktree-save";

const ORIGIN_HEAD = "refs/remotes/origin/HEAD";
const LOCAL = /^refs\/heads\//u;
const TRACKED = /^refs\/remotes\/origin\/(.+)$/u;

/** The main branch, here and as the remote was last seen to have it: what the remote says is its own, or else what such a branch is called. */
const mainBranches = async (run: Awaited<ReturnType<typeof readerIn>>["run"]): Promise<string[]> => {
    const named = await run(["symbolic-ref", "-q", ORIGIN_HEAD]);
    const branch = TRACKED.exec(named.stdout.trim())?.[1];
    const branches = branch === undefined ? ["main", "master"] : [branch];
    const found = await run(["for-each-ref", "--format=%(refname)", ...branches.flatMap((name) => [`refs/heads/${name}`, `refs/remotes/origin/${name}`])]);

    if (found.code !== 0) {
        throw new WorktreeSaveRefused(SAVE_PHRASES.other);
    }

    return found.stdout.split("\n").filter((ref) => ref !== "");
};

/**
 * Whether a worktree holds no commit of its own: every commit it was ever at is on a branch, a tag or a remote, and those made in it are in the main branch by now. What is
 * not committed is not looked at. Fails closed: throws where git does not say.
 *
 * A commit whose changes were squashed or picked into the main branch is another one there, so its worktree is kept: nobody can tell for certain that nothing was
 * left out. The branch is never deleted, so not even a wrong answer would lose a commit.
 */
export const hasNoCommitOfItsOwn = async (request: Pick<SaveRequest, "folderPath" | "worktreePath">, git: Git = runGitCommand): Promise<boolean> => {
    const { pathOf, run } = await readerIn(request, git);
    const tip = await run(["rev-parse", "--verify", "-q", "HEAD^{commit}"]);
    const head = tip.stdout.trim();

    if (head === "") {
        throw new WorktreeSaveRefused(SAVE_PHRASES.other);
    }

    /** Whether each of these commits is held by one of these. One that git cleaned up since is no matter: there is nothing left of it to lose. */
    const areIn = async (commits: Iterable<string>, holders: ReadonlyArray<string>): Promise<boolean> => {
        const beside = await run(["rev-list", "--max-count=1", "--ignore-missing", "--stdin", "--not", ...holders], { input: `${[...commits].join("\n")}\n` });

        if (beside.code !== 0) {
            throw new WorktreeSaveRefused(SAVE_PHRASES.other);
        }

        return beside.stdout.trim() === "";
    };

    const log = await pathOf("logs/HEAD");

    // Whatever git calls the step that wrote it: a rebase on no branch is one that solved conflicts, and its commits are nowhere else.
    if (!(await areIn([...(await everAt(log)), head], ["--branches", "--tags", "--remotes"]))) {
        return false;
    }

    const made = await madeHere(log);

    if (made.size > 0) {
        const main = await mainBranches(run);

        return main.length > 0 && (await areIn([...made, head], main));
    }

    // Also where git keeps no log: then only another branch that has the commit too says that it was not made here.
    const checkedOut = await run(["symbolic-ref", "-q", "HEAD"]);
    const own = checkedOut.stdout.trim();
    const ownName = own.replace(LOCAL, "");
    const others = await run(["for-each-ref", "--format=%(refname)", `--contains=${head}`, "refs/heads", "refs/remotes"]);

    if (others.code !== 0) {
        throw new WorktreeSaveRefused(SAVE_PHRASES.other);
    }

    return others.stdout.split("\n").some((ref) => ref !== "" && ref !== own && (own === "" || !ref.endsWith(`/${ownName}`)));
};
