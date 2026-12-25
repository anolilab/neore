"use client";

import { useNavigate } from "@tanstack/react-router";
import { useCallback } from "react";

import { useUIStateStore } from "@/features/layout/stores/ui-state-store";

import type { ChatClick } from "./chat-open-place";
import { chatOpenPlaceFor, readChatOpenPlace } from "./chat-open-place";
import { isDesktopNow, useIsDesktop } from "./desktop-layout";
import { requestComposerFocus } from "./focus-composer";
import type { PaneOpenResult } from "./split-layout-store";
import { openThreadBesideFocusedPane, showThreadInSplitView } from "./split-layout-store";

/**
 * The number of the latest click. A click that a later one has overtaken must not navigate or move focus: its route change would
 * commit after the later chat has taken focus and pull focus back to the earlier one.
 */
const openIntents = { latest: 0 };

/** Whether the split view is on now. Read when it is needed: it can be turned off while a saved layout is being read. */
const isSplitViewOnNow = (): boolean => useUIStateStore.getState().preferences.splitViewEnabled === true;

/** Shows the chat's pane. Resolves to whether it is shown: a saved layout that cannot be read leaves it hidden, and the route still opens the chat. */
const showPaneQuietly = async (threadId: string, isLatest: () => boolean): Promise<boolean> => {
    try {
        await showThreadInSplitView(threadId, isLatest);

        return true;
    } catch {
        return false;
    }
};

/** Opens a chat in the main view from the keyboard, whatever place the setting names for links. With the split view on, its pane is shown and takes focus. */
export const useOpenChatInMainView = (): ((threadId: string) => void) => {
    const navigate = useNavigate();

    return useCallback(
        (threadId) => {
            openIntents.latest += 1;
            const intent = openIntents.latest;
            const isLatest = (): boolean => intent === openIntents.latest;

            const open = async (): Promise<void> => {
                const isShown = isSplitViewOnNow() && (await showPaneQuietly(threadId, isLatest));

                if (!isLatest()) {
                    return;
                }

                if (isShown) {
                    requestComposerFocus(threadId);
                }

                await navigate({ params: { threadId }, search: {}, to: "/chat/$threadId" });
            };

            void open();
        },
        [navigate],
    );
};

/**
 * The click handler for any link to a chat; a `Link` takes it through `useOpenChatLinkProps`. The place setting keeps its
 * old stored key, `subAgentOpenPlace`. It subscribes to the setting, the split view and the breakpoint, so
 * a link re-renders when any of them changes. `originThreadId` is the chat the link sits in: its pane is where the side panel opens.
 */
export const useOpenChatClick = (): ((threadId: string, click: ChatClick, originThreadId?: string) => void) => {
    const navigate = useNavigate();
    const chosenPlace = useUIStateStore((state) => readChatOpenPlace(state.preferences.subAgentOpenPlace));
    const isSplitViewOn = useUIStateStore((state) => state.preferences.splitViewEnabled === true);
    const isDesktop = useIsDesktop();

    return useCallback(
        (threadId, click, originThreadId) => {
            openIntents.latest += 1;
            const intent = openIntents.latest;
            const isLatest = (): boolean => intent === openIntents.latest;

            const openInMainView = async (): Promise<void> => {
                if (!isLatest()) {
                    return;
                }

                await navigate({ params: { threadId }, search: {}, to: "/chat/$threadId" });
            };

            // With the split view on, the chat's pane is shown first. A keyboard activation (`detail` 0) then moves focus into it, which
            // only a shown pane can take: a pane that is not shown never gets the request.
            const showPane = async (): Promise<void> => {
                if (!isSplitViewOnNow()) {
                    return;
                }

                const isShown = await showPaneQuietly(threadId, isLatest);

                if (isShown && click.detail === 0 && isLatest()) {
                    requestComposerFocus(threadId);
                }
            };

            // Below the breakpoint, or with the split view off, there is no side panel to open into.
            const place = chatOpenPlaceFor(chosenPlace, click, isSplitViewOn && isDesktop);

            if (place === "main") {
                // A route that already names the chat does not move focus, so the pane is shown before the route is read.
                const showInMainView = async () => {
                    await showPane();
                    await openInMainView();
                };

                void showInMainView();

                return;
            }

            // Every pane taken, or the layout unreadable: the chat opens in the main view, where it always opened.
            const openBeside = async () => {
                let result: PaneOpenResult | undefined;

                try {
                    result = await openThreadBesideFocusedPane(threadId, originThreadId, isLatest);
                } catch {
                    result = undefined;
                }

                // The split view may have been turned off, or the window narrowed, while the layout was read: the pane then sits in a hidden
                // layout or is the only one shown while the address names another chat, so the chat opens in the main view instead.
                const isPaneVisible = (result === "focused" || result === "opened") && isSplitViewOnNow() && isDesktopNow();

                if (isPaneVisible) {
                    if (click.detail === 0 && isLatest()) {
                        requestComposerFocus(threadId);
                    }

                    return;
                }

                await showPane();
                await openInMainView();
            };

            void openBeside();
        },
        [chosenPlace, isDesktop, isSplitViewOn, navigate],
    );
};
