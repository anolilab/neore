/**
 * Assistant - Main chat entry point using ChatProvider
 */

import { useLingui } from "@lingui/react/macro";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@neore/ui/components/resizable";
import { SidebarInset } from "@neore/ui/components/sidebar";
import useIsHydrated from "@neore/ui/hooks/use-hydrated";
import type { CSSProperties, FC, ReactNode } from "react";
import { lazy, Suspense, useCallback, useState } from "react";

import { ChatProvider } from "@/features/chat/core/context/chat-context";
import type { ModelId } from "@/features/chat/core/stores/model-store";
import { shellPanelClass } from "@/features/chat/shell-layout";
import AppSidebar from "@/features/layout/components/app-sidebar";
import ShellRailTop from "@/features/layout/components/shell-rail-top";
import ShellTopBar from "@/features/layout/components/shell-top-bar";
import { useUIStateStore } from "@/features/layout/stores/ui-state-store";
import usePromptLoader from "@/features/prompts/hooks/use-prompt-loader";

import ChatSiteHeader from "./header/chat-header";
import SearchPanel from "./search/search-panel";
import { CHAT_MIN, SIDE_PANEL_MIN, useSidePanelSize } from "./side-panel-size";
import ThreadSidebar from "./sidebar/thread-sidebar";
import { focusedThreadIdOf } from "./split/split-layout";
import { useSplitLayoutStore } from "./split/split-layout-store";
import Thread from "./thread/thread";
import ThreadList from "./thread-list/thread-list";
import ThreadListDock from "./thread-list/thread-list-dock";
import ThreadListHeader from "./thread-list/thread-list-header";
import useCanvasPanel from "./use-canvas-panel";

// Loaded only for people who turned the split view on.
const ChatSplitView = lazy(() => import("./split/chat-split-view"));

interface ThreadData {
    _id: string;
    branchName?: string;
    branchPoint?: number;
    customSystemPrompt?: string;
    enabledFeatures?: string[];
    language?: string;
    mode?: "text" | "image" | "video";
    model: string;
    parentThreadId?: string;
    reasoningEffort?: number;
    statelessMode?: boolean;
    status?: string;
    title?: string;
}

interface AssistantProperties {
    initialMessage?: string;
    initialThread?: ThreadData | null;
    jwtToken: string;
    model?: ModelId;
    promptId?: string;
    threadId?: string;
}

/** The chat shell's frame: the bar across the window, and under it the rail, the thread list, the panel and the details panel. */
const ShellFrame: FC<{ children: ReactNode }> = ({ children }) => (
    <div className="animate-in fade-in flex h-dvh w-full flex-col duration-150">
        <ShellTopBar />
        <div className="flex min-h-0 flex-1">
            <AppSidebar content={<ThreadList />} footer={<ThreadListDock />} header={<ThreadListHeader />} name="assistant" railTop={<ShellRailTop />} />
            {children}
        </div>
    </div>
);

const AssistantContent: FC<{
    initialMessage?: string;
    promptId?: string;
    threadId?: string;
}> = ({ initialMessage, promptId, threadId }) => {
    const { t } = useLingui();

    // Load prompt if promptId is provided (must be inside ChatProvider)
    usePromptLoader(promptId);
    const { isPanelOpen, label: panelLabel, panel } = useCanvasPanel(threadId);
    const { chatSize, onLayoutChanged, panelRef, panelSize, resetSize } = useSidePanelSize(50);
    const rightSidebarWidth = useUIStateStore((s) => s.rightSidebarWidth);

    return (
        <ShellFrame>
            <SidebarInset className={shellPanelClass} data-focus-area="thread">
                <SearchPanel>
                    <ChatSiteHeader threadId={threadId} />
                    {/* The thread keeps its place in the group whether or not the side panel is open: moving it would remount it,
                        which scrolls it to the bottom and reloads every attachment preview in it. */}
                    <ResizablePanelGroup className="h-[calc(100%-var(--header-height))]" onLayoutChanged={onLayoutChanged}>
                        <ResizablePanel defaultSize={isPanelOpen ? chatSize : "100%"} id="thread" minSize={isPanelOpen ? `${CHAT_MIN}%` : undefined}>
                            <Thread className="h-full" initialMessage={initialMessage} />
                        </ResizablePanel>
                        {isPanelOpen && <ResizableHandle disableDoubleClick onDoubleClick={resetSize} withHandle />}
                        {isPanelOpen && (
                            <ResizablePanel
                                aria-label={panelLabel}
                                data-focus-area="canvas"
                                defaultSize={panelSize}
                                id="canvas"
                                minSize={`${SIDE_PANEL_MIN}%`}
                                panelRef={panelRef}
                                role="region"
                            >
                                {panel}
                            </ResizablePanel>
                        )}
                    </ResizablePanelGroup>
                </SearchPanel>
            </SidebarInset>
            <div
                aria-label={t`Chat details`}
                data-sidebar-right-wrapper=""
                role="complementary"
                style={{ "--sidebar-width": `${rightSidebarWidth}px` } as CSSProperties}
            >
                <ThreadSidebar threadId={threadId} />
            </div>
        </ShellFrame>
    );
};

