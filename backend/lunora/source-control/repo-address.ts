/**
 * How a repository is named everywhere in Develop: in a procedure's `repository`, a stored row, a page's address and an agent
 * tool. On the connector's host it is `owner/name`; on a server the person connected it starts with the server's own address,
 * `gitlab.com/group/sub/project`. An owner on the connector's host never holds a dot and a server's address always does, so one
 * is never read as the other, and two hosts' repositories never share a name. Pure.
 */

/** Longest address taken: the longest project path of a host, with room for the server in front of it. */
export const REPOSITORY_ADDRESS_MAX_CHARS = 500;

/** `gitlab.com`, or `example.com:8443/gitlab` for a server on a port and under a folder: an origin without its `https://`. */
export const serverAddressOf = ({ basePath, origin }: { basePath: string; origin: string }): string => `${new URL(origin).host}${basePath}`;

/** The host (with its port) a repository or server address starts with, or `null` for one on the connector's host. */
export const serverHostOf = (address: string): string | null => {
    const [first = ""] = address.split("/", 1);

    return first.includes(".") ? first.toLowerCase() : null;
};

/** Whether `address` is the server's own address or lies on it: `gitlab.com` holds `gitlab.com/a/b`, never `gitlab.com.example/a/b`. */
export const isOnServer = (address: string, server: string): boolean => {
    const wanted = address.toLowerCase();
    const prefix = server.toLowerCase();

    return wanted === prefix || wanted.startsWith(`${prefix}/`);
};

/** The path a repository has on `server`, or `null` when it is not on it. */
export const pathOnServer = (address: string, server: string): string | null => (isOnServer(address, server) ? address.slice(server.length + 1) : null);

/** Letters, digits and `.`, `_`, `~`, `-`, and percent-encoded bytes for a host whose names hold spaces. */
const SERVER_SEGMENT = /^(?:[\w.~-]|%[\da-f]{2})+$/iu;
/** A dot segment, also one that is spelled percent-encoded: a URL resolves both away, to another path than was checked. */
const DOT_SEGMENT = /^(?:\.|%2e){1,2}$/iu;

/** The one spelling of a server's host: `gitlab.com:443` and `gitlab.com.` reach the same server, and would be other rows. */
const isCanonicalHost = (host: string): boolean => {
    try {
        return new URL(`https://${host}`).host === host.toLowerCase() && !host.endsWith(".");
    } catch {
        return false;
    }
};

/** Whether this has the shape of a repository on a server: the server's host, then a path of at least two names. The host's driver checks the rest. */
export const isServerRepo = (address: string): boolean => {
    const [host = "", ...segments] = address.split("/");

    return (
        address.length <= REPOSITORY_ADDRESS_MAX_CHARS &&
        serverHostOf(address) !== null &&
        isCanonicalHost(host) &&
        segments.length >= 2 &&
        segments.every((segment) => SERVER_SEGMENT.test(segment) && !DOT_SEGMENT.test(segment))
    );
};
