"use client";

/**
 * Thread v2 - Main chat thread container
 *
 * Provides auto-scrolling, welcome state, message list, and composer.
 *
 * Comparison parent threads use a split-column layout:
 * - Each child thread is displayed in its own scrollable column
 * - A shared composer at the bottom fans the message out to all children
 */

import { plural } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import cn from "@neore/ui/utils/cn";
import { ArrowDownIcon, ArrowElbowLeftUpIcon } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import { clsx } from "clsx";
import type { FC } from "react";
import { useCallback, useEffect, useMemo, useRef } from "react";

import { useAuthSession } from "@/features/auth/hooks/use-auth-session";
import AskAsideShortcutListener from "@/features/chat/aside/ask-aside-shortcut-listener";
import TooltipIconButton from "@/features/chat/components/tooltip-icon-button";
import { useChatActions, useChatIsEmpty, useChatIsStreaming, useChatMessages, useChatThread } from "@/features/chat/core/context/chat-context";
import type { ThreadData } from "@/features/chat/core/context/chat-context-types";
import useComparisonParentSubmit from "@/features/chat/core/hooks/use-comparison-parent-submit";
import type { ComposerMode } from "@/features/chat/core/stores/model-store";
import { useModelStore } from "@/features/chat/core/stores/model-store";
import { isKeptUnread, releaseUnread } from "@/features/chat/core/utils/kept-unread";
import ForwardSelectionBar from "@/features/chat/forward/forward-selection-bar";
import ChatImageGallery from "@/features/chat/image-gallery/chat-image-gallery";
import { useImageGalleryStore } from "@/features/chat/image-gallery/image-gallery-store";
import useStoredDrafts, { keepsStoredDraft, storedDraftKnown } from "@/features/chat/split/use-stored-drafts";
import { hasUnseenReply, hasUnseenState } from "@/features/chat/thread-list/lib/thread-state-rules";
import { isThreadLocked } from "@/features/chat/thread-list/thread-lock";
import { showsSelectionToolbar, useUIStateStore } from "@/features/layout/stores/ui-state-store";
import LocalTitleWriter from "@/features/local-models/components/local-title-writer";
import SubAgentsPanel from "@/features/sub-agents/components/sub-agents-panel";
import WorkerComposer from "@/features/sub-agents/components/worker-composer";
import WorkerList from "@/features/sub-agents/components/worker-list";
import WorkerRunLog from "@/features/sub-agents/components/worker-run-log";
import WorkerStopBar from "@/features/sub-agents/components/worker-stop-bar";
import useWorker from "@/features/sub-agents/hooks/use-worker";
import ThreadTasks from "@/features/tasks/components/thread-tasks";
import useAfterFirstPaint from "@/hooks/use-after-first-paint";
import { useCRPC } from "@/lib/lunora/crpc";

import { AtBottomProvider, useIsAtBottom } from "./at-bottom-context";
import ChatError from "./chat-error";
import type { ComparisonBranch } from "./comparison-view";
import ComparisonView from "./comparison-view";
import Composer from "./composer";
import ComposerEffortShortcuts from "./composer-effort-shortcuts";
import { ComposerFoldPlace } from "./composer-fold";
import ComposerStub from "./composer-stub";
import CopyLastCodeBlockListener from "./copy-last-code-block";
import EditComposer from "./edit-composer";
import ThreadFindBar from "./find/thread-find-bar";
import InlineCodeSelection from "./inline-code-selection";
import JumpToLastMessageListener, { jumpTargetId } from "./jump-to-last-message";
import MediaGalleryView from "./media-gallery-view";
import MessageList, { scrollToMessage } from "./message-list";
import ParentChatBreadcrumb from "./parent-chat-breadcrumb";
import { PausedBanner } from "./paused-banner";
import ReadAloudShortcutListener from "./read-aloud-shortcut";
import TextSelectionMenu from "./text-selection-menu";
import ThreadMinimap from "./thread-minimap";
import ThreadShortcutsListener from "./thread-shortcuts-listener";
import type { ThreadViewportRef } from "./thread-viewport";
import ThreadViewport from "./thread-viewport";
import ThreadWelcome from "./thread-welcome";
import { useComparisonModelSync } from "./use-comparison-model-sync";
import { useThreadPaneState } from "./use-thread-pane-state";