/**
 * The page with the split view on: several chats side by side in place of the single thread and the canvas group. The URL names
 * one chat; the chat actions and the right-hand panel follow whichever pane has focus. The panes carry their own gates and providers,
 * and the focused one renders the panel into the wrapper below, so it runs under its own chat's provider.
 */
const SplitAssistantContent: FC<{
    initialMessage?: string;
    initialThread?: ThreadData | null;
    jwtToken: string;
    threadId: string;
}> = ({ initialMessage, initialThread, jwtToken, threadId }) => {
    const { t } = useLingui();
    const rightSidebarWidth = useUIStateStore((s) => s.rightSidebarWidth);
    const focusedThreadId = useSplitLayoutStore((s) => focusedThreadIdOf(s.layout)) ?? threadId;
    const [sidebarSlot, setSidebarSlot] = useState<HTMLDivElement | null>(null);
    // A PDF opened from a pane's thumbnail belongs to that pane's chat, and that pane takes focus so the panel shows.
    const resolveOpenThreadId = useCallback((opener: HTMLElement | undefined): string | undefined => {
        const paneThreadId = opener?.closest<HTMLElement>("[data-pane-thread-id]")?.dataset.paneThreadId;

        if (paneThreadId !== undefined) {
            useSplitLayoutStore.getState().dispatch({ threadId: paneThreadId, type: "open" });
        }

        return paneThreadId;
    }, []);
    const { isPanelOpen, isParked, keepAlive, label: panelLabel, panel } = useCanvasPanel(focusedThreadId, { resolveOpenThreadId });
    const { chatSize, onLayoutChanged, panelRef, panelSize, resetSize } = useSidePanelSize(40);

    return (
        <ShellFrame>
            <SidebarInset className={shellPanelClass} data-focus-area="thread">
                <SearchPanel>
                    {/* No header row: each pane's tab strip is its header, and the focused pane draws its chat's actions into its strip. */}
                    <ResizablePanelGroup className="h-full" onLayoutChanged={onLayoutChanged}>
                        <ResizablePanel defaultSize={isPanelOpen ? chatSize : "100%"} id="thread" minSize={isPanelOpen ? `${CHAT_MIN}%` : undefined}>
                            <Suspense fallback={null}>
                                <ChatSplitView
                                    initialMessage={initialMessage}
                                    initialThread={initialThread}
                                    jwtToken={jwtToken}
                                    routeThreadId={threadId}
                                    sidebarSlot={sidebarSlot}
                                />
                            </Suspense>
                        </ResizablePanel>
                        {isPanelOpen && <ResizableHandle disableDoubleClick onDoubleClick={resetSize} withHandle />}
                        {isPanelOpen && (
                            <ResizablePanel
                                aria-label={panelLabel}
                                data-focus-area="canvas"
                                defaultSize={panelSize}
                                id="canvas"
                                minSize={`${SIDE_PANEL_MIN}%`}
                                panelRef={panelRef}
                                role="region"
                            >
                                {panel}
                            </ResizablePanel>
                        )}
                    </ResizablePanelGroup>
                    {/* A document open in another pane stays mounted, hidden, so its unsaved edits are there when focus returns. */}
                    {isParked && (
                        <div aria-label={panelLabel} hidden role="region">
                            {panel}
                        </div>
                    )}
                    {keepAlive}
                </SearchPanel>
            </SidebarInset>
            <div
                aria-label={t`Chat details`}
                data-sidebar-right-wrapper=""
                ref={setSidebarSlot}
                role="complementary"
                style={{ "--sidebar-width": `${rightSidebarWidth}px` } as CSSProperties}
            />
        </ShellFrame>
    );
};

const Assistant: FC<AssistantProperties> = ({ initialMessage, initialThread, jwtToken, model, promptId, threadId }) => {
    // Read after hydration: the preference lives in this browser, and the server render is always the single thread.
    const isHydrated = useIsHydrated();
    const isSplitView = useUIStateStore((s) => s.preferences.splitViewEnabled === true);

    if (isHydrated && isSplitView && threadId) {
        return <SplitAssistantContent initialMessage={initialMessage} initialThread={initialThread} jwtToken={jwtToken} threadId={threadId} />;
    }

    return (
        <ChatProvider initialThread={initialThread} jwtToken={jwtToken} model={model} threadId={threadId}>
            <AssistantContent initialMessage={initialMessage} promptId={promptId} threadId={threadId} />
        </ChatProvider>
    );
};

export default Assistant;
