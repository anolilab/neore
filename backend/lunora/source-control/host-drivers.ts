/**
 * Which driver speaks to the host a repository is on. The connector's host has one driver; a server the person connected gets one
 * made for its own origin and folder. A driver is pure (it holds no token), so a query or mutation may ask it for an address's shape
 * or a page's link, and only `open-host.ts` puts a token beside it.
 */
import type { Doc } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { DEVELOP_DRIVER } from "./develop-driver";
import type { HostDriver } from "./driver";
import { createAzureDriver } from "./drivers/azure";
import { AZURE_ORIGIN } from "./drivers/azure-context";
import { createGitlabDriver } from "./drivers/gitlab";
import { isOnServer, serverAddressOf, serverHostOf } from "./repo-address";
import { repoOfUrl } from "./repo-url";

/** A connected server, without its token. */
export type HostServer = Pick<Doc<"sourceControlConnections">, "basePath" | "kind" | "origin">;

/** Servers one person can connect. */
export const MAX_HOST_CONNECTIONS = 10;

const DRIVERS: Record<HostServer["kind"], (server: Pick<HostServer, "basePath" | "origin">) => HostDriver> = {
    azure: createAzureDriver,
    gitlab: createGitlabDriver,
};

export const driverOf = (server: HostServer): HostDriver => DRIVERS[server.kind](server);

/** The server `address` (a repository's, or a server's own) is on: the one with the longest folder, since one may be mounted under another. */
export const serverOf = <Server extends HostServer>(servers: ReadonlyArray<Server>, address: string): Server | undefined =>
    servers
        .filter((server) => isOnServer(address, serverAddressOf(server)))
        .toSorted((left, right) => right.basePath.length - left.basePath.length)
        .at(0);

/** The caller's connected servers. At most {@link MAX_HOST_CONNECTIONS}: that is all a person can have. */
export const serversOf = async (ctx: Pick<QueryCtx, "db">, userId: string): Promise<Doc<"sourceControlConnections">[]> =>
    await ctx.db
        .query("sourceControlConnections")
        .withIndex("by_user_and_host", (q) => q.eq("userId", userId))
        .take(MAX_HOST_CONNECTIONS);

/**
 * The driver for an address on a server nobody connected (any more): enough to say what the host is called and to build a page's
 * link, which needs no token. Its kind is known without asking: Azure DevOps is one address, and any other server runs GitLab.
 */
const unconnectedDriver = (host: string, address: string): HostDriver => {
    const origin = `https://${host}`;
    const [, organization = ""] = address.split("/", 2);

    return driverOf(origin === AZURE_ORIGIN ? { basePath: `/${organization}`, kind: "azure", origin } : { basePath: "", kind: "gitlab", origin });
};

/** The driver for a repository's (or a server's) address. `servers`: the person's own; not read for the connector's host. */
export const driverForAddress = (servers: ReadonlyArray<HostServer>, address: string): HostDriver => {
    const host = serverHostOf(address);

    if (host === null) {
        return DEVELOP_DRIVER;
    }

    const server = serverOf(servers, address);

    return server ? driverOf(server) : unconnectedDriver(host, address);
};

/** The driver for a repository's host, over the caller's own servers. Reads nothing for the connector's host. */
export const driverForRepo = async (ctx: Pick<QueryCtx, "db">, userId: string, repo: string): Promise<HostDriver> =>
    driverForAddress(serverHostOf(repo) === null ? [] : await serversOf(ctx, userId), repo);

/** The repository as `pullRequestFindings`, `viewedFileMarks` and `reviewQueueSkips` file it: the hosts read an address in any case, so one row serves all. */
export const storedRepo = (repo: string): string => repo.toLowerCase();

/**
 * How a draft or a guide about a repository is filed: no server tells repository names apart by case, and a pasted link and the
 * host's own answer can differ in it. On the connector's host the name stays as rows already hold it.
 */
export const filedRepoOf = (repo: string): string => (serverHostOf(repo) === null ? repo : repo.toLowerCase());

/** What a person calls the place a driver's repositories are: the host's name, or the address of the server to connect. */
export const hostNameOf = ({ view, webOrigin }: Pick<HostDriver, "view" | "webOrigin">): string =>
    view.connectorSlug === "" ? webOrigin.replace("https://", "") : view.label;

/**
 * What stands between a person and a pull request on the host of a clone URL. `ready`: the connector's host (whether that is signed in
 * is only known to an action), or a server they connected. `connect`: any other server, by the name of what to connect.
 * `unsupported`: a host no driver speaks to.
 */
export const pullRequestAccessOf = (
    servers: ReadonlyArray<HostServer>,
    cloneUrl: string,
): { host: string; status: "connect" } | { status: "ready" | "unsupported" } => {
    const address = repoOfUrl(cloneUrl);

    if (address === undefined) {
        return { status: "unsupported" };
    }

    if (serverHostOf(address) === null || serverOf(servers, address) !== undefined) {
        return { status: "ready" };
    }

    return { host: hostNameOf(driverForAddress([], address)), status: "connect" };
};

/** The origin rows about a repository are filed under. */
export const hostOriginOf = (repo: string): string => {
    const host = serverHostOf(repo);

    return host === null ? DEVELOP_DRIVER.webOrigin : `https://${host}`;
};
