/**
 * The address (`repo-address.ts`) of the repository a clone URL names: `https://gitlab.com/group/project.git` is
 * `gitlab.com/group/project`, and Azure DevOps' `/<project>/_git/<repository>` is `<project>/<repository>`. A server under a folder
 * needs no lookup: the folder is part of the path on both sides. Pure.
 */
import { splitGithubRepo } from "./drivers/github-address";
import type { RepoIdentity } from "./identity";
import { parseRepoRemote } from "./identity";
import { REPOSITORY_ADDRESS_MAX_CHARS, serverHostOf } from "./repo-address";

/** Hosted services no driver speaks to: nobody can connect one, so it is not taken for a server that only has to be connected. */
const NOT_REACHED: ReadonlySet<RepoIdentity["hostKind"]> = new Set(["bitbucket", "forgejo"]);

/** `undefined` for a URL that cannot be a repository's on any host reached here. Whether somebody runs a server there is not asked. */
export const repoOfUrl = (url: string): string | undefined => {
    const remote = parseRepoRemote(url);

    if (remote === null || NOT_REACHED.has(remote.hostKind)) {
        return undefined;
    }

    // Checked, because an owner with a dot would read as a server's address and take that server's token.
    if (remote.hostKind === "github") {
        return splitGithubRepo(remote.path) ? remote.path : undefined;
    }

    const segments = remote.path.split("/").map((segment) => encodeURIComponent(segment));
    const address = [new URL(remote.origin).host, ...segments].join("/");

    // A host without a dot would read as an owner on the connector's host.
    return serverHostOf(address) !== null && address.length <= REPOSITORY_ADDRESS_MAX_CHARS ? address : undefined;
};
