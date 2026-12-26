"use client";

import { useAuth } from "@lunora/react";
import { tokenSessionId } from "@neore/client-runtime";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

import useAfterFirstPaint from "@/hooks/use-after-first-paint";
import { authClient } from "@/lib/auth/client";
import { useCRPC } from "@/lib/lunora/crpc";

import { renewBrowserPush } from "../lib/web-push-client";

/** Keeps this browser's push subscription with the sign-in that is open now (`renewBrowserPush`). */
const PushSubscriptionSync = () => {
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const isPainted = useAfterFirstPaint();
    const sessionId = authClient.useSession().data?.session.id;
    const { token } = useAuth();
    // A changed password replaces the session: until the bearer names the new one, the server would answer for the old.
    const isBearerCurrent = token !== null && tokenSessionId(token) === sessionId;
    const { mutateAsync: subscribePush } = useMutation(crpc.notifications.push.subscribePush.mutationOptions());

    useEffect(() => {
        if (!isPainted || sessionId === undefined || !isBearerCurrent) {
            return;
        }

        renewBrowserPush(
            async (endpoint) =>
                await queryClient.fetchQuery({
                    ...crpc.notifications.push.getPushSubscriptionStatus.queryOptions({ endpoint }, { live: false }),
                    staleTime: 0,
                }),
            subscribePush,
        ).catch(() => {
            // Tried again on the next load.
        });
    }, [crpc, isBearerCurrent, isPainted, queryClient, sessionId, subscribePush]);

    return null;
};

export default PushSubscriptionSync;
