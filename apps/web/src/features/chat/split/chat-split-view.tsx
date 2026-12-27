"use client";

import { useLingui } from "@lingui/react/macro";
import { isLunoraId } from "@neore/client-runtime";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@neore/ui/components/resizable";
import { useNavigate } from "@tanstack/react-router";
import type { FC } from "react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useShallow } from "zustand/react/shallow";

import { ChatProvider, useChatThread } from "@/features/chat/core/context/chat-context";
import { usePromptQueueStore } from "@/features/chat/core/stores/prompt-queue-store";
import ChatSiteHeader, { LockedChatSiteHeader } from "@/features/chat/header/chat-header";
import { LockedChatGate } from "@/features/chat/lock/locked-chat-gate";
import { useThreadShard } from "@/features/chat/sharing/use-thread-shard";
import ThreadSidebar, { LockedThreadSidebar } from "@/features/chat/sidebar/thread-sidebar";
import { noteChatOpened } from "@/features/chat/thread/composer-autofocus";
import Thread from "@/features/chat/thread/thread";
import { useThreadPaneState } from "@/features/chat/thread/use-thread-pane-state";
import { useUIStateStore } from "@/features/layout/stores/ui-state-store";

import { setSplitViewMounted } from "./composer-drafts";
import { useIsDesktop } from "./desktop-layout";
import { COMPOSER_INPUT, focusComposerWhenMounted, useComposerFocusRequest } from "./focus-composer";
import { leaveSplitView, restoreLiveComposerFor, syncFocusedModel, watchPaneFocus } from "./pane-state";
import { useFocusFollowsPaneSwitch } from "./pane-switch-focus";
import PaneTabStrip from "./pane-tab-strip";
import ScrollingPanes from "./scrolling-panes";
import type { SplitAction, SplitPane } from "./split-layout";
import { activeThreadIds, findTab, focusedThreadIdOf, MAX_PANES, MIN_PANE_PX } from "./split-layout";
import { readSavedLayoutOrEmpty, useSplitLayoutStore } from "./split-layout-store";
import { ActiveTabSync, LockedTabSync, TabInfoSync, TabThreadReaders } from "./tab-info";
import { createPendingRoute, usePaneCloseFocus, useRegisterTabRoute } from "./tab-strip-focus";
import { useLivePanes } from "./use-live-panes";
import { useTabShortcuts } from "./use-tab-shortcuts";

/** The width between two panes: the resize handle itself, one hairline. */
const GAP_PX = 1;

/**
 * Makes the focused pane's chat the one the global model state describes. Every pane's provider loads its chat's model into
 * that one store when it mounts or its chat loads, so after a background chat loads, the composer of the focused one would
 * otherwise show the wrong model.
 */
const FocusModelSync: FC<{ isFocused: boolean }> = ({ isFocused }) => {
    const { thread, threadId } = useChatThread();
    const model = thread?.activeAgent?.model ?? thread?.model;
    const mode = thread?.mode;
    const isLoaded = thread !== null && thread !== undefined;

    useEffect(() => {
        if (!(isFocused && threadId)) {
            return;
        }

        syncFocusedModel({ isLoaded, mode, model, threadId });
    }, [isFocused, isLoaded, mode, model, threadId]);

    return null;
};

interface PaneProps {
    canClose: boolean;
    initialMessage?: string;
    initialThread?: Parameters<typeof ChatProvider>[0]["initialThread"];
    isFocused: boolean;
    /** Whether the chat is mounted. A pane scrolled out of view shows its tabs only (`use-live-panes.ts`). */
    isLive: boolean;
    isRouteThread: boolean;
    jwtToken: string;
    onActivateTab: (tab: number, viaKeyboard?: boolean) => void;
    onClose: () => void;
    onCloseTab: (tab: number) => void;
    onFocus: () => void;
    /** The chat does not exist (deleted elsewhere): the pane has nothing to show. */
    onMissing: () => void;
    onNewChat: () => void;
    /** The pane's tabs; the chat below is the active one. */
    pane: SplitPane;
    /** The right-hand panel: the focused pane renders its chat's details into it, under its own gate and provider. */
    sidebarSlot: HTMLElement | null;
    threadId: string;
}

/**
 * One chat in the split view: a card with a header and the thread. Its provider stays mounted whether or not the pane has
 * focus, so a reply that is streaming into a background pane keeps streaming.
 */
