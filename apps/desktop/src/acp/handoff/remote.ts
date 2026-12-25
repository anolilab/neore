import { pushAddress } from "../commit";

/** What stands before the colon of `user@host:path`, the form ssh addresses are mostly written in: no slash, so a local path is none. */
const NOT_SCP_HOST = /[\s/]|^$/u;
/** What no path after that colon begins with: `//` makes it a scheme, a second colon one of git's own helpers. */
const NOT_SCP_PATH = /^(?::|\/\/|$)/u;
const GIT_SUFFIX = /\.git$/u;
const DEFAULT_PORTS: Readonly<Record<string, string>> = { "git:": "9418", "http:": "80", "https:": "443", "ssh:": "22" };

/** The path without a slash at an edge or two in a row. */
const plainPath = (value: string): string =>
    value
        .split("/")
        .filter((segment) => segment !== "")
        .join("/");

interface Parts {
    host: string;
    path: string;
    scheme: "https" | "other" | "ssh";
}

const partsOf = (raw: string): Parts | undefined => {
    const address = raw.trim();
    const colon = address.indexOf(":");
    const host = address.slice(address.indexOf("@") + 1, colon);

    if (colon !== -1 && !NOT_SCP_HOST.test(address.slice(0, colon)) && !NOT_SCP_HOST.test(host) && !NOT_SCP_PATH.test(address.slice(colon + 1))) {
        return { host, path: address.slice(colon + 1), scheme: "ssh" };
    }

    let url: URL;

    try {
        url = new URL(address);
    } catch {
        return undefined;
    }

    if (!Object.hasOwn(DEFAULT_PORTS, url.protocol) || url.hostname === "") {
        return undefined;
    }

    // The URL parser drops https's own default port and no other scheme's.
    const port = url.port === "" || url.port === DEFAULT_PORTS[url.protocol] ? "" : `:${url.port}`;
    let scheme: Parts["scheme"] = "other";

    if (url.protocol === "https:") {
        scheme = "https";
    } else if (url.protocol === "ssh:") {
        scheme = "ssh";
    }

    return { host: `${url.hostname}${port}`, path: url.pathname, scheme };
};

/**
 * The one spelling of a remote's address, `host/owner/repo`: the host in lower case, no scheme, credentials, default port, `.git` or slash at an edge, so
 * an https and an ssh clone of one repository read the same. `undefined` for an address that names no host (a local path): it stands for no repository
 * another computer could have. The path keeps its case, which some hosts tell apart.
 */
export const normalisedRemote = (raw: string): string | undefined => {
    const parts = partsOf(raw);

    if (parts === undefined) {
        return undefined;
    }

    const named = plainPath(plainPath(parts.path).replace(GIT_SUFFIX, ""));

    return named === "" ? undefined : `${parts.host.toLowerCase()}/${named}`;
};

export interface GitAddress {
    /** Set for an ssh address: the one more protocol its steps need. */
    ssh: boolean;
    url: string;
}

/**
 * The literal address a handoff is pushed to and fetched from, rebuilt from its checked parts: `https`, or `ssh` as the user `git`, on the hosts a commit
 * may be pushed to (`pushAddress`), naming an owner and a repository and nothing else. `undefined` for any other.
 */
export const gitAddress = (raw: string): GitAddress | undefined => {
    const parts = partsOf(raw);

    if (parts?.scheme === "ssh") {
        const checked = pushAddress(`https://${parts.host.toLowerCase()}/${plainPath(parts.path)}`);

        // `_git` is in the path of an Azure repository, which takes ssh at another host and in another form.
        return checked === undefined || checked.includes("/_git/") ? undefined : { ssh: true, url: checked.replace("https://", "ssh://git@") };
    }

    const checked = pushAddress(raw);

    return checked === undefined ? undefined : { ssh: false, url: checked };
};
