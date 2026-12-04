"use client";

import { useLingui } from "@lingui/react/macro";
import { isLunoraId } from "@neore/client-runtime";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@neore/ui/components/resizable";
import cn from "@neore/ui/utils/cn";
import { getPlatformModifierForEvents } from "@neore/ui/utils/keyboard-shortcuts";
import { useNavigate } from "@tanstack/react-router";
import type { FC } from "react";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { ChatProvider, useChatThread } from "@/features/chat/core/context/chat-context";
import ChatSiteHeader, { LockedChatSiteHeader } from "@/features/chat/header/chat-header";
import { LockedChatGate } from "@/features/chat/lock/locked-chat-gate";
import { useThreadShard } from "@/features/chat/sharing/use-thread-shard";
import ThreadSidebar, { LockedThreadSidebar } from "@/features/chat/sidebar/thread-sidebar";
import Thread from "@/features/chat/thread/thread";
import { useThreadPaneState } from "@/features/chat/thread/use-thread-pane-state";

import { setSplitViewMounted } from "./composer-drafts";
import { useIsDesktop } from "./desktop-layout";
import { COMPOSER_INPUT, focusComposerWhenMounted, useComposerFocusRequest } from "./focus-composer";
import { leaveSplitView, restoreLiveComposerFor, syncFocusedModel, watchPaneFocus } from "./pane-state";
import { useFocusFollowsPaneSwitch } from "./pane-switch-focus";
import PaneTabStrip from "./pane-tab-strip";
import type { SplitAction, SplitPane } from "./split-layout";
import { activeThreadIds, findTab, focusedThreadIdOf, MIN_PANE_PX } from "./split-layout";
import { readSavedLayoutOrEmpty, useSplitLayoutStore } from "./split-layout-store";
import { ActiveTabSync, LockedTabSync, TabInfoSync, TabThreadReaders } from "./tab-info";
import { isTabShortcutBlocked, tabShortcutFor } from "./tab-shortcuts";
import { createPendingRoute, focusSurvivingPane, isFocusInStrip, useFocusAfterTabClose, useRegisterTabRoute } from "./tab-strip-focus";

/** The space between two panes: the resize handle itself, so there is no line between them. */
const GAP_PX = 8;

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
    /** Where the focused pane's header goes; the page's header slot. */
    headerSlot: HTMLElement | null;
    initialMessage?: string;
    initialThread?: Parameters<typeof ChatProvider>[0]["initialThread"];
    isFocused: boolean;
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
    headerSlot,
    isFocused,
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
            className={cn(
                "border-border bg-card flex h-full min-w-0 flex-col overflow-hidden rounded-[14px] border outline-2 -outline-offset-2",
                isFocused ? "outline-ring/40" : "outline-transparent",
            )}
            data-focused={isFocused ? "" : undefined}
            data-pane-thread-id={threadId}
            ref={paneRef}
        >
            <PaneTabStrip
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
            <div aria-labelledby={`${headingId}-tab-${threadId}`} className="relative min-h-0 flex-1" id={panelId} role="tabpanel">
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
                {shardReady && (
                    <LockedChatGate
                        // The page keeps its header and its details panel while the focused chat is locked: neither needs the provider.
                        lockedExtras={
                            <>
                                <LockedTabSync threadId={threadId} />
                                {isFocused && headerSlot && createPortal(<LockedChatSiteHeader />, headerSlot)}
                                {isFocused && sidebarSlot && createPortal(<LockedThreadSidebar />, sidebarSlot)}
                            </>
                        }
                        threadId={threadId}
                    >
                        <ChatProvider initialThread={initialThread} jwtToken={jwtToken} splitPane threadId={threadId}>
                            <FocusModelSync isFocused={isFocused} />
                            <ActiveTabSync />
                            {isFocused && headerSlot && createPortal(<ChatSiteHeader threadId={threadId} />, headerSlot)}
                            {isFocused && sidebarSlot && createPortal(<ThreadSidebar threadId={threadId} />, sidebarSlot)}
                            <Thread className="h-full" composerActive={isFocused} initialMessage={initialMessage} onActivateComposer={activate} splitPane />
                        </ChatProvider>
                    </LockedChatGate>
                )}
            </div>
        </section>
    );
};

/** A panel with the keyboard-operable divider to its left. The divider is the gap: it has no line. */
const PaneSlot: FC<{ children: React.ReactNode; index: number; label: string; threadId: string }> = ({ children, index, label, threadId }) => (
    <>
        {index > 0 && (
            <ResizableHandle
                aria-label={label}
                className="hover:bg-border/60 focus-visible:bg-border/60 focus-visible:ring-ring bg-transparent focus-visible:ring-2 focus-visible:ring-offset-0 aria-[orientation=vertical]:w-2"
            />
        )}
        <ResizablePanel id={threadId} minSize={MIN_PANE_PX}>
            {children}
        </ResizablePanel>
    </>
);