const Pane: FC<PaneProps> = ({
    canClose,
    initialMessage,
    initialThread,
    isFocused,
    isLive,
    isRouteThread,
    jwtToken,
    onActivateTab,
    onClose,
    onCloseTab,
    onFocus,
    onMissing,
    onNewChat,
    pane,
    sidebarSlot,
    threadId,
}) => {
    const { t } = useLingui();
    const headingId = useId();
    // What every tab shows, filed by `TabInfoSync`: this changes only when a tab's own title, status or suffix does.
    const info = useSplitLayoutStore((state) => state.tabInfo);
    const setTitle = useSplitLayoutStore((state) => state.setTitle);
    const clearTitle = useSplitLayoutStore((state) => state.clearTitle);
    const paneRef = useRef<HTMLElement>(null);
    // Where this pane's chat header is drawn while the pane has focus: its actions in its strip, its title in a row above its chat.
    const [actionsSlot, setActionsSlot] = useState<HTMLElement | null>(null);
    const [titleSlot, setTitleSlot] = useState<HTMLElement | null>(null);
    const headerSlots = { actions: actionsSlot, title: titleSlot };
    // Set when the stub handed focus over: the composer is not there yet, so the focus follows once it is.
    const focusComposerRef = useRef(false);
    // A chat shared with the person lives on its owner's shard, and the page only settled the one in the URL.
    const shardReady = useThreadShard(threadId);
    // Read only once the shard is settled: before that a chat on another shard answers not-found, and the provider reads the same key.
    const { data: paneState, isError: paneReadFailed } = useThreadPaneState(threadId, { enabled: shardReady });
    const title = paneState?.title ?? t`Chat`;
    const panelId = `${headingId}-panel`;
    // The tab's own name for the chat, so the pane and its tab agree and two panes never share a name.
    const tabLabel = [info[threadId]?.title ?? title, info[threadId]?.suffix].filter(Boolean).join(" ");
    // The chat in the URL is the page's own: it is never closed from here, whatever a read says for a moment.
    // Only a read that answers null closes the pane; a failed read keeps it and says so.
    const isMissing = paneState === null && !isRouteThread;

    useEffect(() => {
        setTitle(threadId, title);
    }, [setTitle, threadId, title]);

    // The title is a pane's own while it is mounted. Once the pane is gone (another tab is shown) a rename would never reach it.
    useEffect(() => () => clearTitle(threadId), [clearTitle, threadId]);

    useEffect(() => {
        if (isMissing) {
            onMissing();
        }
    }, [isMissing, onMissing]);

    useEffect(() => {
        if (!(isFocused && focusComposerRef.current)) {
            return undefined;
        }

        return focusComposerWhenMounted(paneRef, (focused) => {
            if (focused) {
                focusComposerRef.current = false;
            }
        });
    }, [isFocused]);

    // A keyboard activation of a link that opened this pane asks for its composer: the request is consumed by this hook.
    useComposerFocusRequest(paneRef, threadId, isFocused);

    const activate = () => {
        focusComposerRef.current = true;
        onFocus();
    };

    // The header's button is the short way from the top of a pane to its composer: Tab from here would pass every message first.
    const focusComposer = () => {
        if (!isFocused) {
            activate();

            return;
        }

        paneRef.current?.querySelector<HTMLElement>(COMPOSER_INPUT)?.focus();
    };

    return (
        <section
            aria-label={tabLabel}
            className="flex h-full min-w-0 flex-col overflow-hidden"
            data-focused={isFocused ? "" : undefined}
            data-pane-thread-id={threadId}
            ref={paneRef}
        >
            <PaneTabStrip
                actionsSlotRef={setActionsSlot}
                canClosePane={canClose}
                info={info}
                isFocused={isFocused}
                onActivateTab={onActivateTab}
                onClosePane={onClose}
                onCloseTab={onCloseTab}
                onFocusComposer={focusComposer}
                onNewChat={onNewChat}
                pane={pane}
                paneKey={headingId}
                panelId={panelId}
            />
            <div aria-labelledby={`${headingId}-tab-${threadId}`} className="relative flex min-h-0 flex-1 flex-col" id={panelId} role="tabpanel">
                {/* The row (the title row's height, with its 8px below) keeps its height in a pane without focus, so the chat does not move when focus does. */}
                <div className="min-h-[calc(var(--header-height)+0.5rem)] shrink-0" ref={setTitleSlot} />
                {paneReadFailed && (
                    <p className="bg-card text-destructive absolute inset-x-0 top-0 z-10 px-3 py-2 text-sm" role="alert">
                        {t`Could not load this chat's details.`}
                    </p>
                )}
                {!shardReady && (
                    // A shared chat's shard is still being resolved: say so, since the pane has nothing else to show yet.
                    <p className="text-muted-foreground p-3 text-sm" role="status">
                        {t`Loading...`}
                    </p>
                )}
                {shardReady && !isLive && <p className="text-muted-foreground p-3 text-sm">{t`This chat loads when it is in view.`}</p>}
                {shardReady && isLive && (
                    <LockedChatGate
                        // The page keeps its header and its details panel while the focused chat is locked: neither needs the provider.
                        lockedExtras={
                            <>
                                <LockedTabSync threadId={threadId} />
                                {isFocused && <LockedChatSiteHeader split={headerSlots} />}
                                {isFocused && sidebarSlot && createPortal(<LockedThreadSidebar />, sidebarSlot)}
                            </>
                        }
                        threadId={threadId}
                    >
                        <ChatProvider initialThread={initialThread} jwtToken={jwtToken} splitPane threadId={threadId}>
                            <FocusModelSync isFocused={isFocused} />
                            <ActiveTabSync />
                            {isFocused && <ChatSiteHeader split={headerSlots} threadId={threadId} />}
                            {isFocused && sidebarSlot && createPortal(<ThreadSidebar threadId={threadId} />, sidebarSlot)}
                            <Thread
                                className="h-full min-h-0 flex-1"
                                composerActive={isFocused}
                                initialMessage={initialMessage}
                                onActivateComposer={activate}
                                splitPane
                            />
                        </ChatProvider>
                    </LockedChatGate>
                )}
            </div>
        </section>
    );
};

