/**
 * How GitHub names a repository (`github-repo.ts`) and who is signed in: what the driver and its issue reader both need, in a
 * file of its own so neither has to import the other.
 */
import z from "zod/v4";

import type { HostRequest } from "../origin-fetch";
import { parse, readJson } from "../response";

export { GITHUB_WEB_ORIGIN, splitGithubRepo } from "./github-repo";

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