interface ChatSplitViewProps {
    /** Where the focused pane's header goes; the page's header wrapper. Without one no header shows. */
    headerSlot?: HTMLElement | null;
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
 * Up to three chats side by side. The URL names one chat and stays put while focus moves between panes, so everything a pane
 * does is keyed on the pane's own thread id, never on the route. Below 768px the split is off: the focused chat shows alone.
 */
const ChatSplitView: FC<ChatSplitViewProps> = ({ headerSlot = null, initialMessage, initialThread, jwtToken, routeThreadId, sidebarSlot }) => {
    const { t } = useLingui();
    const layout = useSplitLayoutStore((state) => state.layout);
    const dispatch = useSplitLayoutStore((state) => state.dispatch);
    const navigate = useNavigate();
    const isDesktop = useIsDesktop();
    const [ready, setReady] = useState(false);
    const lastRouteThreadId = useRef(routeThreadId);
    const containerRef = useRef<HTMLDivElement>(null);
    // The chat of a pane the person just closed: focus then moves to a surviving pane instead of being lost with the button.
    const closedPaneRef = useRef<{ focusTab?: boolean; index: number; threadId: string } | null>(null);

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

    const { cancel: cancelFocusAfterClose, remember: rememberFocusAfterClose, rememberTab: rememberTabFocus } = useFocusAfterTabClose(layout);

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
    useEffect(() => {
        const isMac = getPlatformModifierForEvents() === "cmd";
        const onKeyDown = (event: KeyboardEvent) => {
            const shortcut = tabShortcutFor(event, isMac);
            const { layout: current } = useSplitLayoutStore.getState();
            const pane = current.panes[current.focus];

            if (shortcut === undefined || pane === undefined || isTabShortcutBlocked(event)) {
                return;
            }

            event.preventDefault();

            const count = pane.tabs.length;
            let tab = pane.active;

            if (shortcut.type === "step") {
                tab = (pane.active + shortcut.delta + count) % count;
            } else if (shortcut.type === "jump") {
                tab = (shortcut.number === 9 ? count : shortcut.number) - 1;
            }

            if (shortcut.type === "close") {
                runTabAction({ pane: current.focus, tab: pane.active, type: "closeTab" });
            } else {
                runTabAction({ pane: current.focus, tab, type: "activateTab" });
            }
        };

        document.addEventListener("keydown", onKeyDown);

        return () => document.removeEventListener("keydown", onKeyDown);
    }, [runTabAction]);

    const focusedThreadId = focusedThreadIdOf(layout);
    const shownIds = activeThreadIds(layout);
    // A stable key of the shown chats: a resize makes a new `layout`, and must not re-run the focus move after a close.
    const shownKey = shownIds.join(",");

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

    useEffect(() => {
        const closed = closedPaneRef.current;

        if (!closed || shownKey.split(",").includes(closed.threadId)) {
            return undefined;
        }

        closedPaneRef.current = null;

        // The pane that took the closed one's place, or the one before it, is its neighbour; otherwise the first.
        const isNeighbour = layout.focus === closed.index || layout.focus === closed.index - 1;
        const shown = shownKey.split(",");
        const target = isNeighbour ? shown[layout.focus] : shown[0];
        const frame = requestAnimationFrame(() => {
            const panes = containerRef.current?.querySelectorAll<HTMLElement>("[data-pane-thread-id]") ?? [];
            const pane = [...panes].find((node) => node.dataset.paneThreadId === target) ?? panes[0];

            focusSurvivingPane(pane, closed.focusTab === true);
        });

        return () => cancelAnimationFrame(frame);
    }, [layout.focus, shownKey]);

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
            headerSlot={headerSlot}
            initialMessage={threadId === routeThreadId ? initialMessage : undefined}
            initialThread={threadId === routeThreadId ? initialThread : undefined}
            isFocused={index === layout.focus}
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
            onCloseTab={(tab) => {
                // The last tab closes its pane, and focus then moves to a surviving pane as it does for the pane's own close.
                if (layout.panes[index]?.tabs.length === 1 && layout.panes.length > 1) {
                    // Focus goes to the surviving pane's active tab when the close was made from the strip.
                    closedPaneRef.current = { focusTab: isFocusInStrip(), index, threadId };
                }

                // Focus follows to the neighbouring tab, in this pane or any other (an unfocused pane's tab is closed the same way).
                const before = useSplitLayoutStore.getState().layout;

                rememberFocusAfterClose(before, index, tab);
                runTabAction({ pane: index, tab, type: "closeTab" });

                if (useSplitLayoutStore.getState().layout === before) {
                    cancelFocusAfterClose();
                }
            }}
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

    const hasSizes = shownIds.every((id) => layout.sizes[id] !== undefined);
    const minWidth = layout.panes.length * MIN_PANE_PX + (layout.panes.length - 1) * GAP_PX;

    return (
        <div className="h-full min-h-0 overflow-x-auto p-2 pt-0" data-split-view="" ref={containerRef}>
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
            <TabThreadReaders routeThreadId={routeThreadId} />
        </div>
    );
};

export default ChatSplitView;