/** A panel with the keyboard-operable divider to its left. The divider is the one hairline between two panes of the chat panel. */
const PaneSlot: FC<{ children: React.ReactNode; index: number; label: string; threadId: string }> = ({ children, index, label, threadId }) => (
    <>
        {index > 0 && (
            <ResizableHandle
                aria-label={label}
                className="hover:bg-ring/50 focus-visible:bg-ring/50 focus-visible:ring-ring focus-visible:ring-2 focus-visible:ring-offset-0 after:aria-[orientation=vertical]:top-0! after:aria-[orientation=vertical]:left-1/2! after:aria-[orientation=vertical]:h-full! after:aria-[orientation=vertical]:w-3! after:aria-[orientation=vertical]:-translate-x-1/2! after:aria-[orientation=vertical]:translate-y-0!"
            />
        )}
        <ResizablePanel id={threadId} minSize={MIN_PANE_PX}>
            {children}
        </ResizablePanel>
    </>
);

interface ChatSplitViewProps {
    /** The route's `initialMessage`, for the chat in the URL only. */
    initialMessage?: string;
    initialThread?: PaneProps["initialThread"];
    jwtToken: string;
    /** The chat in the URL. It is shown (focused, or added as a tab of the focused pane) whenever it changes. Absent on `/chat`. */
    routeThreadId?: string;
    /** Where the right-hand panel goes; the page's panel wrapper. */
    sidebarSlot: HTMLElement | null;
}

/**
 * Up to three chats side by side, or up to eight that scroll sideways with "Scrolling panes" on (`scrolling-panes.tsx`). The URL
 * names one chat and stays put while focus moves between panes, so everything a pane does is keyed on the pane's own thread id,
 * never on the route. Below 768px the split is off: the focused chat shows alone.
 */