interface ThreadProps {
    className?: string;

    /**
     * Whether this thread owns the live composer and the global shortcuts. The split view mounts several threads at once and
     * only the focused one sets this; the others show a one-line stub. Always true outside it.
     */
    composerActive?: boolean;
    initialMessage?: string;

    /** Asks the split view to focus this thread (the stub's click or Enter). */
    onActivateComposer?: () => void;

    /** This thread is a pane of the split view, so its shortcuts act on its own chat rather than the one in the URL. */
    splitPane?: boolean;
}

const FLOATING_BUTTON_CLASS = cn(
    "surface-flat rounded-full dark:bg-(--surface-flat)",
    "hover:bg-surface-row-hover dark:hover:bg-surface-row-hover",
    "transition-colors duration-200",
);

/**
 * Scroll buttons - appear when user scrolls up
 * Uses isAtBottom state from Zustand store. Beside scroll-to-bottom sits a jump back to the user's
 * newest prompt: in a busy thread the answer to it is usually right below it, far up by now.
 */
const ScrollToBottomButton: FC<{ canJumpToPrompt: boolean; className?: string; onClick: () => void }> = ({ canJumpToPrompt, className, onClick }) => {
    const isAtBottom = useIsAtBottom();
    const { messages } = useChatMessages();
    const { threadId } = useChatThread();
    const { t } = useLingui();

    if (isAtBottom) {
        return null;
    }

    // The media gallery has no message list to scroll, so the jump would do nothing there.
    const promptId = canJumpToPrompt ? jumpTargetId(messages) : undefined;

    return (
        <div className={cn("absolute -top-14 flex gap-2", className)}>
            {promptId && (
                <TooltipIconButton
                    className={FLOATING_BUTTON_CLASS}
                    onClick={() => scrollToMessage(promptId, { threadId })}
                    tooltip={t`Jump to my last message`}
                    variant="outline"
                >
                    <ArrowElbowLeftUpIcon aria-hidden="true" className="size-4" />
                </TooltipIconButton>
            )}
            <TooltipIconButton className={FLOATING_BUTTON_CLASS} onClick={onClick} tooltip={t`Scroll to bottom`} variant="outline">
                <ArrowDownIcon className="size-4" />
            </TooltipIconButton>
        </div>
    );
};

/**
 * Main Thread component
 * Uses ThreadViewport with custom scroll management.
 */
