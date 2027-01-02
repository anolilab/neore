"use client";

import { useLingui } from "@lingui/react/macro";
import { useEffect, useRef } from "react";

import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import { SIGN_OUT_CHOSEN, SIGNED_OUT_PATH } from "@/features/auth/lib/auth-view-paths";
import { clearLastAccountHint } from "@/features/auth/lib/last-account-hint";
import { clearPromptQueues } from "@/features/chat/core/stores/prompt-queue-session";
import { clearClones } from "@/features/chat/host/host-clone-memory";
import { dropStoredDrafts } from "@/features/chat/split/composer-drafts";
import { clearThreadListCache } from "@/features/chat/thread-list/lib/thread-list-cache";
import { cancelLargeKnowledgeUploads } from "@/features/knowledge/lib/large-upload-session";
import { useReleasePushOnSignOut } from "@/features/notifications/hooks/use-release-push-on-sign-out";
import { dropTaskHandOff } from "@/features/tasks/lib/task-hand-off";
import { resetAnalyticsIdentity, trackEvent } from "@/lib/analytics";
import { dropPendingCaptures } from "@/lib/analytics/posthog-client";
import { setNativeBadge } from "@/lib/native/bridge";

import { AUTH_TITLE } from "./auth-styles";

const SignOut = () => {
    const { t } = useLingui();
    const signingOut = useRef(false);

    const { authClient, basePath, viewPaths } = useAuth();
    const releasePush = useReleasePushOnSignOut();

    useEffect(() => {
        if (signingOut.current) {
            return;
        }

        signingOut.current = true;

        trackEvent("signed_out", {});

        // Before the sign-out call, so the error branch (an account the server already dropped) leaves none of this user's list behind either.
        clearThreadListCache();
        // The unsent drafts are this account's too; the page leaves without the sign-out handler that would drop them. Read from
        // the session, as no composer may have shown on this page load; when it cannot tell whose, every account's go.
        dropStoredDrafts(authClient.$store.atoms.session?.get().data?.user.id);
        dropTaskHandOff();
        // While the session still authenticates the request that frees what they reserved.
        cancelLargeKnowledgeUploads();

        // A full load of sign-in, not a reload: reloading `/auth/sign-out` would
        // mount this view again and sign out in a loop. A full load (rather than
        // a router navigation) also drops every client cache of the old session.
        const query = new URLSearchParams(globalThis.location.search);
        // Whoever has to sign in again goes back to their page. The sign-in form judges the destination, as in any link to it.
        const destination = query.get("redirectTo");
        const signInPath = `${basePath}/${viewPaths.SIGN_IN}${destination ? `?${new URLSearchParams({ redirectTo: destination }).toString()}` : ""}`;
        const wasChosen = query.has(SIGN_OUT_CHOSEN);

        // An error leaves too: after account deletion the server may already
        // have dropped the session, and a spinner forever helps nobody.
        // Push first, while the session still authenticates the server call.
        void releasePush().then(() =>
            authClient.signOut({
                fetchOptions: {
                    onResponse: () => {
                        // Settled either way: drop anything a push stored while the request ran (writes stay held until the next sign-in).
                        clearThreadListCache();
                    },
                    onError: () => {
                        // The session may still be active: keep the analytics identity, the queued prompts and the hint. One
                        // that had already ended is cleared by the signed-out start (`AuthRecovery` in `__root.tsx`).
                        // Events queued for PostHog go: the sign-in page may be someone else's, and they would be sent as them.
                        dropPendingCaptures();
                        globalThis.location.replace(signInPath);
                    },
                    onSuccess: async () => {
                        // The sign-in page that follows must not paint the chat layout optimistically for this account.
                        clearLastAccountHint();
                        clearPromptQueues();
                        clearClones();
                        resetAnalyticsIdentity();
                        // Only after the session ends: a failed sign-out keeps the badge.
                        await setNativeBadge(0);
                        globalThis.location.replace(wasChosen ? SIGNED_OUT_PATH : signInPath);
                    },
                },
            }),
        );
    }, [authClient, basePath, releasePush, viewPaths]);

    return (
        <p className={AUTH_TITLE} role="status">
            {t`Signing out…`}
        </p>
    );
};

export default SignOut;