const ChatSplitView: FC<ChatSplitViewProps> = ({ initialMessage, initialThread, jwtToken, routeThreadId, sidebarSlot }) => {
    const { t } = useLingui();
    const layout = useSplitLayoutStore((state) => state.layout);
    const dispatch = useSplitLayoutStore((state) => state.dispatch);
    const navigate = useNavigate();
    const isDesktop = useIsDesktop();
    const isScrolling = useUIStateStore((state) => state.preferences.scrollingPanes === true);
    const info = useSplitLayoutStore((state) => state.tabInfo);
    const [ready, setReady] = useState(false);
    const lastRouteThreadId = useRef(routeThreadId);
    const containerRef = useRef<HTMLDivElement>(null);
    // The chat of a pane the person just closed: focus then moves to a surviving pane instead of being lost with the button.

    // Read by the unmount cleanup, which must not close over a render's values.
    const focusedRef = useRef<string | undefined>(undefined);
    const routeRef = useRef(routeThreadId);
    // The focused pane's chat when its draft was last brought back, so a change of focus (or a remount) brings back the next one.
    const previousFocusedRef = useRef<string | undefined>(undefined);

    useEffect(() => {
        setSplitViewMounted(true);

        const unwatch = watchPaneFocus();

        return () => {
            unwatch();

            leaveSplitView(focusedRef.current, routeRef.current);

            // The next mount starts from its own focus, and brings the parked draft back.
            previousFocusedRef.current = undefined;
            setSplitViewMounted(false);
        };
    }, []);

    useEffect(() => {
        let cancelled = false;
        const start = async () => {
            await readSavedLayoutOrEmpty();

            if (cancelled) {
                return;
            }

            dispatch({ isValid: (id) => isLunoraId(id), type: "prune" });

            if (routeThreadId !== undefined) {
                dispatch({ threadId: routeThreadId, type: "show" });
            }

            setReady(true);
        };

        void start();

        return () => {
            cancelled = true;
        };
        // Once: later changes of the route are handled below, after the saved layout is in.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // A saved layout read after the view started without it (a retry, once storage recovers) replaces the layout: the route's chat
    // is shown again. Changes made while the saved layout was unreadable are not kept: nothing is saved until it has been read.
    useEffect(
        () =>
            useSplitLayoutStore.persist.onFinishHydration(() => {
                // The saved panes are checked as the initial load checks them: an invalid ID would otherwise occupy a slot.
                dispatch({ isValid: (id) => isLunoraId(id), type: "prune" });

                const route = routeRef.current;

                if (route !== undefined) {
                    dispatch({ threadId: route, type: "show" });
                }
            }),
        [dispatch],
    );

    useEffect(() => {
        if (!ready || lastRouteThreadId.current === routeThreadId) {
            return;
        }

        lastRouteThreadId.current = routeThreadId;

        if (routeThreadId !== undefined) {
            dispatch({ threadId: routeThreadId, type: "show" });
        }
    }, [dispatch, ready, routeThreadId]);

    // The toast that offers a closed tab back moves the address the way a tab pick does.
    const routeToChat = useCallback(
        (threadId: string) => {
            void navigate({ params: { threadId }, search: {}, to: "/chat/$threadId" });
        },
        [navigate],
    );

    useRegisterTabRoute(routeToChat);

    // The navigation last asked for and not yet settled. A second action before the first commits compares against it, not against the
    // route that has not moved yet, so going from A to B and straight back to A ends on A.
    const [pendingRoute] = useState(createPendingRoute);

    useEffect(() => {
        pendingRoute.committed(routeThreadId);
    }, [pendingRoute, routeThreadId]);

    // A tab action. The address follows the focused pane's active chat, so when the focused chat is not the one the route names after
    // the action (a tab picked, the active one closed, a pane focused), the route moves to it. A close replaces the entry: going back
    // must not reopen the tab that was just closed. (That leaves the entry the closed chat sat on and the one before it both naming
    // the new chat when it was the previous stop; the browser gives no way to tell what the previous entry is, so going back instead
    // is not done.)
    const runTabAction = useCallback(
        (action: SplitAction) => {
            dispatch(action);

            const after = focusedThreadIdOf(useSplitLayoutStore.getState().layout);

            if (after !== undefined && after !== pendingRoute.target(routeRef.current)) {
                noteChatOpened();
                pendingRoute.request(after, () =>
                    navigate({
                        params: { threadId: after },
                        replace: action.type === "close" || action.type === "closeTab",
                        search: {},
                        to: "/chat/$threadId",
                    }),
                );
            }
        },
        [dispatch, navigate, pendingRoute],
    );

    // The tab keys act on the focused pane (`tab-shortcuts.ts`).
    const {
        cancel: cancelFocusAfterClose,
        closedPaneRef,
        closeTabAt,
        rememberTab: rememberTabFocus,
    } = usePaneCloseFocus({ containerRef, layout, runTabAction });

    useTabShortcuts({ cancel: cancelFocusAfterClose, closeTab: closeTabAt, rememberTab: rememberTabFocus, runTabAction });

    const focusedThreadId = focusedThreadIdOf(layout);
    const shownIds = activeThreadIds(layout);

    const queuedIds = usePromptQueueStore(useShallow((state) => shownIds.filter((id) => (state.queues[id]?.items.length ?? 0) > 0)));
    const isLivePane = useLivePanes(containerRef, shownIds, {
        focused: focusedThreadId,
        // The queue of a chat is sent by its mounted composer, one message after each reply.
        isBusy: (id) => queuedIds.includes(id),
        isEnabled: ready && isDesktop && shownIds.length > MAX_PANES,
        layoutKey: isScrolling ? "scrolling" : "sharing",
    });

    // The old pane's header and composer go away with the switch; focus they held follows to the new pane.
    useFocusFollowsPaneSwitch(containerRef, focusedThreadId);

    useEffect(() => {
        focusedRef.current = focusedThreadId;
        routeRef.current = routeThreadId;
    });

    // The composer's draft (text, attachments, references) is one global value. The outgoing pane's was parked when focus
    // moved (`watchPaneFocus`); the incoming one's comes back here, after its composer has mounted, so nothing the mount
    // does overwrites the restored text. On a remount nothing was outgoing, and the focused pane's parked draft returns too.
    useEffect(() => {
        if (!ready || focusedThreadId === undefined || previousFocusedRef.current === focusedThreadId) {
            return;
        }

        previousFocusedRef.current = focusedThreadId;
        restoreLiveComposerFor(focusedThreadId);
    }, [focusedThreadId, ready]);

    if (!ready || layout.panes.length === 0) {
        return <div className="h-full" />;
    }

    const closeThread = (threadId: string) => {
        const place = findTab(useSplitLayoutStore.getState().layout, threadId);

        if (place !== undefined) {
            dispatch({ pane: place.pane, tab: place.tab, type: "closeTab" });
        }
    };
    const renderPane = (threadId: string, index: number) => (
        <Pane
            canClose={layout.panes.length > 1}
            initialMessage={threadId === routeThreadId ? initialMessage : undefined}
            initialThread={threadId === routeThreadId ? initialThread : undefined}
            isFocused={index === layout.focus}
            isLive={isLivePane(threadId)}
            isRouteThread={threadId === routeThreadId}
            jwtToken={jwtToken}
            key={threadId}
            onActivateTab={(tab, viaKeyboard) => {
                // Enter or Space on a tab keeps focus on the tab that becomes active, in the strip it is remounted into (the pane switch
                // would otherwise send it to the composer). A pointer keeps going to the composer.
                const activated = layout.panes[index]?.tabs[tab];

                const before = useSplitLayoutStore.getState().layout;

                if (viaKeyboard && activated !== undefined) {
                    rememberTabFocus(activated);
                }

                runTabAction({ pane: index, tab, type: "activateTab" });

                if (useSplitLayoutStore.getState().layout === before) {
                    cancelFocusAfterClose();
                }
            }}
            onClose={() => {
                closedPaneRef.current = { index, threadId };
                runTabAction({ index, type: "close" });
            }}
            onCloseTab={(tab) => closeTabAt(index, tab)}
            onFocus={() => dispatch({ index, type: "focus" })}
            onMissing={() => closeThread(threadId)}
            onNewChat={() => {
                dispatch({ index, type: "focus" });
                void navigate({ search: {}, to: "/chat" });
            }}
            pane={layout.panes[index] as SplitPane}
            sidebarSlot={sidebarSlot}
            threadId={threadId}
        />
    );

    if (!isDesktop) {
        const focusedPane = focusedThreadId as string;

        return (
            <div className="h-full min-h-0 p-2 pt-0" data-split-view="" ref={containerRef}>
                {renderPane(focusedPane, layout.focus)}
                <TabInfoSync />
                <TabThreadReaders routeThreadId={routeThreadId} />
            </div>
        );
    }

    const readers = <TabThreadReaders pausedIds={shownIds.filter((id) => !isLivePane(id))} routeThreadId={routeThreadId} />;

    if (isScrolling) {
        return (
            <div className="h-full min-h-0" data-split-view="" ref={containerRef}>
                <ScrollingPanes dispatch={dispatch} info={info} layout={layout} renderPane={renderPane} />
                <TabInfoSync />
                {readers}
            </div>
        );
    }

    const hasSizes = shownIds.every((id) => layout.sizes[id] !== undefined);
    const minWidth = layout.panes.length * MIN_PANE_PX + (layout.panes.length - 1) * GAP_PX;

    return (
        <div className="h-full min-h-0 overflow-x-auto" data-split-view="" ref={containerRef}>
            <ResizablePanelGroup
                className="h-full"
                defaultLayout={hasSizes ? layout.sizes : undefined}
                onLayoutChanged={(sizes) => dispatch({ sizes, type: "resize" })}
                style={{ minWidth }}
            >
                {shownIds.map((threadId, index) => {
                    // The divider before this pane sits between the chats at positions `index` and `next` (1-based).
                    const next = index + 1;

                    return (
                        <PaneSlot index={index} key={threadId} label={t`Resize chats ${index} and ${next}`} threadId={threadId}>
                            {renderPane(threadId, index)}
                        </PaneSlot>
                    );
                })}
            </ResizablePanelGroup>
            <TabInfoSync />
            {readers}
        </div>
    );
};

export default ChatSplitView;
