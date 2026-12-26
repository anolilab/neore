import { LunoraClient } from "@lunora/client";
import { createWsTicketMinter, watchAccessRefusal, wireLiveSocket } from "@neore/client-runtime";

import { getAccessToken } from "./access-token";
import { LUNORA_URL } from "./env";

/**
 * The client asks for `credentials: "include"` on every request. The extension
 * authenticates with its grant's bearer alone, so no cookie the browser holds
 * for the backend's origin may ride along (`lib/extension-grant.ts`).
 */
const fetchWithoutCookies: typeof fetch = async (input, init) => await fetch(input, { ...init, credentials: "omit" });

/**
 * An organization that refuses the sign-in refuses its next token too, and that answer is what ends the grant and says why
 * (`requestGrantAccessToken`). Asked now, or the panel would show errors until the current token runs out.
 */
const backendFetch = watchAccessRefusal(fetchWithoutCookies, () => {
    void getAccessToken({ force: true });
});

/**
 * A Lunora client that sends no cookie. Live queries run over a socket, which
 * cannot carry a header and (with no cookie) has no credential of its own: each
 * connect trades the bearer for a single-use ticket, as the web and mobile
 * clients do.
 */
export const createLunoraClient = (url: string): LunoraClient => {
    const client = new LunoraClient({ fetch: backendFetch, url });

    wireLiveSocket(client, createWsTicketMinter(url, backendFetch));

    return client;
};

/**
 * The one Lunora client for the panel. Its own module so `lunora.tsx` exports
 * components only, which is what Fast Refresh needs to hot-swap it.
 */
export const lunora = createLunoraClient(LUNORA_URL);
