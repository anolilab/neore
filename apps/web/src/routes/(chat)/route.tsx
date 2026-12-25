import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import { LUNORA_ID_SOURCE } from "@neore/client-runtime";
import { createFileRoute, Outlet, useLocation, useRouteContext } from "@tanstack/react-router";
import { lazy, Suspense } from "react";

import GlobalCommandPalette from "@/components/command-palette";
import { ModelPickerPopup } from "@/components/model-picker";
import ProgrammableSidebarProvider from "@/components/programmable-sidebar-provider";
import OptimisticAuthGate from "@/features/auth/components/optimistic-auth-gate";
import SignInRedirect from "@/features/auth/components/sign-in-redirect";
import UnauthenticatedGate from "@/features/auth/components/unauthenticated-gate";
import { DEFAULT_PAGINATION_OPTS } from "@/features/chat/core/constants/query-options";
import ChatLoadingSkeleton from "@/features/chat/loading/chat-loading-skeleton";
import RecentChatSwitcher from "@/features/chat/recent/recent-chat-switcher";
import { chatDefaultOpen, chatSidebarNames, chatSidebarStyle } from "@/features/chat/shell-layout";
import SignedOutChat from "@/features/chat/signed-out/signed-out-chat";
import { signedOutViewFor } from "@/features/chat/signed-out/signed-out-view";
import { KeyboardShortcutsManager } from "@/features/keyboard/components/keyboard-shortcuts-manager";
import useKeyboardShortcutHandler from "@/features/keyboard/hooks/use-keyboard-shortcut-handler";
import { PresentationViewerRoot } from "@/features/slides";
import { createLunoraQueryOptions } from "@/lib/lunora/crpc";
import { isAuthError } from "@/lib/utilities";

const CHAT_THREAD_PATH_RE = new RegExp(`^/chat/(${LUNORA_ID_SOURCE})$`);

const OnboardingDialog = lazy(() => import("@/features/onboarding/components/onboarding-dialog"));

/** Signed out under invite-only: the signed-out chat, a page that works signed out, or sign in first (`signedOutViewFor`). */
const SignedOutRoute = () => {
    const view = useLocation({ select: (location) => signedOutViewFor(location.pathname) });

    if (view === "chat") {
        return <SignedOutChat />;
    }

    if (view === "page") {
        return (
            <ProgrammableSidebarProvider defaultOpen={chatDefaultOpen} sidebarNames={chatSidebarNames} style={chatSidebarStyle}>
                <Outlet />
            </ProgrammableSidebarProvider>
        );
    }

    return (
        <SignInRedirect>
            <ChatLoadingSkeleton />
        </SignInRedirect>
    );
};

const SignedInLayout = () => {
    const handleShortcut = useKeyboardShortcutHandler();

    return (
        <>
            <GlobalCommandPalette />
            <ModelPickerPopup />
            <PresentationViewerRoot />
            <Suspense fallback={null}>
                <OnboardingDialog />
            </Suspense>
            <RecentChatSwitcher />
            <KeyboardShortcutsManager onShortcut={handleShortcut}>
                <ProgrammableSidebarProvider defaultOpen={chatDefaultOpen} sidebarNames={chatSidebarNames} style={chatSidebarStyle}>
                    <Outlet />
                </ProgrammableSidebarProvider>
            </KeyboardShortcutsManager>
        </>
    );
};

/** Paints the signed-in layout while Lunora's identity probe is still out, when the session is known (`OptimisticAuthGate`). */
const RouteComponent = () => {
    const authStatus = useRouteContext({ from: "__root__", select: (context) => context.authStatus });

    return (
        <OptimisticAuthGate
            authenticated={<SignedInLayout />}
            loading={<ChatLoadingSkeleton />}
            serverAuthStatus={authStatus}
            // A guest session when registration is open; the signed-out chat when it is invite-only.
            unauthenticated={<UnauthenticatedGate loading={<ChatLoadingSkeleton />} signedOut={<SignedOutRoute />} />}
        />
    );
};

export const Route = createFileRoute("/(chat)")({
    component: RouteComponent,
    // Preload thread list data when entering any chat route
    // This makes the thread sidebar load instantly
    staleTime: 30_000, // 30 seconds - thread list changes relatively infrequently
    preloadStaleTime: 30_000, // Keep preloaded data fresh for 30 seconds
    gcTime: 10 * 60 * 1000, // 10 minutes - keep thread list data in memory for fast back-navigation
    loader: async ({ context, location }) => {
        if (!context.isAuthenticated) {
            return;
        }

        try {
            const { pathname } = location;
            const threadRouteMatch = pathname.match(CHAT_THREAD_PATH_RE);
            const threadId = threadRouteMatch ? (threadRouteMatch[1] as Id<"threads">) : null;

            void context.queryClient.prefetchQuery(
                createLunoraQueryOptions(context.lunoraClient, api.chat.composite.getThreadListData, {
                    paginationOpts: { cursor: null, numItems: 100 },
                }),
            );

            void context.queryClient.prefetchQuery(
                createLunoraQueryOptions(context.lunoraClient, api.projects.functions.listProjects, {
                    paginationOpts: { cursor: null, endCursor: undefined, id: undefined, numItems: 100 },
                }),
            );

            void context.queryClient.prefetchQuery(createLunoraQueryOptions(context.lunoraClient, api.auth.functions.getUserSettings, {}));

            if (threadId) {
                const routerState = location.state as { isNewThread?: boolean } | undefined;
                const isNewThread = routerState?.isNewThread === true;

                if (!isNewThread) {
                    const seedThreadCaches = async () => {
                        const compositeData = (await context.queryClient.fetchQuery(
                            createLunoraQueryOptions(context.lunoraClient, api.chat.composite.getThreadWithData, {
                                threadId,
                                messageOpts: { cursor: null, numItems: 20 },
                            }),
                        )) as { messages?: unknown; thread?: unknown } | undefined;

                        if (!compositeData) {
                            return;
                        }

                        context.queryClient.setQueryData(
                            createLunoraQueryOptions(context.lunoraClient, api.chat.functions.getThread, { threadId }).queryKey,
                            compositeData.thread,
                        );
                        context.queryClient.setQueryData(
                            createLunoraQueryOptions(context.lunoraClient, api.chat.functions.getThreadUIMessages, {
                                threadId,
                                paginationOpts: DEFAULT_PAGINATION_OPTS,
                            }).queryKey,
                            compositeData.messages,
                        );
                    };

                    // Best-effort prefetch: a failure here must not surface as an unhandled rejection;
                    // the page loads its own data when it needs it.
                    void seedThreadCaches().catch(() => undefined);
                }
            }
        } catch (error) {
            if (!isAuthError(error)) {
                console.warn("[ChatRoute] Failed to prefetch:", error);
            }
        }
    },
});
