/** How GitHub names a repository. Apart from what talks to the host, so a client that only reads a link does not load that. Pure. */

export const GITHUB_WEB_ORIGIN = "https://github.com";

// Enterprise Managed User logins are `handle_shortcode`.
const OWNER = /^[A-Za-z0-9][\w-]{0,99}$/u;
const REPO = /^(?!\.{1,2}$)[\w.-]{1,100}$/u;

/** `owner/name` split and checked: it becomes two URL path segments. */
export const splitGithubRepo = (repo: string): { name: string; owner: string } | undefined => {
    const [owner, name, ...extra] = repo.split("/");

    return extra.length === 0 && owner !== undefined && name !== undefined && OWNER.test(owner) && REPO.test(name) ? { name, owner } : undefined;
};
