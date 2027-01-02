import { useLingui } from "@lingui/react/macro";
import { useNavigate, useRouter } from "@tanstack/react-router";
import type { JSX } from "react";
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { useAuth } from "@/features/auth/lib/auth-ui-provider";
import { SIGNED_OUT } from "@/features/chat/core/utils/signed-out";
import { useUIStateStore } from "@/features/layout/stores/ui-state-store";
import { linkOptions } from "@/features/notifications/lib/link-target";
import useAfterFirstPaint from "@/hooks/use-after-first-paint";
import { trackEvent } from "@/lib/analytics";

import { getNativeDeviceStatus } from "./device-bridge";
import {
    completeNativeSignIn,
    onNativeCompose,
    onNativeDraft,
    onNativeFiles,
    onNativeMenuCommand,
    onNativeNavigate,
    onNativePageNotes,
    onNativeSignIn,
    settleNativePageNotes,
} from "./shell-inbox";
import WakeCheck from "./wake-check";

/** Only the desktop shell ever loads it. */
const DeviceRelay = lazy(async () => await import("@/features/devices/components/device-relay"));

/**
 * Lazy: the chat module is only needed inside the shell. The request waits in
 * a request channel until the NEW-thread composer takes it and sends it
 * (`features/chat/core/utils/composer-submit.ts`).
 */
const requestSend = async (text: string): Promise<void> => {
    const { requestComposerSubmit } = await import("@/features/chat/core/utils/composer-submit");

    requestComposerSubmit({ text });
};

/** Lazy, like `requestSend`: the new-thread composer takes the files and attaches them (`composer-submit.ts`). */

/**
 * Queues a dock drop for the new-chat composer. Returns the number of files of an earlier drop it replaced (another
 * account's), or `"switched"` when the account changed while the composer code loaded: the switch has let go of drops
 * for the account before already, so these are not queued either.
 */
const requestAttach = async (files: File[], accountId: string | undefined, currentAccount: () => string | undefined): Promise<number | "switched"> => {
    const { requestComposerAttach } = await import("@/features/chat/core/utils/composer-submit");

    if (accountId !== undefined && currentAccount() !== accountId) {
        return "switched";
    }

    return requestComposerAttach({ accountId, files });
};

/**
 * Mounted once in the root; does nothing outside the desktop shell. Inside it:
 *
 * - text from the Quick Composer, a `neore://new?text=` link or a share is sent
 *   as a new chat; files dropped on the dock icon are attached to a new chat;
 * - notes on places of a page go into the message box of the chat on screen, never sent;
 * - a system-browser sign-in the shell received is exchanged for a session
 *   cookie on this origin, then the page reloads signed in;
 * - a clicked system notification opens the in-app path it named (a chat that waits for an answer, for one);
 * - the application menu's New Chat opens the new-chat route (as the `newChat`
 *   shortcut does) and Settings opens the settings modal (as the sidebar's cog does);
 * - on desktop, for a signed-in account and after first paint, the device
 *   relay runs (`features/devices`): agent calls to this computer go to the
 *   shell, which asks the user in its own window.
 */
