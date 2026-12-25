/**
 * The repository a clone names, judged the way the computer judges it (`packages/device-core/src/acp_clone.rs`, `parse`). The
 * backend checks first so a bad address never costs a call; the computer checks again whatever it is sent, so the two lists
 * must stay in step: a host or a rule added on one side only is refused by the other. The tests of both, and of the desktop's push
 * address, read one table (`packages/device-core/tests/common/repo-addresses.json`).
 */

const AZURE_HOST = "dev.azure.com";
/** The one host whose repositories may lie in groups inside groups. */
const GITLAB_HOST = "gitlab.com";

/** Hosts a clone may name: a short list, not "any https host". */
export const CLONE_HOSTS: ReadonlySet<string> = new Set([AZURE_HOST, "bitbucket.org", "codeberg.org", "github.com", GITLAB_HOST]);

/** The most parts of a path on GitLab: the group, up to four subgroups, the repository. */
const GITLAB_PARTS_MAX = 6;

/**
 * Names GitLab gives no project, and `-`, which ends a project's path. In a longer path one of them says that the address is of a page
 * (`group/repo/-/tree/main`, `group/repo/tree/main`), not of a repository.
 */
const GITLAB_RESERVED: ReadonlySet<string> = new Set([
    "-",
    "badges",
    "blame",
    "blob",
    "builds",
    "commits",
    "create",
    "create_dir",
    "edit",
    "files",
    "find_file",
    "new",
    "preview",
    "raw",
    "refs",
    "tree",
    "update",
    "wikis",
]);

/** The longest address accepted, in bytes. */
export const CLONE_URL_MAX_BYTES = 300;

/** The longest owner or repository name, in bytes. */
const NAME_MAX = 100;

const PREFIX = "https://";
const TRAILING_SLASH = /\/$/u;

/** Whether the text is at most {@link CLONE_URL_MAX_BYTES} UTF-8 bytes: a character count would admit an address the computer refuses. */
export const fitsCloneUrlBytes = (text: string): boolean => new TextEncoder().encode(text).length <= CLONE_URL_MAX_BYTES;

const isNameChar = (code: number): boolean =>
    (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 45 || code === 46 || code === 95;

/** An owner or repository segment: letters, digits, `-`, `_` and `.`, at most 100 bytes, no leading dot. */
const isSegment = (text: string): boolean => {
    if (text === "" || text.length > NAME_MAX || text.startsWith(".")) {
        return false;
    }

    for (let index = 0; index < text.length; index += 1) {
        if (!isNameChar(text.codePointAt(index) ?? -1)) {
            return false;
        }
    }

    return true;
};

const hasControl = (text: string): boolean => {
    for (const character of text) {
        const code = character.codePointAt(0) ?? 0;

        if (code < 32 || (code >= 127 && code <= 159)) {
            return true;
        }
    }

    return false;
};

interface CloneRepo {
    /** The folder the clone is made in, named after the repository. */
    directory: string;
    /** The one form sent to the computer. */
    url: string;
}

/** `<owner>/<name>`, and on GitLab `<group>/<subgroups>/<name>`, with an optional `.git`. */
const ownerAndName = (host: string, path: string): CloneRepo | undefined => {
    const plain = path.endsWith(".git") ? path.slice(0, -4) : path;
    const parts = plain.split("/");
    const isNested = host === GITLAB_HOST && parts.length > 2 && parts.length <= GITLAB_PARTS_MAX && parts.every((part) => !GITLAB_RESERVED.has(part));

    return (parts.length === 2 || isNested) && parts.every((part) => isSegment(part))
        ? { directory: parts.at(-1) ?? "", url: `${PREFIX}${host}/${plain}.git` }
        : undefined;
};

/**
 * A project's or repository's name on Azure DevOps as a person reads it. It may hold spaces, which the address has as `%20`; any other
 * escape is refused.
 */
const azureName = (text: string): string | undefined => {
    const name = text.replaceAll("%20", " ");

    return text !== "_apis" && text !== "_git" && !text.includes(" ") && name.trim() === name && isSegment(name.replaceAll(" ", "_")) ? name : undefined;
};

/**
 * `<organization>/<project>/_git/<name>`. The clone address Azure DevOps offers has the organization as a user name too, which is no
 * credential: it is dropped, and any other user name is refused.
 */
const azureRepo = (user: string | undefined, path: string): CloneRepo | undefined => {
    const [organization = "", project = "", marker, name = "", ...rest] = path.split("/");
    const directory = azureName(name);

    return directory !== undefined &&
        rest.length === 0 &&
        marker === "_git" &&
        isSegment(organization) &&
        azureName(project) !== undefined &&
        (user === undefined || (isSegment(user) && user.toLowerCase() === organization.toLowerCase()))
        ? { directory, url: `${PREFIX}${AZURE_HOST}/${path}` }
        : undefined;
};

/**
 * Reads the https address of a repository on one of {@link CLONE_HOSTS} (a trailing `/` is dropped), with no credential, port, query
 * or fragment: `https://<host>/<owner>/<name>` with an optional `.git`, a project in a subgroup on GitLab, and
 * `https://dev.azure.com/<organization>/<project>/_git/<name>`. Undefined for anything else.
 */
export const parseCloneRepo = (address: string): CloneRepo | undefined => {
    if (!fitsCloneUrlBytes(address) || hasControl(address) || !address.startsWith(PREFIX)) {
        return undefined;
    }

    const rest = address.slice(PREFIX.length);
    const slash = rest.indexOf("/");

    if (slash === -1) {
        return undefined;
    }

    const authority = rest.slice(0, slash);
    const user = authority.endsWith(`@${AZURE_HOST}`) ? authority.slice(0, -AZURE_HOST.length - 1) : undefined;
    const host = user === undefined ? authority : AZURE_HOST;

    // A credential, a port, an IPv6 literal or anything else odd in the host part is not on the list.
    if (!CLONE_HOSTS.has(host)) {
        return undefined;
    }

    const path = rest.slice(slash + 1).replace(TRAILING_SLASH, "");
    const repo = host === AZURE_HOST ? azureRepo(user, path) : ownerAndName(host, path);

    // The form sent is longer than the address when that had no `.git`: it is what the limit is about.
    return repo && fitsCloneUrlBytes(repo.url) ? repo : undefined;
};