const ThreadContent: FC<ThreadProps> = ({ className, composerActive = true, initialMessage, onActivateComposer, splitPane = false }) => {
    const { t } = useLingui();
    const viewportRef = useRef<ThreadViewportRef>(null);
    const getViewport = useCallback(() => viewportRef.current?.getViewport() ?? null, []);
    const isEmpty = useChatIsEmpty();
    const { isStreaming } = useChatIsStreaming();
    const { isNewThread, thread, threadId, threadLoad } = useChatThread();
    const { data: sessionData, isPending: isSessionPending } = useAuthSession();
    // Only the owner may archive or delete from the keyboard; a shared thread's viewer gets the server's refusal otherwise.
    const isOwner = !!thread?.userId && thread.userId === sessionData?.user?.id;

    const { jwtToken } = useChatActions();

    // Detect comparison parent instantly from the already-loaded thread doc.
    const isMultiChatThread = thread?.multiChat === true;
    // A worker takes a turn only through `dispatchToWorker`, so its thread gets its own composer.
    const { isLoading: isWorkerLoading, worker } = useWorker(isNewThread ? undefined : threadId);

    // The draft is kept across a reload for the chat composer below, once the chat is known (a locked one keeps none, a host-run
    // one has its own composer).
    useStoredDrafts(
        isNewThread || !threadId ? "new" : threadId,
        keepsStoredDraft(composerActive, isNewThread, thread, Boolean(worker) || isWorkerLoading) ? sessionData?.user?.id : undefined,
        isThreadLocked(thread?.lockedAt),
        // Until the session, the chat and its worker are known, whether it keeps a stored draft is not: nothing may fill the composer yet.
        storedDraftKnown({ isNewThread, isSessionPending, isWorkerLoading, threadId, threadLoad }),
    );

    const hasSelectionToolbar = useUIStateStore((state) => showsSelectionToolbar(state.preferences));
    const crpc = useCRPC();
    const afterFirstPaint = useAfterFirstPaint();

    // Owner-only fields, absent on a thread shared with the caller. Opening a thread, or a reply finishing in it, marks it seen once. So
    // does what brought it back from a snooze.
    const { mutate: markThreadViewed } = useMutation(crpc.chat.thread_state.markThreadViewed.mutationOptions());
    const hasUnseen = !isNewThread && !isStreaming && hasUnseenState(thread ?? {});
    const lastReplyAt = thread?.lastReplyAt;
    const wokenAt = thread?.snoozeWake?.at;

    // Opening the chat ends an earlier "Mark as unread", and leaving it ends one made while it was open. Runs before the effect below.
    useEffect(() => {
        if (!threadId) {
            return undefined;
        }

        releaseUnread(threadId);

        return () => releaseUnread(threadId);
    }, [threadId]);

    useEffect(() => {
        if (!hasUnseen || !threadId) {
            return undefined;
        }

        const markSeen = () => {
            // In a tab nobody looks at the reply is not seen yet, and a chat marked as unread elsewhere stays so.
            if (document.visibilityState !== "visible") {
                return;
            }

            document.removeEventListener("visibilitychange", markSeen);

            if (!isKeptUnread(threadId, lastReplyAt)) {
                markThreadViewed({ threadId: threadId as Id<"threads"> });
            }
        };

        document.addEventListener("visibilitychange", markSeen);
        markSeen();

        return () => document.removeEventListener("visibilitychange", markSeen);
    }, [hasUnseen, lastReplyAt, markThreadViewed, threadId, wokenAt]);
    // A comparison parent needs its children at once; any other thread reads them after first paint,
    // to learn whether it has workers to list.
    const { data: paneState, isError: paneReadFailed } = useThreadPaneState(threadId, { enabled: isMultiChatThread || (!isNewThread && afterFirstPaint) });
    const childThreads = paneState?.childThreads;
    const hasSubAgents = childThreads?.some((child) => child.branchType === "subagent") === true;

    // A comparison parent is flagged on its own thread document.
    const isComparisonThread = isMultiChatThread;

    // Build comparison branches from child threads
    const comparisonBranches = useMemo((): ComparisonBranch[] => {
        if (!isComparisonThread || !childThreads) {
            return [];
        }

        const branches: ComparisonBranch[] = [];

        // The generated output type for getChildThreads loses the thread document fields
        // (they come from a spread validator), so narrow to the fields we read here.
        const children = childThreads as ((typeof childThreads)[number] & { _id: string; model?: string })[];

        for (const child of children) {
            if (child.branchType !== "comparison") {
                continue;
            }

            branches.push({
                activeStreamId: null,
                isLoading: false,
                messages: [],
                model: child.model || "unknown",
                // The child's own document: its lock state is the column's, which the parent's does not reflect. The same
                // generated type drops the thread fields, so the cast restates what the read returns (`threadRowForList`).
                thread: child as unknown as ThreadData,
                threadId: child._id,
            });
        }

        return branches;
    }, [isComparisonThread, childThreads]);

    // Sync comparison state to the model picker when this is the comparison parent whose composer is live.
    // A background pane leaves the shared model store alone; focus brings it back, after the focused pane's load.
    useComparisonModelSync({ active: composerActive, branches: comparisonBranches });

    // Submit handler for the comparison parent composer: fans message to all children
    const handleComparisonParentSubmit = useComparisonParentSubmit(jwtToken, comparisonBranches);

    // Get mode from thread data (source of truth) or store (for new threads or user changes)
    const storeNewThreadMode = useModelStore((state) => state.newThreadMode);
    const storeUserChangedMode = useModelStore((state) => state.userChangedMode && state.currentModeThreadId === threadId);
    const storeThreadMode = useModelStore((state) => state.threadModes.get(threadId || ""));

    const resolveComposerMode = (): ComposerMode => {
        if (isNewThread || !threadId) {
            return storeNewThreadMode;
        }

        // If user explicitly changed mode for this thread, use store value
        if (storeUserChangedMode) {
            return storeThreadMode || "text";
        }

        // Otherwise use thread's persisted mode, fallback to "text" if still loading
        // This prevents loading states and allows instant render with sensible default
        return (thread?.mode as ComposerMode) || "text";
    };

    const composerMode = resolveComposerMode();
    const setGalleryListShown = useImageGalleryStore((state) => state.setListShown);

    // The image gallery's Go to message needs the message list: image and video mode show their own grid instead.
    useEffect(() => {
        if (threadId) {
            setGalleryListShown(threadId, composerMode === "text");
        }
    }, [composerMode, setGalleryListShown, threadId]);

    // ─── Comparison parent layout ─────────────────────────────────────────────
    // Each child thread is shown in a scrollable column; a shared composer
    // at the bottom fans the same message to all children simultaneously.
    // Render immediately when isMultiChatThread is true (instant from thread doc),
    // even while childThreads is still loading (branches will be populated soon).
    if (isComparisonThread) {
        const modelCount = comparisonBranches.length;
        const comparisonPlaceholder =
            modelCount > 0 ? t`${plural(modelCount, { one: "Ask # model anything...", other: "Ask # models anything..." })}` : t`Ask all models anything...`;

        return (
            <>
                {composerActive && (
                    <>
                        {hasSelectionToolbar && <TextSelectionMenu isTextModel={composerMode === "text"} threadId={threadId} />}
                        <InlineCodeSelection />
                        <ComposerEffortShortcuts />
                        <ThreadShortcutsListener
                            isOwner={isOwner}
                            isUnseen={hasUnseenReply(thread ?? {})}
                            lastReplyAt={thread?.lastReplyAt}
                            model={thread?.model}
                            status={thread?.status}
                            threadId={splitPane ? threadId : undefined}
                        />
                    </>
                )}
                <div className={cn("relative flex h-[calc(100%-40px)]", className)}>
                    {/* Columns — each scrolls independently, divided by borders */}
                    <ComparisonView branches={comparisonBranches} className="min-h-0 flex-1" />

                    {/* Shared composer — syncs input to all child threads */}
                    <div className="absolute right-0 bottom-0 left-0 mx-auto flex shrink-0 flex-col items-center rounded-t-lg bg-inherit px-4 pt-3 pb-4">
                        <ChatError className="mb-3 w-full max-w-3xl" />
                        {composerActive ? (
                            <Composer
                                animateEntrance={!splitPane}
                                className="w-full max-w-3xl"
                                key={threadId}
                                minimal
                                onSubmitOverride={handleComparisonParentSubmit}
                                placeholder={comparisonPlaceholder}
                            />
                        ) : (
                            <ComposerStub className="max-w-3xl" onActivate={onActivateComposer} />
                        )}
                    </div>
                </div>
            </>
        );
    }

    // Show message list when we have messages OR when streaming is active.
    // isStreaming covers the brief transition after activeStreamId clears.
    const showMessageList = !isEmpty || isStreaming;
    // Nothing is made yet on the `/chat` page, whatever the mode: the greeting stands there, not an empty gallery.
    const isBlank = isNewThread && !showMessageList;
    // A new chat (no thread id yet, so the `/chat` page) in the one-chat view puts the composer under the greeting in the vertical
    // centre. The first send navigates to the chat's own page, where `isNewThread` is already false: the composer is at the bottom from its
    // first render there, with no second centred one. A failed send does not navigate, so the draft stays where it was typed.
    const centredLayout = isBlank && !splitPane;

    const handleScrollToBottom = () => {
        viewportRef.current?.scrollToBottom();
    };

    // ─── Normal thread layout ─────────────────────────────────────────────────
    return (
        <>
            {composerActive && (
                <>
                    {hasSelectionToolbar && <TextSelectionMenu isTextModel={composerMode === "text"} threadId={threadId} />}
                    <InlineCodeSelection />
                    <ComposerEffortShortcuts />
                    <CopyLastCodeBlockListener />
                    {composerMode === "text" && <JumpToLastMessageListener />}
                    <ThreadShortcutsListener
                        isOwner={isOwner}
                        isUnseen={hasUnseenReply(thread ?? {})}
                        lastReplyAt={thread?.lastReplyAt}
                        model={thread?.model}
                        status={thread?.status}
                        threadId={splitPane ? threadId : undefined}
                    />
                    <AskAsideShortcutListener />
                </>
            )}
            {/* Mounted in an unfocused pane too, so a reading goes on when another pane takes the composer. */}
            <ReadAloudShortcutListener active={composerActive} />
            <div
                className={cn("@container relative h-[calc(100%-40px)]", className)}
                // Only the focused pane hosts find: the find lookup takes the first host in the page, and the find bar is in this pane too.
                data-find-in-thread-host={composerActive && composerMode === "text" && !isNewThread ? "" : undefined}
            >
                {composerActive && composerMode === "text" && !isNewThread && <ThreadFindBar key={threadId} />}
                <ThreadViewport
                    className="flex h-full flex-col items-center bg-inherit px-4 pt-2"
                    listThreadId={composerMode === "text" ? threadId : undefined}
                    ref={viewportRef}
                >
                    {!isNewThread && <ParentChatBreadcrumb className="w-full max-w-(--thread-max-width)" threadId={threadId} />}
                    <div
                        className={clsx("assistant-message flex min-h-full w-full flex-col", {
                            // `!`: `prose` brings a 65ch cap of its own, which would otherwise hold the column there whatever the chat width.
                            "prose dark:prose-invert max-w-(--thread-max-width)!": composerMode === "text" || isBlank,
                            // The greeting and the composer sit together in the vertical centre (no phone, no touch screen: see `use-centred-composer.ts`).
                            "md:pointer-fine:justify-center": centredLayout,
                        })}
                    >
                        {composerMode !== "text" && !isBlank && (
                            <div className="flex w-full flex-1 flex-col">
                                <MediaGalleryView className="flex-1 pb-6" composerActive={composerActive} />
                            </div>
                        )}
                        {composerMode === "text" && showMessageList && (
                            <div className="flex w-full flex-1">
                                {/* As wide as the message box at most: the minimap gives back more than its own width, which would widen the column. */}
                                <div className="flex max-w-(--thread-max-width) min-w-0 flex-1 flex-col">
                                    {/* Room for the suggestion panel above the composer, so it never covers the end of the newest reply. The panel opens for any
                                        viewer with a cached suggestion (the owner's setting decides that), so the room does not depend on the viewer's setting. */}
                                    <MessageList className={isStreaming ? "pb-6" : "pb-[190px]"} editComposerComponent={EditComposer} />
                                    <div className="flex-1" />
                                    {hasSubAgents && <SubAgentsPanel className="mb-2 w-full" key={threadId} threadId={threadId} />}
                                    {hasSubAgents && <WorkerList className="mb-4 w-full" threadId={threadId} />}
                                </div>
                                {/* Sticky within the scroll viewport, so it stays in view while the thread scrolls. It stands in the margin beside the column as
                                    far as there is one, so the text ends where the message box does. */}
                                <ThreadMinimap
                                    className="sticky top-4 -me-[clamp(0px,calc((100cqw-var(--thread-max-width))/2-0.5rem),3.125rem)] hidden self-start md:flex"
                                    turnKeys={composerActive}
                                />
                            </div>
                        )}
                        {!showMessageList && (composerMode === "text" || isBlank) && (
                            <div
                                className={clsx(
                                    "flex flex-1 flex-col items-center justify-center",
                                    centredLayout && "md:pointer-fine:flex-none md:pointer-fine:pb-6",
                                )}
                            >
                                <ThreadWelcome />
                            </div>
                        )}

                        {/* Footer with composer. Centred layout: it stays in the flow under the greeting instead of sticking to the bottom, and
                            stays the box the scroll-to-bottom control sits above (`relative`, not `static`). */}
                        <ComposerFoldPlace
                            chatId={threadId ?? undefined}
                            className={clsx(
                                "pointer-events-none sticky bottom-0 mx-auto flex w-full max-w-(--thread-max-width) flex-col justify-end",
                                centredLayout && "md:pointer-fine:relative",
                            )}
                            enabled={composerActive && composerMode === "text" && !isNewThread && !worker}
                            viewport={getViewport}
                        >
                            <div className="bg-surface-main dark:md:bg-surface-panel pointer-events-auto relative flex w-full flex-col items-center rounded-t-lg pb-7">
                                <ScrollToBottomButton canJumpToPrompt={composerMode === "text"} className="z-10" onClick={handleScrollToBottom} />
                                {/* Error display. In split view the focused pane shows the same failed read, so it is not announced twice. */}
                                {paneReadFailed && !splitPane && (
                                    <p className="text-destructive mb-3 w-full text-sm" role="alert">
                                        {t`Could not load this chat's details.`}
                                    </p>
                                )}
                                <ChatError className="mb-3 w-full" />
                                <ForwardSelectionBar threadId={threadId} />
                                {/* Full-featured composer with model selector, language selector, slash commands */}
                                {/* Key by threadId to reset state when switching threads */}
                                {/* A worker's thread takes a turn only through a dispatch, so no chat composer while that is unknown. */}
                                {worker && <WorkerRunLog className="w-full pb-2" runs={worker.runs} />}
                                {worker && (
                                    <WorkerStopBar
                                        activeRunId={worker.activeRunId}
                                        className="w-full pb-2"
                                        lastActivityAt={worker.lastActivityAt}
                                        queuedRuns={worker.queuedRuns}
                                        quietAfterMs={worker.quietAfterMs}
                                        state={worker.state}
                                        stopping={worker.stopping}
                                        workerId={worker.workerId}
                                    />
                                )}
                                {worker &&
                                    (composerActive ? (
                                        <WorkerComposer
                                            archived={worker.archived}
                                            busy={worker.state !== "idle" || worker.stopping}
                                            className="w-full pb-4"
                                            followUp={worker.followUp}
                                            key={`worker-${threadId}`}
                                            workerId={worker.workerId}
                                        />
                                    ) : (
                                        <ComposerStub onActivate={onActivateComposer} />
                                    ))}
                                {!worker && !isWorkerLoading && sessionData && (
                                    <PausedBanner botId={thread?.botId} className="mb-2 w-full" threadId={isNewThread ? undefined : threadId} />
                                )}
                                {isOwner && !isNewThread && threadId && <ThreadTasks className="mb-2 w-full" key={`tasks-${threadId}`} threadId={threadId} />}
                                {isOwner && !isNewThread && threadId && !isThreadLocked(thread.lockedAt) && <LocalTitleWriter threadId={threadId} />}
                                {!worker &&
                                    !isWorkerLoading &&
                                    (composerActive ? (
                                        <Composer
                                            animateEntrance={!splitPane}
                                            className="w-full"
                                            initialMessage={initialMessage}
                                            key={threadId}
                                            splitPane={splitPane}
                                            welcomeBelow={centredLayout}
                                        />
                                    ) : (
                                        <ComposerStub onActivate={onActivateComposer} />
                                    ))}
                            </div>
                        </ComposerFoldPlace>
                    </div>
                </ThreadViewport>
            </div>
        </>
    );
};

const Thread: FC<ThreadProps> = (props) => (
    <AtBottomProvider>
        <ChatImageGallery>
            <ThreadContent {...props} />
        </ChatImageGallery>
    </AtBottomProvider>
);

Thread.displayName = "Thread";

export default Thread;
