/**
 * How GitHub names a repository and who is signed in: what the driver and its issue reader both need, in a file of its own
 * so neither has to import the other.
 */
import z from "zod/v4";

import type { HostRequest } from "../origin-fetch";
import { parse, readJson } from "../response";

export const GITHUB_WEB_ORIGIN = "https://github.com";

// Enterprise Managed User logins are `handle_shortcode`.
const OWNER = /^[A-Za-z0-9][\w-]{0,99}$/u;
const REPO = /^(?!\.{1,2}$)[\w.-]{1,100}$/u;

/** `owner/name` split and checked: it becomes two URL path segments. */
export const splitGithubRepo = (repo: string): { name: string; owner: string } | undefined => {
    const [owner, name, ...extra] = repo.split("/");

    return extra.length === 0 && owner !== undefined && name !== undefined && OWNER.test(owner) && REPO.test(name) ? { name, owner } : undefined;
};

const logins = new WeakMap<HostRequest, Promise<string>>();

/**
 * The signed-in login, read once per requester (one per action), since `@me` is not
 * documented for the REST search. A failed read is not kept, so a retry asks again.
 */
export const signedInLogin = (request: HostRequest): Promise<string> => {
    const known = logins.get(request);

    if (known) {
        return known;
    }

    const read = (async () => {
        const user = parse(z.object({ login: z.string() }), await readJson(await request("/user")));

        return user.login;
    })();

    logins.set(request, read);
    read.catch(() => logins.delete(request));

    return read;
};
