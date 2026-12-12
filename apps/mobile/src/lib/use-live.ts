import { useEffect, useState } from "react";

import { useAuth } from "@/auth/auth-state";
import { useOffline } from "@/offline/offline-context";
import type { Live, Scoped } from "@/projects/live-follow";
import { EMPTY_LIVE, followLive, liveFor } from "@/projects/live-follow";

/**
 * Follows one live query while the user is signed in with a token; the subscription ends with the screen. A start that
 * is still confirming the stored user holds none yet, and a subscription opened without one would be refused. Its answers
 * count as successful reads, so a screen whose subscription answers gets its write controls back after a reconnect.
 * A reconnect that only resumes the subscription is covered by `useProjectConfirm`.
 */
export const useLive = <T>(watch: (onRows: (rows: T[]) => void, onError: (message: string) => void) => () => void, key: string): Live<T> => {
    const { hasToken, status, user } = useAuth();
    const { reportRead } = useOffline();
    const scope = status === "signed-in" && hasToken && user ? `${user.id}:${key}` : undefined;
    const [live, setLive] = useState<Scoped<T>>({ ...EMPTY_LIVE, scope: "" });

    useEffect(() => {
        if (scope === undefined) {
            setLive({ ...EMPTY_LIVE, scope: "" });

            return undefined;
        }

        return followLive(scope, watch, setLive, () => reportRead("succeeded"));
        // `scope` stands for the user and everything `watch` closes over; `reportRead` is stable.
    }, [reportRead, scope]);

    return liveFor(live, scope);
};
