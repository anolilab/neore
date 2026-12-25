import { useEffect, useState } from "react";

import { useAuth } from "@/auth/auth-state";
import { isAgentSignInRelayOn } from "@/lib/config";
import { withCatch } from "@/lib/guarded";
import { getClient } from "@/lib/lunora";
import { useOffline } from "@/offline/offline-context";
import { settleQuietly } from "@/offline/quietly";

import { readSignInRelay } from "./api";

export interface SignInRelay {
    /** The answer is still out: show a wait, not "not available". */
    isChecking: boolean;
    isOn: boolean;
}

/**
 * Whether this account sees the screen that signs a coding agent in: the build's own switch (`isAgentSignInRelayOn`), or the server saying the rollout is on for
 * this account. Asked when the screen opens, for another account and again when the connection returns (`refreshTick`); never saved. A first read that fails, no token and a signed-out phone all read as off; a later one that fails keeps the account's earlier answer.
 */
export const useSignInRelay = (): SignInRelay => {
    const { hasToken, status, user } = useAuth();
    const { refreshTick } = useOffline();
    const [answer, setAnswer] = useState<{ isOn: boolean; userId: string }>();
    const isBuildOn = isAgentSignInRelayOn();
    const userId = status === "signed-in" && hasToken && !isBuildOn ? user?.id : undefined;

    useEffect(() => {
        if (userId === undefined) {
            return undefined;
        }

        let isActive = true;

        const ask = async () => {
            const isOn = await withCatch(
                async () => await readSignInRelay(getClient()),
                () => undefined,
            );

            // A read that fails keeps what this account was told before, so a screen in use does not switch itself off on a dropped connection; with nothing before it, off.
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

    if (isBuildOn) {
        return { isChecking: false, isOn: true };
    }

    // An answer given to another account counts for nothing.
    const own = answer?.userId === userId ? answer : undefined;

    return { isChecking: status === "loading" || (userId !== undefined && own === undefined), isOn: own?.isOn ?? false };
};
