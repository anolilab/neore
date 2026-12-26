import type { LunoraClient } from "@lunora/react";
import { installBearer, TOKEN_RETRY_DELAY_MS, tokenRefreshDelayMs, tokenSessionId, tokenSubject } from "@neore/client-runtime";
import { useEffect, useRef } from "react";

import { getSessionAuthState } from "@/lib/auth/server-functions";
import { guarded } from "@/lib/guarded";

/**
 * Renews the RPC bearer before it expires (see `token-refresh.ts` in `@neore/client-runtime`). Each new token re-runs the effect with the new
 * schedule. A failed renewal keeps the current token.
 *
 * Renews it at once when the account's session was replaced (a changed password, two-factor turned on or off): within seconds the backend
 * takes the old session's bearer for nobody.
 */
const useBearerRenewal = (client: LunoraClient, token: string | null, session: { id: string; userId: string } | undefined): void => {
    const sessionId = session?.id;
    const userId = session?.userId;
    /** The session the bearer was last renewed for at once: one time each, so an answer that names another cannot renew in a loop. */
    const renewedForRef = useRef<string | undefined>(undefined);

    useEffect(() => {
        if (token === null) {
            return undefined;
        }

        const isReplaced =
            sessionId !== undefined &&
            renewedForRef.current !== sessionId &&
            tokenSubject(token) === userId &&
            tokenSessionId(token) !== undefined &&
            tokenSessionId(token) !== sessionId;
        const delay = isReplaced ? 0 : tokenRefreshDelayMs(token);

        if (delay === undefined) {
            return undefined;
        }

        let isCancelled = false;
        let timer: ReturnType<typeof setTimeout> | undefined;

        const scheduleRenewal = (wait: number) => {
            timer = setTimeout(
                guarded(async () => {
                    if (isReplaced) {
                        renewedForRef.current = sessionId;
                    }

                    try {
                        // The status tells an ended session apart from a failed read: only the first
                        // stops renewal. A `unknown` read (network, 429, 5xx) must be retried.
                        const { status, token: renewed } = await getSessionAuthState();

                        if (isCancelled) {
                            return;
                        }

                        if (status === "unauthenticated") {
                            // The session has ended: drop the bearer and stop renewing it.
                            client.setAuthToken(null, null);

                            return;
                        }

                        // The server can answer the token it already minted (it caches for a minute).
                        // Setting the same string changes nothing, so the effect would never re-run
                        // and renewal would stop for this session. Treat it as a failed attempt.
                        if (renewed && renewed !== token) {
                            installBearer(client, renewed);

                            return;
                        }

                        scheduleRenewal(TOKEN_RETRY_DELAY_MS);
                    } catch {
                        if (!isCancelled) {
                            scheduleRenewal(TOKEN_RETRY_DELAY_MS);
                        }
                    }
                }),
                wait,
            );
        };

        scheduleRenewal(delay);

        return () => {
            isCancelled = true;
            clearTimeout(timer);
        };
    }, [client, sessionId, token, userId]);
};

export default useBearerRenewal;
