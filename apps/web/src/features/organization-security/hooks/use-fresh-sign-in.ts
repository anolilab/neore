import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { useCRPC } from "@/lib/lunora/crpc";

const isStale = (error: unknown): boolean => (error as { error?: { code?: unknown } } | null)?.error?.code === "FRESH_SIGN_IN_REQUIRED";

/**
 * Runs a change the backend takes only from a recent sign-in. One that is older is asked for a code, and the change goes on after it;
 * without two-factor the refusal is thrown on, and says to sign in again.
 */
export const useFreshSignIn = () => {
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const [waiting, setWaiting] = useState<{ work: () => Promise<void> }>();

    return {
        /** For `ConfirmSecondFactorDialog`. */
        confirm: {
            onConfirmed: async () => {
                await waiting?.work();
                setWaiting(undefined);
            },
            onOpenChange: (open: boolean) => {
                if (!open) {
                    setWaiting(undefined);
                }
            },
            open: waiting !== undefined,
        },
        run: async (work: () => Promise<void>) => {
            try {
                await work();
            } catch (error) {
                const standing = isStale(error)
                    ? await queryClient
                          .fetchQuery(crpc.organization_security.functions.getMySignInStanding.queryOptions({}, { live: false }))
                          .catch(() => undefined)
                    : undefined;

                if (standing?.twoFactorEnabled !== true) {
                    throw error;
                }

                setWaiting({ work });
            }
        },
    };
};
