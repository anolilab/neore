/**
 * The fetch before a new worktree: the one branch it starts from, from the repository's own `origin`, so an agent does not begin on old code. It asks
 * nothing, has a short limit, and never fails a start: whatever goes wrong is a reason the chat is told (`note.ts`).
 *
 * It runs in a git directory of its own (`handoff/private-git.ts`), under the person's settings and none of the repository's, to an address rebuilt from
 * its checked parts. In the repository it writes objects and one ref, `refs/remotes/origin/<branch>`, as the person's own fetch does: what asks whether
 * work is pushed (`commit.ts`, the agent's `origin/main...HEAD`) reads that ref, and would take the remote's commits for the chat's under any other.
 */
import type { StartBranch } from "../commands";
import type { Git } from "../commit";
import { requireRepo, runGitCommand } from "../commit";
import type { PrivateGit } from "../handoff/private-git";
import { openPrivateGit } from "../handoff/private-git";
import { gitAddress } from "../handoff/remote";
import { withScratch } from "../handoff/scratch";
import type { MoveGit } from "../move/enumerate";
import { gitIn } from "../move/enumerate";
import { commitAt, folderBranchOf, projectBranchOf } from "../worktree";
import type { BaseFetch, BaseReason } from "./note";
import { BASE_FETCH_MS } from "./note";
import { hasSilentAgent, silentSignIn } from "./silent";

/** What git and ssh say (`LC_ALL=C`), in the order they are looked for. */
const REASON_LINES: ReadonlyArray<readonly [BaseReason, RegExp]> = [
    ["branch_missing", /couldn't find remote ref/u],
    [
        "offline",
        /could ?n[o']t (?:resolve|connect)|failed to connect|network is (?:down|unreachable)|no route to host|connection (?:refused|reset)|(?:connection|operation) timed out/iu,
    ],
    ["sign_in", /authentication failed|could not read (?:password|username)|host key verification failed|permission denied|repository not found|returned error: 40[13]|unable to get password/iu],
];

export interface BaseRequest {
    folderPath: string;
    startBranches: ReadonlyArray<StartBranch>;
}

export interface BaseEnvironment {
    git?: Git;
    /** The time limit; a test swaps it. */
    limit?: () => AbortSignal;
    /** A folder under the app's own data. */
    scratch: string;
}

class BaseRefused extends Error {
    public readonly reason: BaseReason;

    public constructor(reason: BaseReason) {
        super(reason);
        this.name = "BaseRefused";
        this.reason = reason;
    }
}

/** Records `tip` as what the remote has of the branch, unless somebody else's fetch did meanwhile: theirs is as new. Answers the commit that is recorded. */
const recordTip = async (run: MoveGit, own: PrivateGit, branch: string, tip: string): Promise<string> => {
    const ref = `refs/remotes/origin/${branch}`;
    const before = await commitAt(run, ref);

    if (tip === before) {
        return tip;
    }

    await own.recordTracking(branch, tip, before);

    const now = await commitAt(run, ref);

    if (now === undefined || now === before) {
        throw new BaseRefused("failed");
    }

    return now;
};

const fetchTip = async ({ folderPath, startBranches }: BaseRequest, env: BaseEnvironment, signal: AbortSignal): Promise<BaseFetch | undefined> => {
    const git = env.git ?? runGitCommand;
    const run = gitIn(folderPath, git, signal);

    // Judged before the first setting of it is used; the address is read after, and nothing else of its config is.
    await requireRepo(async (args) => await run(args), folderPath);

    const branch = (await projectBranchOf(run, startBranches)) ?? (await folderBranchOf(run));

    // On no branch, or on one the remote was never told of: there is nothing to be behind of, and the start is what it always was.
    if (branch === undefined) {
        const remotes = await run(["remote"]);

        return remotes.stdout.trim() === "" ? { reason: "no_remote" } : undefined;
    }

    const origin = await run(["remote", "get-url", "origin"]);
    const address = origin.code === 0 ? gitAddress(origin.stdout) : undefined;

    if (address === undefined) {
        return { reason: origin.code === 0 ? "unsupported" : "no_remote" };
    }

    const isAgentSilent = await hasSilentAgent(process.env.SSH_AUTH_SOCK, process.platform);

    return await withScratch(env, async (scratch) => {
        const own = await openPrivateGit({
            folder: folderPath,
            git,
            receives: true,
            scratch,
            signal,
            signIn: (settings) => {
                const signIn = silentSignIn(settings, isAgentSilent);

                if (signIn === undefined) {
                    throw new BaseRefused("unsupported");
                }

                return signIn;
            },
        });
        const remote = own.remote(address);
        const ref = "refs/neore/base";
        const fetched = await remote(
            ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--", address.url, `refs/heads/${branch}:${ref}`],
            { ownGroup: true, stderr: true, timeoutMs: BASE_FETCH_MS },
        );

        if (fetched.code !== 0) {
            return { reason: REASON_LINES.find(([, line]) => line.test(fetched.stderr ?? ""))?.[0] ?? "failed" };
        }

        const tip = await commitAt(remote, ref);

        if (tip === undefined) {
            return { reason: "failed" };
        }

        return { branch, commit: await recordTip(run, own, branch, tip) };
    });
};

/** Fetches the branch a new worktree of this folder starts from, or says why not. `undefined`: there is no branch to fetch. Never rejects. */
export const fetchBase = async (request: BaseRequest, env: BaseEnvironment, stop: AbortSignal): Promise<BaseFetch | undefined> => {
    const limit = env.limit?.() ?? AbortSignal.timeout(BASE_FETCH_MS);

    try {
        return await fetchTip(request, env, AbortSignal.any([stop, limit]));
    } catch (error) {
        if (stop.aborted) {
            return { reason: "stopped" };
        }

        if (limit.aborted) {
            return { reason: "slow" };
        }

        return { reason: error instanceof BaseRefused ? error.reason : "failed" };
    }
};
