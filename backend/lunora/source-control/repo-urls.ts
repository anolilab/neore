/**
 * The URLs a project may list a repository under, from any way a person names it: its address (`owner/name`,
 * `gitlab.com/group/project`), the address of its page, or a git remote. A project stores what was typed, so one repository has a few.
 */
import type { HostServer } from "./host-drivers";
import { driverForAddress, serverOf } from "./host-drivers";
import { parseRepoRemote } from "./identity";
import { isServerRepo, serverAddressOf } from "./repo-address";

const OWNER_AND_NAME = /^[^\s/:@]+\/[^\s/:@]+$/u;

/** The address Develop knows a repository by, when what was given is one or leads to one. */
const addressOf = (servers: ReadonlyArray<HostServer>, given: string): string | null => {
    if (isServerRepo(given) || OWNER_AND_NAME.test(given)) {
        return given;
    }

    // Azure DevOps is known by its own domains, and there the folder is the organization the path begins with.
    const declared = servers.flatMap(({ basePath, kind, origin }) => (kind === "azure" ? [] : [{ basePath, hostKind: kind, origin }]));
    const identity = parseRepoRemote(given, declared);

    if (identity === null || identity.hostKind === "bitbucket" || identity.hostKind === "forgejo") {
        return null;
    }

    const path = identity.path
        .split("/")
        .map((segment) => encodeURIComponent(segment))
        .join("/");

    if (identity.hostKind === "github") {
        return path;
    }

    const { host } = new URL(identity.origin);
    // The path no longer says which folder the server is under: a page's address does, a remote over ssh leaves it out.
    const server = given.startsWith("https://")
        ? serverOf(servers, `${host}${new URL(given).pathname}`)
        : servers.find(({ kind, origin }) => kind !== "azure" && origin === identity.origin);

    return identity.hostKind === "azure" || server === undefined ? `${host}/${path}` : `${serverAddressOf(server)}/${path}`;
};

/** Every URL a project may hold for the repository `given` names; none when it names no repository of a host Neore reads. */
export const repoUrlsOf = (servers: ReadonlyArray<HostServer>, given: string): string[] => {
    const address = addressOf(servers, given.trim());

    if (address === null) {
        return [];
    }

    const driver = driverForAddress(servers, address);
    const repo = driver.normalizeRepository(address);

    return repo === null ? [] : driver.remotesOf(repo).https.flatMap((url) => [`https://${url}.git`, `https://${url}`]);
};
