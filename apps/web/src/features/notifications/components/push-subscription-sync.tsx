"use client";

import { useAuth } from "@lunora/react";
import { tokenSessionId } from "@neore/client-runtime";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useEffect } from "react";

import useAfterFirstPaint from "@/hooks/use-after-first-paint";
import { useCRPC } from "@/lib/lunora/crpc";

import { renewBrowserPush } from "../lib/web-push-client";

/** Keeps this browser's push subscription with the sign-in that is open now (`renewBrowserPush`). */
const PushSubscriptionSync = () => {
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const isPainted = useAfterFirstPaint();
    const { token } = useAuth();
    // The session the server answers for. A changed password replaces the open one some moments before the bearer names it.
    const sessionId = token === null ? undefined : tokenSessionId(token);
    const { mutateAsync: subscribePush } = useMutation(crpc.notifications.push.subscribePush.mutationOptions());

    useEffect(() => {
        if (!isPainted || sessionId === undefined) {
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
    }, [crpc, isPainted, queryClient, sessionId, subscribePush]);

    return null;
};

export default PushSubscriptionSync;
