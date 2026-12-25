import { isRemoteName } from "../commit";
import type { MoveGit } from "../move/enumerate";
import type { GitAddress } from "./remote";
import { gitAddress, normalisedRemote } from "./remote";
import { repoKeyOf } from "./repo-key";
import { HandoffRefused } from "./types";

/** The one ref a handoff writes, here and on the remote. */
export const handoffRef = (id: string): string => `refs/heads/neore/handoff/${id}`;

const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;

export const isCommitId = (value: string): boolean => COMMIT_ID.test(value);

/**
 * The address of `origin`, for a repository that is the one the call names (`repoKey`): the hash of its fetch address must be that one, and its push
 * address must name the same repository, or the work would go to a place the other computer does not read.
 */
export const requireOrigin = async (run: MoveGit, key: string, repoKey: string): Promise<GitAddress> => {
    const fetched = await run(["remote", "get-url", "origin"]);
    const pushed = await run(["remote", "get-url", "--push", "origin"]);

    if (fetched.code !== 0 || pushed.code !== 0 || fetched.stdout.trim() === "") {
        throw new HandoffRefused("no_remote");
    }

    if (repoKeyOf(key, fetched.stdout) !== repoKey) {
        throw new HandoffRefused("different_repository");
    }

    const address = gitAddress(pushed.stdout);

    if (
        address === undefined ||
        normalisedRemote(pushed.stdout) !== normalisedRemote(fetched.stdout) ||
        (await isRemoteName(async (args) => await run(args), address.url))
    ) {
        throw new HandoffRefused("remote_unsupported");
    }

    return address;
};
