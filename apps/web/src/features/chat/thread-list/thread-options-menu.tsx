import { useLingui } from "@lingui/react/macro";
import { api } from "@neore/backend/api";
import { Button } from "@neore/ui/components/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@neore/ui/components/responsive-dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@neore/ui/components/tooltip";
import cn from "@neore/ui/utils/cn";
import { DotsThreeIcon } from "@phosphor-icons/react";
import { useMutation } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import type { ReactNode } from "react";
import { useRef } from "react";

import { useLunoraActionOptions } from "@/lib/lunora/crpc";
import { showError } from "@/lib/toast";

import useCopyChatLink from "../copy-chat/use-copy-chat-link";
import { useThreadFollow } from "../follows/use-thread-follow";
import { useOpenChatClick } from "../split/use-open-chat";
import { ROW_TOUCH_TARGET } from "./lib/row-touch-target";
import useRegenerateTitle from "./use-regenerate-title";

interface ThreadOptionsMenuProps {
    /** The row's own actions (create branch, move, tags, lock, download, delete), after the thread-level items. Their dialogs live in the row, not here: this content unmounts when the menu closes. */
    children?: ReactNode;
    /** Where this copy of the menu shows: `className` for the wrapper, which is `display: contents` while it shows. */
    className?: string;
    /** A host-run chat's title is not generated in the cloud: it gets Regenerate only for a person whose local model writes titles. */
    isHostRun: boolean;
    /** A locked chat keeps its title (the server refuses a rename or regenerate), so it gets no rename, regenerate or side chat. */
    isLocked: boolean;
    /** The row's accessible name, from the thread title. */
    label: string;
    onOpenChange: (open: boolean) => void;
    /** Opens the chat as a pane of the split view. Given only while the split view preference is on; absent hides the item. */
    onOpenInSplitView?: () => void;
    onRename: () => void;
    open: boolean;
    threadId: string;
}

