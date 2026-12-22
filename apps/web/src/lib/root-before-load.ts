import { installBearer, tokenStillValid } from "@neore/client-runtime";

import { getSessionAuthState } from "@/lib/auth/server-functions";
import { sessionChangeCount } from "@/lib/auth/shared-session";
import { OFFLINE_SHELL_PATH, offlineShellRootContext } from "@/lib/offline-shell";
import { readRequestContext } from "@/lib/request-context";

interface RootBeforeLoadOptions {
    context: { lunoraClient: { getAuthToken: () => string | null; setAuthToken: (token: string | null, subject: string | null) => void } };
    location: { pathname: string };
}

/**
 * How long a signed-in read is trusted. Past it the next navigation asks again, so a session ended
 * from another device still reaches the route guards within this time, not only at token renewal.
 */
export const CONFIRMED_READ_MAX_AGE_MS = 5 * 60 * 1000;

/** A browser session read that answered signed in: when it started, at which `sessionChangeCount()`, and its token. */
interface ConfirmedRead {
    at: number;
    changes: number;
    token: string;
}

/**
 * Browser only. `started` numbers the session reads, so only the latest one started may set
 * `read`: an older answer that lands after a newer one must not restore a session that ended.
 * Nothing is confirmed at page load, so the first client navigation reads the session.
 */
const confirmed: { read: ConfirmedRead | undefined; started: number } = { read: undefined, started: 0 };

/**
 * The token a client navigation may keep without asking the server: the token the latest session
 * read returned, while the client still holds it, it has more than a minute left (`tokenStillValid`,
 * which a device clock that is off cannot stretch), the read is less than `CONFIRMED_READ_MAX_AGE_MS`
 * old, and nothing has possibly changed the session since (`sessionChangeCount`). Anything else (no
 * token, a renewed token, near expiry, a sign-in or sign-out, a return to the tab or window) reads
 * the session as the first load does.
 *
 * What this skips is one server-function round trip per navigation, nothing the backend
 * checks: every RPC still carries the token, which the backend verifies. `AuthRecovery`
 * renews the token and drops it when the session has ended, and the next navigation then
 * reads the session again.
 */
const reusableToken = (client: RootBeforeLoadOptions["context"]["lunoraClient"]): string | undefined => {
    const { read } = confirmed;

    if (!read || import.meta.env.SSR || read.changes !== sessionChangeCount() || Date.now() - read.at > CONFIRMED_READ_MAX_AGE_MS) {
        return undefined;
    }

    return client.getAuthToken() === read.token && tokenStillValid(read.token, read.at) ? read.token : undefined;
};

/**
 * The root route's `beforeLoad` (`src/routes/__root.tsx`), here so it can be
 * tested without importing the whole root module.
 */
const rootBeforeLoad = async (options: RootBeforeLoadOptions) => {
    // The offline shell is kept on disk by the service worker: render it for nobody, never read the session.
    // Server-only: the worker serves the kept HTML under the window's own URL, so the client never runs this branch.
    if (import.meta.env.SSR && options.location.pathname === OFFLINE_SHELL_PATH) {
        const { nonce } = await readRequestContext(options);

        return offlineShellRootContext(nonce);
    }

    const reused = reusableToken(options.context.lunoraClient);

    if (reused) {
        const changesBefore = sessionChangeCount();
        const { nonce, posthog } = await readRequestContext(options);

        // A sign-in, sign-out or switch while the context was read: the reused token may be the old session's, so the
        // session is read as on any other navigation below.
        if (sessionChangeCount() === changesBefore && reusableToken(options.context.lunoraClient) === reused) {
            return { authStatus: "authenticated" as const, isAuthenticated: true, nonce, token: reused, posthog };
        }
    }

    // Taken before the read: a change while it is out leaves the answer unconfirmed.
    const changesAtRead = sessionChangeCount();
    const readAt = Date.now();

    confirmed.started += 1;
    const readNumber = confirmed.started;

    // CSP nonce (security-middleware) and PostHog flags (posthog-middleware)
    // arrive as `serverContext`, not on the router context — see
    // `readRequestContext`. Read in parallel with the token: during SSR both
    // are network round trips on the TTFB path.
    // A failed token read (offline, 5xx, network) is `unknown`, not a thrown error: a throw
    // here replaces the whole document with the error component.
    const [{ status: authStatus, token }, { nonce, posthog }] = await Promise.all([
        getSessionAuthState().catch(() => {
            return { status: "unknown" as const, token: undefined };
        }),
        readRequestContext(options),
    ]);

    // A sign-in, sign-out or switch while this read was out: its answer is the old session's. Neither installed nor
    // returned to the guards; the session is read again under the new one.
    if (!import.meta.env.SSR && sessionChangeCount() !== changesAtRead) {
        return rootBeforeLoad(options);
    }

    // In the browser only the newest read sets the client's bearer: an older signed-in answer landing after a newer
    // switch or sign-out must not put the previous account's token back. A newer "no session" clears it; a failed read
    // (`unknown`) keeps it. A server render has one read per request.
    const isNewest = import.meta.env.SSR || readNumber === confirmed.started;

    if (isNewest && token) {
        installBearer(options.context.lunoraClient, token);
    } else if (isNewest && authStatus === "unauthenticated") {
        options.context.lunoraClient.setAuthToken(null, null);
    }

    // Only a signed-in answer is reused; `unknown` and `unauthenticated` are asked again next time.
    if (!import.meta.env.SSR && readNumber === confirmed.started) {
        confirmed.read = authStatus === "authenticated" && token ? { at: readAt, changes: changesAtRead, token } : undefined;
    }

    return {
        // `unknown` = the token fetch FAILED (429/5xx/network) for a request with a
        // session cookie. Guards redirect only on `unauthenticated` — see `lib/auth/route-guard.ts`.
        authStatus,
        isAuthenticated: !!token,
        nonce,
        token,
        posthog,
    };
};

export default rootBeforeLoad;
