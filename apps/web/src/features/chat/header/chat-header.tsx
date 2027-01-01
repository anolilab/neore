"use client";

import { Trans, useLingui } from "@lingui/react/macro";
import { Badge } from "@neore/ui/components/badge";
import { InlineEdit } from "@neore/ui/components/inline-edit";
import { SidebarTrigger } from "@neore/ui/components/sidebar";
import ModeToggle from "@neore/ui/components/theme-toggle";
import { ArrowsClockwiseIcon, SidebarSimpleIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { createPortal } from "react-dom";

import AnonymousUserBanner from "@/features/auth/components/anonymous/anonymous-user-banner";
import { useUpdateThread } from "@/features/chat/core/hooks/use-threads";
import { useValidatedThread } from "@/features/chat/core/hooks/use-validated-thread";
import { beginTitleSave, queueTitleWrite, settleTitleSave, titleOnScreen, useTitleSaveRevision } from "@/features/chat/core/lib/thread-title-saves";
import { useThreadActions } from "@/features/chat/core/stores/thread-store-hooks";
import GroupParticipantBar from "@/features/chat/group/group-participant-bar";
import HandoffAction from "@/features/chat/handoff/handoff-action";
import HandoffBranch from "@/features/chat/handoff/handoff-branch";
import HostWorktree from "@/features/chat/host/host-worktree";
import ThreadImagesButton from "@/features/chat/image-gallery/thread-images-button";
import shownChatTitle from "@/features/chat/lib/shown-chat-title";
import MoveAction from "@/features/chat/move/move-action";
import CopySharedChatButton from "@/features/chat/sharing/copy-shared-chat-button";
import ThreadShareButton from "@/features/chat/sharing/thread-share-button";
import { useThreadContextShown } from "@/features/chat/sidebar/use-thread-context-shown";
import ThreadPullRequests from "@/features/develop/components/thread-pull-requests";
import SiteHeader, { SiteHeaderActions } from "@/features/layout/components/site-header";

import CommitButton from "./commit-button";
import DirectCommit from "./direct-commit";
import KBAttachmentButton from "./kb-attachment-button";
import TemporaryChatDropdown from "./temporary-chat-dropdown";
import ThemeRow from "./theme-row";
import ThreadDownloadButton from "./thread-download-button";
import TitleRow from "./title-row";

/**
 * Where the chat's header goes in the split view, where there is no header row: each pane has its tab strip as its first row. The
 * actions go at the end of the focused pane's strip and the title with its badges in a row at the top of its chat. Either is null
 * until its element has mounted.
 */
interface SplitHeaderSlots {
    actions: HTMLElement | null;
    title: HTMLElement | null;
}

/**
 * The page header of a chat that is locked and not unlocked yet: the sidebar toggles stay, but the title (content) and every
 * action on the chat's data are left out, and it reads nothing about the chat.
 */
export const LockedChatSiteHeader: FC<{ split?: SplitHeaderSlots }> = ({ split }) => {
    const { t } = useLingui();
    const menu = (
        <SidebarTrigger
            className="text-muted-foreground hover:text-foreground"
            icon={<SidebarSimpleIcon mirrored />}
            label={t`Toggle chat details`}
            name="right"
        />
    );
    const themeToggle = <ModeToggle className="text-muted-foreground hover:text-foreground" />;

    if (split) {
        return (
            <>
                {split.title &&
                    createPortal(
                        <TitleRow>
                            <h1 className="text-sm font-medium">{t`Locked chat`}</h1>
                        </TitleRow>,
                        split.title,
                    )}
                {split.actions && createPortal(<SiteHeaderActions menu={menu} themeToggle={themeToggle} />, split.actions)}
            </>
        );
    }

    return (
        <SiteHeader
            menu={menu}
            panelRow
            themeToggle={themeToggle}
            trigger={<SidebarTrigger className="ml-2" label={t`Toggle chat list`} name="left" />}
            workspaceSwitch
        >
            <h1 className="text-sm font-medium">{t`Locked chat`}</h1>
        </SiteHeader>
    );
};

const ChatSiteHeader: FC<{ split?: SplitHeaderSlots; threadId?: string }> = ({ split, threadId }) => {
    const { t } = useLingui();
    const { actualThreadId, isValid, threadData, validThreadId } = useValidatedThread(threadId);

    // Use database query as source of truth
    const title = threadData?.title ?? t`New chat`;
    const statelessMode = (threadData as { statelessMode?: boolean } | undefined)?.statelessMode;

    // For thread title editing
    const updateThread = useUpdateThread();

    // Re-rendered on every save that begins or settles, with or without a metadata entry; the title is read from the coordinator below.
    useTitleSaveRevision();
    const { setThreadMetadata } = useThreadActions();
    const model = threadData?.model;
    // The panel shows this same thread (the page's own or the focused pane's), so its context box is the header's thread's.
    const isContextShown = useThreadContextShown(validThreadId, model) && isValid;
    // Shown as it is: no copy of its own, so a rename from the list is what the header renders next time.
    const currentTitle = (isValid ? titleOnScreen(actualThreadId ?? "", threadData?.title) : threadData?.title) || title;
    const shownTitle = shownChatTitle(currentTitle, t`New chat`);

    const handleSave = async (newTitle: string, openedWith: string) => {
        if (!validThreadId || !model) {
            return;
        }

        const trimmedTitle = newTitle.trim();

        if (!trimmedTitle) {
            return;
        }

        // Also against the title the editor opened with: an automatic one can arrive meanwhile, and a save that changed nothing must not replace it.
        if (trimmedTitle === shownTitle || trimmedTitle === openedWith) {
            return;
        }

        const metadataKey = actualThreadId ?? "";
        // Numbered with the list's rename saves, so a later save of either writer decides what the header and the list show.
        const order = beginTitleSave(metadataKey, trimmedTitle, currentTitle, true);

        // Shows a settled save's title in the metadata, when the thread has one; the header creates no entry of its own here.
        const showTitle = (shown: string | undefined) => {
            if (shown === undefined) {
                return;
            }

            setThreadMetadata((previous) => {
                const current = previous.get(metadataKey);

                if (!current) {
                    return previous;
                }

                return new Map(previous).set(metadataKey, { ...current, lastActivity: new Date(), title: shown });
            });
        };

        // Update threadMetadata optimistically
        setThreadMetadata((previous) => {
            const current = previous.get(actualThreadId ?? "") || {
                createdAt: new Date(),
                lastActivity: new Date(),
                status: "active" as const,
                title: currentTitle,
            };

            return new Map(previous).set(actualThreadId ?? "", {
                ...current,
                lastActivity: new Date(),
                title: trimmedTitle,
            });
        });

        try {
            await queueTitleWrite(metadataKey, () =>
                updateThread({
                    model,
                    threadId: validThreadId,
                    title: trimmedTitle,
                }),
            );
            // A newer save of either writer may be the one to show: the module says which title stands.
            showTitle(settleTitleSave(metadataKey, order, "saved"));
        } catch (error) {
            console.error("Failed to update thread title:", error);
            // Rolls back only this save: a newer one that already succeeded (a list rename, say) keeps its title.
            const shown = settleTitleSave(metadataKey, order, "failed");

            showTitle(shown);
        }
    };

    const menu = (
        <>
            {/* In the header, never the overflow menu: its hourglass is the warning that a chat is auto-deleted, and one place
                for it means changing the mode never moves the control the user is working. */}
            <TemporaryChatDropdown threadId={actualThreadId} />
            <CopySharedChatButton ownerId={threadData?.userId} threadId={actualThreadId} />
            <ThreadShareButton threadId={actualThreadId} />
            <SidebarTrigger
                className="text-muted-foreground hover:text-foreground"
                icon={<SidebarSimpleIcon mirrored />}
                label={t`Toggle chat details`}
                name="right"
            />
        </>
    );
    const overflow = (
        <>
            <ThreadImagesButton label={t`Images in this chat`} threadId={actualThreadId} />
            <KBAttachmentButton label={t`Knowledge base`} threadId={actualThreadId} />
            <ThreadDownloadButton label={t`Chat actions`} threadId={actualThreadId} />
            <ThemeRow />
            {/* Last, and only once its answer is in: a row that appears later never shifts the ones above it under the pointer. */}
            {threadData?.runner === "host" && validThreadId && <MoveAction key={validThreadId} threadId={validThreadId} />}
            {threadData?.runner === "host" && validThreadId && <HandoffAction key={`handoff:${validThreadId}`} threadId={validThreadId} />}
        </>
    );
    // `min-w-0` down to the title, so a long one shortens (its text already truncates) instead of pushing the header's actions off a phone.
    const titleContent = (
        <div className="flex min-w-0 items-center gap-2">
            <InlineEdit
                className="min-w-0 border-none px-0 py-0 text-sm font-medium hover:bg-transparent"
                defaultValue={isValid ? undefined : title}
                disabled={isValid ? !model : false}
                onSave={isValid && model ? handleSave : undefined}
                renderInput={(props) => (
                    <input
                        {...props}
                        className="focus-visible:ring-ring/50 h-7 w-[200px] min-w-0 shrink border-none bg-transparent py-0 text-sm leading-tight font-medium shadow-none focus:outline-none focus-visible:ring-1"
                    />
                )}
                // The title is prose: the desktop shell turns spellcheck off page-wide.
                spellCheck
                value={isValid ? shownTitle : undefined}
            />
            {statelessMode && (
                <Badge className="gap-1" variant="secondary">
                    <ArrowsClockwiseIcon className="size-3" />
                    <Trans>Stateless</Trans>
                </Badge>
            )}
            <GroupParticipantBar isRunning={threadData?.status === "running"} threadId={validThreadId} />
            {/* The context box lists the same pull requests: with it on screen the header leaves them out. Otherwise a chat that
                runs code on a computer (`runner: "host"`) can link a pull request here; any other chat only shows the ones linked. */}
            {!isContextShown && <ThreadPullRequests compact key={validThreadId} showLinkButton={threadData?.runner === "host"} threadId={validThreadId} />}
            {threadData?.runner === "host" && validThreadId && <CommitButton threadId={validThreadId} />}
            {threadData?.runner === "host" && validThreadId && <DirectCommit key={validThreadId} threadId={validThreadId} />}
            {threadData?.runner === "host" && validThreadId && <HostWorktree key={validThreadId} threadId={validThreadId} />}
            {threadData?.runner === "host" && validThreadId && <HandoffBranch key={`handoff:${validThreadId}`} threadId={validThreadId} />}
        </div>
    );

    if (split) {
        return (
            <>
                {split.title &&
                    createPortal(
                        <TitleRow>
                            {titleContent}
                            <div className="grow" />
                            <AnonymousUserBanner />
                        </TitleRow>,
                        split.title,
                    )}
                {split.actions && createPortal(<SiteHeaderActions menu={menu} overflow={overflow} />, split.actions)}
            </>
        );
    }

    return (
        <SiteHeader
            anonymousUserBanner={<AnonymousUserBanner />}
            menu={menu}
            overflow={overflow}
            panelRow
            trigger={<SidebarTrigger className="ml-2" label={t`Toggle chat list`} name="left" />}
            workspaceSwitch
        >
            {titleContent}
        </SiteHeader>
    );
};

export default ChatSiteHeader;