/** The row's options menu. Holds the thread-level actions that have no row control of their own, and the row's less-used ones. */
const ThreadOptionsMenu = ({
    children,
    className,
    isHostRun,
    isLocked,
    label,
    onOpenChange,
    onOpenInSplitView,
    onRename,
    open,
    threadId,
}: ThreadOptionsMenuProps) => {
    const { t } = useLingui();
    const { isLocal: isTitledLocally, isPending, regenerate } = useRegenerateTitle(threadId, { enabled: open });
    // The follow state is read only while the menu is open, so a list of rows opens no subscription per thread.
    const openChat = useOpenChatClick();
    const router = useRouter();
    // Set before the action runs, cleared when it settles: a click made in between would start a second side chat.
    const isStartingRef = useRef(false);
    const { isPending: isStartingSideChat, mutateAsync: startSideChat } = useMutation({
        ...useLunoraActionOptions(api.chat.side_chat.createSideChat),
        networkMode: "always",
        retry: 0,
    });
    const copyChatLink = useCopyChatLink();
    const follow = useThreadFollow(threadId, { enabled: open && !isLocked });

    const sideChatRefusal = (reason: string): string => {
        switch (reason) {
            case "archived": {
                return t`An archived chat cannot start a side chat.`;
            }
            case "custom_endpoint": {
                return t`A chat on a custom endpoint cannot start a side chat.`;
            }
            case "empty": {
                return t`Send a message and wait for the reply before starting a side chat.`;
            }
            case "group_or_shared":
            case "shared":
            case "shared_or_temporary": {
                return t`A shared or temporary chat cannot start a side chat.`;
            }
            case "host_run": {
                return t`A chat that runs on your computer cannot start a side chat.`;
            }
            case "locked": {
                return t`Unlock this chat to start a side chat.`;
            }
            default: {
                return t`This chat cannot start a side chat.`;
            }
        }
    };

    // The click is copied now: the event is spent when the action answers. The click and the saved setting pick where the chat opens.
    const startFrom = (event: { button: number; ctrlKey: boolean; detail: number; metaKey: boolean }) => {
        if (isStartingRef.current) {
            return;
        }

        isStartingRef.current = true;

        // Where the person is now: a reply that comes after they have gone elsewhere must not pull them into the new chat.
        const startedAt = router.state.location.pathname;

        const click = { button: event.button, ctrlKey: event.ctrlKey, detail: event.detail, metaKey: event.metaKey };

        // Awaited here, not in a callback of the menu: the menu closes on the click and may be gone before the answer comes.
        void (async () => {
            try {
                const result = await startSideChat({ threadId });

                if (result.status !== "ok") {
                    showError(sideChatRefusal(result.reason));
                } else if (router.state.location.pathname === startedAt) {
                    openChat(result.threadId, click, threadId);
                }
            } catch (error) {
                console.error("Failed to start a side chat:", error);
                showError(error instanceof Error ? error : new Error(String(error)));
            } finally {
                isStartingRef.current = false;
            }
        })();
    };

    const showFollowChoices = !isLocked && follow.error === null && follow.state !== undefined;

    // The menu's items are portaled; a click in them bubbles through React to the row, which must not open.
    return (
        <span className={cn("contents", className)} onClick={(event) => event.stopPropagation()} role="presentation">
            <DropdownMenu onOpenChange={onOpenChange} open={open}>
                <Tooltip>
                    <TooltipTrigger
                        render={
                            <DropdownMenuTrigger
                                render={
                                    <Button
                                        aria-busy={isPending}
                                        aria-label={t`Chat options: ${label}`}
                                        className={cn("hover:text-primary h-6 w-6 shrink-0 p-0", ROW_TOUCH_TARGET)}
                                        disabled={isPending}
                                        size="icon-sm"
                                        variant="ghost"
                                    >
                                        <DotsThreeIcon aria-hidden="true" className="h-3 w-3" />
                                    </Button>
                                }
                            />
                        }
                    />
                    <TooltipContent>{t`Chat options`}</TooltipContent>
                </Tooltip>
                <DropdownMenuContent>
                    {!isLocked && <DropdownMenuItem onClick={onRename}>{t`Rename`}</DropdownMenuItem>}
                    {onOpenInSplitView && <DropdownMenuItem onClick={onOpenInSplitView}>{t`Open in split view`}</DropdownMenuItem>}
                    <DropdownMenuItem onClick={() => copyChatLink(threadId)}>{t`Copy chat link`}</DropdownMenuItem>
                    {(!isHostRun || isTitledLocally) && !isLocked && <DropdownMenuItem onClick={regenerate}>{t`Regenerate title`}</DropdownMenuItem>}
                    {!isHostRun && !isLocked && (
                        <DropdownMenuItem
                            disabled={isStartingSideChat}
                            onAuxClick={(event) => {
                                if (event.button !== 1) {
                                    return;
                                }

                                event.preventDefault();
                                startFrom(event);
                            }}
                            onClick={startFrom}
                        >
                            {t`Side chat`}
                        </DropdownMenuItem>
                    )}
                    {!isLocked && follow.error !== null && <DropdownMenuItem disabled>{t`Couldn't load follow state`}</DropdownMenuItem>}
                    {/* Disabled while a change is in flight: a second choice made then could reach the server first. None while the
                        lookup fails: a cached state may predate the last change. */}
                    {showFollowChoices && follow.state !== "on" && (
                        <DropdownMenuItem disabled={follow.isPending} onClick={() => follow.setState("on")}>
                            {t`Follow chat`}
                        </DropdownMenuItem>
                    )}
                    {showFollowChoices && follow.state !== "off" && (
                        <DropdownMenuItem disabled={follow.isPending} onClick={() => follow.setState("off")}>
                            {t`Unfollow chat`}
                        </DropdownMenuItem>
                    )}
                    {showFollowChoices && follow.state !== "muted" && (
                        <DropdownMenuItem disabled={follow.isPending} onClick={() => follow.setState("muted")}>
                            {t`Mute chat`}
                        </DropdownMenuItem>
                    )}
                    {children !== undefined && children !== null && (
                        <>
                            <DropdownMenuSeparator />
                            {children}
                        </>
                    )}
                </DropdownMenuContent>
            </DropdownMenu>
            {isPending && (
                // repo-rule-disable-next-line live-region-mounted-with-its-message -- this menu is on every row of a list that can hold hundreds, so a region that stays mounted would be hundreds of them
                <span className="sr-only" role="status">
                    {t`Regenerating the title`}
                </span>
            )}
        </span>
    );
};

export default ThreadOptionsMenu;