const NativeBridge = (): JSX.Element | null => {
    const { t } = useLingui();
    const navigate = useNavigate();
    const router = useRouter();
    const { authClient } = useAuth();
    const { data: session, isPending: sessionPending } = authClient.useSession();
    // The account a dock drop is for: undefined only while the session loads (the composer that opens takes it), and
    // signed out once it has loaded with no user. Read from a ref when a drop starts to be taken from the shell, so a
    // session that resolves never re-subscribes the listener mid-drain, and a switch during it never re-tags the files.
    const sessionUserId = session?.user?.id ?? (sessionPending ? undefined : SIGNED_OUT);
    const sessionUserIdRef = useRef(sessionUserId);

    useEffect(() => {
        sessionUserIdRef.current = sessionUserId;
    }, [sessionUserId]);

    // Read by the dock listener from a ref, so a locale change never re-subscribes it mid-drain either.
    const discardedMessage = t`The files arrived while the account changed, so they were not attached. Drop them again.`;
    const discardedMessageRef = useRef(discardedMessage);

    useEffect(() => {
        discardedMessageRef.current = discardedMessage;
    }, [discardedMessage]);

    const isSignedIn = session?.user !== undefined && session.user !== null && session.user.isAnonymous !== true;
    const isSignedInRef = useRef(isSignedIn);

    useEffect(() => {
        isSignedInRef.current = isSignedIn;
    }, [isSignedIn]);

    const replacedMessage = t`Files dropped earlier for another account were not attached. Drop them again.`;
    const replacedMessageRef = useRef(replacedMessage);

    useEffect(() => {
        replacedMessageRef.current = replacedMessage;
    }, [replacedMessage]);
    const afterFirstPaint = useAfterFirstPaint();
    const [hasDeviceTools, setHasDeviceTools] = useState(false);

    useEffect(() => {
        void getNativeDeviceStatus().then((status) => setHasDeviceTools(status !== undefined));
    }, []);

    const openNewChat = useCallback(async (): Promise<void> => {
        const { pathname } = router.state.location;

        if (pathname !== "/chat" && pathname !== "/chat/") {
            await navigate({ to: "/chat" });
        }
    }, [navigate, router]);

    useEffect(
        () =>
            onNativeCompose((text) => {
                void (async () => {
                    await requestSend(text);
                    await openNewChat();
                })();
            }),
        [openNewChat],
    );

    useEffect(
        () =>
            onNativeDraft((text) => {
                void (async () => {
                    // Into the composer, not sent: a link cannot send a message the user did not submit.
                    const { requestComposerRestore } = await import("@/features/chat/core/utils/composer-restore");

                    requestComposerRestore({ append: true, draftFrom: "shellLink", files: [], text });
                    await openNewChat();
                })();
            }),
        [openNewChat],
    );

    useEffect(
        () =>
            onNativeFiles(
                (files, accountId) => {
                    void (async () => {
                        const queued = await requestAttach(files, accountId, () => sessionUserIdRef.current);

                        if (queued === "switched") {
                            toast.error(discardedMessageRef.current);

                            return;
                        }

                        if (queued > 0) {
                            toast.error(replacedMessageRef.current);
                        }

                        await openNewChat();
                    })();
                },
                () => sessionUserIdRef.current,
                () => {
                    toast.error(discardedMessageRef.current);
                },
            ),
        [openNewChat],
    );

    useEffect(
        () =>
            onNativePageNotes(
                (batch, accountId) => {
                    void (async () => {
                        // Loaded only now: nothing of the notes weighs on the first load.
                        const { takeInPageNotes } = await import("@/features/chat/core/utils/page-note-intake");
                        const answer = await takeInPageNotes(batch, {
                            accountAtStart: accountId,
                            currentAccount: () => sessionUserIdRef.current,
                            isSignedIn: isSignedInRef.current,
                            openNewChat,
                            pathname: router.state.location.pathname,
                        });

                        if (answer !== undefined) {
                            await settleNativePageNotes(answer);
                        }
                    })();
                },
                () => sessionUserIdRef.current,
            ),
        [openNewChat, router],
    );

    useEffect(
        () =>
            onNativeMenuCommand((command) => {
                if (command === "settings") {
                    // The modal `useModalState("settings")` opens, as the sidebar's cog does.
                    useUIStateStore.getState().openModal("settings");

                    return;
                }

                void navigate({ search: {}, to: "/chat" });
            }),
        [navigate],
    );

    useEffect(
        () =>
            onNativeNavigate((path) => {
                void navigate(linkOptions(path));
            }),
        [navigate],
    );

    useEffect(
        () =>
            onNativeSignIn((signIn) => {
                void (async () => {
                    if (await completeNativeSignIn(signIn)) {
                        // Survives the full load: a loaded PostHog sends its batch on `pagehide`; before it has loaded the
                        // event waits in sessionStorage and the next page sends it (`queueEvent`).
                        trackEvent("desktop_signed_in", {});
                        // A full load: SSR, the RPC token and every cached query
                        // must all start from the new session.
                        globalThis.location.assign("/chat");
                    } else {
                        toast.error(t`Signing in through your browser did not work. Try again.`);
                    }
                })();
            }),
        [t],
    );

    const wake = session?.user ? <WakeCheck /> : null;

    if (!hasDeviceTools || !afterFirstPaint || !session?.user || session.user.isAnonymous === true) {
        return wake;
    }

    return (
        <>
            {wake}
            <Suspense fallback={null}>
                <DeviceRelay />
            </Suspense>
        </>
    );
};

export default NativeBridge;
