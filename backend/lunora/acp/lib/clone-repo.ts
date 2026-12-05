/**
 * The repository a clone names, judged the way the computer judges it (`packages/device-core/src/acp_clone.rs`, `parse`). The
 * backend checks first so a bad address never costs a call; the computer checks again whatever it is sent, so the two lists
 * must stay in step: a host or a rule added on one side only is refused by the other.
 */

/** Hosts a clone may name: a short list, not "any https host". */
export const CLONE_HOSTS: ReadonlySet<string> = new Set(["bitbucket.org", "codeberg.org", "github.com", "gitlab.com"]);

/** The longest address accepted, in bytes. */
export const CLONE_URL_MAX_BYTES = 300;

/** The longest owner or repository name, in bytes. */
const NAME_MAX = 100;

const PREFIX = "https://";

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

/**
 * Reads `https://<host>/<owner>/<name>` (an optional `.git`, an optional trailing `/`) on one of the listed hosts, with no
 * credential, port, query or fragment. `directory` is the folder the clone is made in, named after the repository; `url` is the one
 * form sent to the computer, `https://<host>/<owner>/<name>.git`. Undefined for anything else.
 */
export const parseCloneRepo = (address: string): { directory: string; url: string } | undefined => {
    if (!fitsCloneUrlBytes(address) || hasControl(address) || !address.startsWith(PREFIX)) {
        return undefined;
    }

    const rest = address.slice(PREFIX.length);
    const slash = rest.indexOf("/");

    if (slash === -1) {
        return undefined;
    }

    const host = rest.slice(0, slash);

    // A credential, a port, an IPv6 literal or anything else odd in the host part is not on the list.
    if (!CLONE_HOSTS.has(host)) {
        return undefined;
    }

    let path = rest.slice(slash + 1);

    path = path.endsWith("/") ? path.slice(0, -1) : path;
    path = path.endsWith(".git") ? path.slice(0, -4) : path;

    const parts = path.split("/");
    const [owner, name] = parts;

    if (parts.length !== 2 || owner === undefined || name === undefined || !isSegment(owner) || !isSegment(name)) {
        return undefined;
    }

    return { directory: name, url: `${PREFIX}${host}/${owner}/${name}.git` };
};
