/** How a run reaches its repository: the host it is on, and what the run's owner may do there with their own token. */
import type { ActionCtx } from "../_generated/server";
import type { HostDriver } from "../source-control/driver";
import type { HostTokenOutcome } from "../source-control/host-token";
import { openHost } from "../source-control/open-host";
import type { GitRemote, ParsedRepo } from "./commands";
import { gitRemoteOf, parseRepoUrl } from "./commands";

export interface RepoHost {
    /** Absent for a repository that cannot be on a host a person connects. */
    driver?: HostDriver;
    /** Why the owner has no token there, once the host was asked for. */
    problem?: Extract<HostTokenOutcome, { problem: unknown }>["problem"];
    /** With the owner's own token for `driver`, and for no other host. */
    remote: GitRemote;
    repo: ParsedRepo;
}

/** Never throws for a host or a token that cannot be read: a public repository is still cloned. Throws for a URL that is no repository's. */
export const openRepo = async (ctx: Pick<ActionCtx, "runMutation" | "runQuery">, userId: string, repoUrl: string): Promise<RepoHost> => {
    const repo = parseRepoUrl(repoUrl);
    const withoutToken = { remote: { cloneUrl: repo.cloneUrl }, repo };

    if (repo.repository === undefined) {
        return withoutToken;
    }

    let driver: HostDriver | undefined;

    try {
        const host = await openHost(ctx, userId, repo.repository);

        driver = host.driver;

        const outcome = await host.readToken();

        return "accessToken" in outcome
            ? { driver, remote: gitRemoteOf(repo, driver, outcome.accessToken), repo }
            : { ...withoutToken, driver, problem: outcome.problem };
    } catch {
        return { ...withoutToken, driver, problem: "unavailable" };
    }
};
