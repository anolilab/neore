/**
 * The fetch before a new worktree: the one branch it starts from, from the repository's own `origin`, so an agent does not begin on old code. It asks
 * nothing, has a short limit, and never fails a start: whatever goes wrong is a reason the chat is told (`note.ts`).
 *
 * It runs in a git directory of its own (`handoff/private-git.ts`), under the person's settings and none of the repository's, to an address rebuilt from
 * its checked parts. What comes stays there until it is whole. In the repository it leaves a pack and one ref, `refs/remotes/origin/<branch>`, as the person's own fetch does: what asks whether
 * work is pushed (`commit.ts`, the agent's `origin/main...HEAD`) reads that ref, and would take the remote's commits for the chat's under any other.
 */
import type { StartBranch } from "../commands";
import type { Git } from "../commit";
import { requireRepo, runGitCommand } from "../commit";
import type { Store } from "../handoff/private-git";
import { openPrivateGit } from "../handoff/private-git";
import { gitAddress } from "../handoff/remote";
import { withScratch } from "../handoff/scratch";
import { gitIn, need } from "../move/enumerate";
import { approvedFolder, commitAt, folderBranchOf, projectBranchOf } from "../worktree";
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
    /** The system whose path rules apply; a test swaps it. */
    platform?: NodeJS.Platform;
    /** A folder under the app's own data. */
    scratch: string;
    /** The core's `gitReceive`. */
    store: Store;
}

class BaseRefused extends Error {
    public readonly reason: BaseReason;

    public constructor(reason: BaseReason) {
        super(reason);
        this.name = "BaseRefused";
        this.reason = reason;
    }
}

const fetchTip = async (request: BaseRequest, env: BaseEnvironment, signal: AbortSignal): Promise<BaseFetch | undefined> => {
    const git = env.git ?? runGitCommand;
    // As git spells it: on Windows the approval's path has a prefix that nothing git prints has.
    const folder = await approvedFolder(request.folderPath, env.platform ?? process.platform);
    const run = gitIn(folder, git, signal);

    // Judged before the first setting of it is used.
    await requireRepo(async (args) => await run(args), folder);

    const branch = (await projectBranchOf(run, request.startBranches)) ?? (await folderBranchOf(run));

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
            folder,
            git,
            receives: true,
            scratch,
            signal,
            signIn: (settings) => {
                const signIn = silentSignIn(settings, { env: process.env, isAgentSilent, platform: process.platform });

                if (signIn === undefined) {
                    throw new BaseRefused("unsupported");
                }

                // What git's own reflog line of a fetch begins with.
                return { ...signIn, variables: { ...signIn.variables, GIT_REFLOG_ACTION: "fetch origin" } };
            },
            store: env.store,
        });
        const remote = own.remote(address);
        const tracking = `refs/remotes/origin/${branch}`;
        const before = await commitAt(run, tracking);

        // The ref starts here where it is there, so git writes the reflog line its own fetch would.
        if (before !== undefined) {
            await need(remote, ["update-ref", "--create-reflog", tracking, before], {});
        }

        const fetched = await remote(
            ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--", address.url, `+refs/heads/${branch}:${tracking}`],
            { ownGroup: true, stderr: true, timeoutMs: BASE_FETCH_MS },
        );

        if (fetched.code !== 0) {
            return { reason: REASON_LINES.find(([, line]) => line.test(fetched.stderr ?? ""))?.[0] ?? "failed" };
        }

        const tip = await commitAt(remote, tracking);

        if (tip === undefined) {
            return { reason: "failed" };
        }

        if (tip === before || (await own.keep({ before, branch, tip }))) {
            return { branch, commit: tip };
        }

        // Somebody else's fetch moved the ref meanwhile: theirs is as new.
        const theirs = await commitAt(run, tracking);

        return theirs === undefined || theirs === before ? { reason: "failed" } : { branch, commit: theirs };
    });
};

/** Rejects once the signal is aborted: for what waits on something other than git, which the signal does not end. */
const endOf = async (signal: AbortSignal): Promise<never> =>
    await new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => {
            reject(new BaseRefused("slow"));
        });
    });

/** Fetches the branch a new worktree of this folder starts from, or says why not. `undefined`: there is no branch to fetch. Never rejects. */
export const fetchBase = async (request: BaseRequest, env: BaseEnvironment, stop: AbortSignal): Promise<BaseFetch | undefined> => {
    const limit = env.limit?.() ?? AbortSignal.timeout(BASE_FETCH_MS);

    try {
        const signal = AbortSignal.any([stop, limit]);

        return await Promise.race([fetchTip(request, env, signal), endOf(signal)]);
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
