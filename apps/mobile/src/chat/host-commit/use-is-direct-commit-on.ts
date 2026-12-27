import { useEffect, useState } from "react";

import { useAuth } from "@/auth/auth-state";
import { withCatch } from "@/lib/guarded";
import { getClient } from "@/lib/lunora";
import { useOffline } from "@/offline/offline-context";
import { settleQuietly } from "@/offline/quietly";

import { readDirectCommitFlag } from "./api";

/**
 * Whether this account is shown the commit action: the server's answer for the flag `direct-commit-pr`, the one the web reads (the phone's own PostHog client is
 * opted out with remote flags off, so it asks the server, as the sign-in screen does). Asked when the chat opens, for another account and again when the
 * connection returns (`refreshTick`); never saved. A first read that fails, no token and a signed-out phone all read as off; a later one that fails keeps the
 * account's earlier answer. `isEnabled` is false for a chat that is not on a computer: nothing is asked, so a cloud chat spends none of the server's limit.
 */
export const useIsDirectCommitOn = (isEnabled: boolean): boolean => {
    const { hasToken, status, user } = useAuth();
    const { refreshTick } = useOffline();
    const [answer, setAnswer] = useState<{ isOn: boolean; userId: string }>();
    const userId = isEnabled && status === "signed-in" && hasToken ? user?.id : undefined;

    useEffect(() => {
        if (userId === undefined) {
            return undefined;
        }

        let isActive = true;

        const ask = async () => {
            const isOn = await withCatch(
                async () => await readDirectCommitFlag(getClient()),
                () => undefined,
            );

            if (isActive) {
                setAnswer((before) => {
                    return { isOn: isOn ?? (before?.userId === userId && before.isOn), userId };
                });
            }
        };

        settleQuietly(ask());

        return () => {
            isActive = false;
        };
    }, [refreshTick, userId]);

    // An answer given to another account counts for nothing.
    return answer?.userId === userId && answer?.isOn === true;
};
