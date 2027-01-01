"use client";

/**
 * Outline rail beside the message list: one button per user prompt in the active
 * branch, drawn as a short line that grows under the pointer and opens a preview card.
 * Clicking one goes through `scrollToMessage`, so a prompt not loaded yet is still
 * reached by the list's own jump logic.
 */

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { turnTarget } from "@neore/chat-ui/utils/turn-target";
import { ChatMinimap, ChatMinimapItem } from "@neore/ui/components/chat-minimap";
import cn from "@neore/ui/utils/cn";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FC } from "react";
import { useEffect, useMemo, useRef } from "react";

import { useChatMessages, useChatThread } from "@/features/chat/core/context/chat-context";
import useAfterFirstPaint from "@/hooks/use-after-first-paint";
import { useCRPC } from "@/lib/lunora/crpc";

import formatMessageTime from "./format-message-time";
import { scrollToMessage } from "./message-list";
import { useActivePromptId } from "./minimap-active";
import type { MinimapItem } from "./minimap-items";
import { buildMinimapItems, isProvisionalId, mergeOutline, minimapGapLabel, promptsDropped, shouldShowMinimap } from "./minimap-items";
import { measureTurnPosition, onReaderScroll } from "./turn-navigation";

/** The outline is cheap to keep: it changes only when the active path does, which the effect below watches. */
const OUTLINE_STALE_MS = 5 * 60_000;

interface ThreadMinimapProps {
    className?: string;
    /** Whether the previous and next turn keys move this chat: the focused pane's, with several chats on the page. */
    turnKeys?: boolean;
}

type ThreadId = ReturnType<typeof useChatThread>["threadId"];

interface MinimapRailProps {
    className?: string;
    items: MinimapItem[];
    threadId: ThreadId;
}

/** Gap units in the reader's language, narrow so a label stays short: `3h` in English, a locale's own form elsewhere. */
const gapUnitFormatters = (locale: string) => {
    return {
        day: new Intl.NumberFormat(locale, { style: "unit", unit: "day", unitDisplay: "narrow" }),
        hour: new Intl.NumberFormat(locale, { style: "unit", unit: "hour", unitDisplay: "narrow" }),
    };
};

/**
 * The rail itself. It mounts only while the rail is shown, so the position tracking it starts does not run
 * for a hidden rail.
 */
const MinimapRail: FC<MinimapRailProps> = ({ className, items, threadId }) => {
    const { i18n, t } = useLingui();
    // The prompt being read: its tick turns white, so the rail shows where the reader is.
    const activeId = useActivePromptId(useMemo(() => items.map((item) => item.id), [items]));
    const formatters = useMemo(() => gapUnitFormatters(i18n.locale), [i18n.locale]);
    const navRef = useRef<HTMLElement>(null);

    // A long chat can put the current prompt's tick below the rail's visible area, so keep it in view as the reader moves.
    useEffect(() => {
        navRef.current?.querySelector<HTMLElement>("[data-active]")?.scrollIntoView({ block: "nearest" });
    }, [activeId]);

    return (
        // not-prose: the rail sits inside the `prose` message column, whose list typography would otherwise apply.
        // The ticks are direct children of the rail: the hover falloff reads their siblings.
        <ChatMinimap aria-label={t`Prompts in this conversation`} className={cn("not-prose max-h-[60vh] shrink-0", className)} ref={navRef} side="left">
            {items.map((item, index) => {
                const promptNumber = index + 1;
                const preview = item.preview || t`Attachment only`;
                // The time since the previous prompt, so a long pause between sends is visible: in the card, and read out as the tick's description.
                const gap = minimapGapLabel(items[index - 1]?.createdAt, item.createdAt, (value, unit) => formatters[unit].format(value));

                return (
                    <ChatMinimapItem
                        active={item.id === activeId}
                        aria-label={t`Jump to prompt ${promptNumber}: ${preview}`}
                        description={
                            item.createdAt !== undefined && (
                                <>
                                    <time dateTime={new Date(item.createdAt).toISOString()}>{formatMessageTime(item.createdAt, i18n.locale)}</time>
                                    {gap && <span className="block">{t`${gap} after the previous prompt`}</span>}
                                </>
                            )
                        }
                        key={item.id}
                        onClick={() => scrollToMessage(item.id, { threadId })}
                        title={preview}
                        type="button"
                    />
                );
            })}
        </ChatMinimap>
    );
};

const ThreadMinimap: FC<ThreadMinimapProps> = ({ className, turnKeys = true }) => {
    const { isStreaming, messages, messagesStatus } = useChatMessages();
    const { threadId } = useChatThread();
    const crpc = useCRPC();

    // Only a chat with older pages still to load needs the server outline; a fully loaded one already has every prompt.
    // One read per chat (not live: a live query would re-run on every streamed write), after first paint so it does not
    // join the first-paint burst, and kept for minutes so a window refocus does not scan the chat again.
    const afterFirstPaint = useAfterFirstPaint();
    const hasUnloadedHistory = messagesStatus === "CanLoadMore" || messagesStatus === "LoadingMore";
    const outlineOptions = crpc.chat.prompt_outline.getThreadPromptOutline.queryOptions(
        afterFirstPaint && hasUnloadedHistory && threadId ? { threadId: threadId as Id<"threads"> } : skipToken,
        { live: false },
    );
    // Refetched on mount: a reopened chat may have changed while it was closed, and the stale time would hide that.
    const { data: outline } = useQuery({ ...outlineOptions, refetchOnMount: "always", staleTime: OUTLINE_STALE_MS });

    const loadedItems = useMemo(() => buildMinimapItems(messages), [messages]);
    const items = useMemo(() => mergeOutline(outline?.items, loadedItems), [outline, loadedItems]);

    // The outline is read once, so a branch switch, an edit or a delete (a loaded prompt that is no longer there)
    // leaves it listing prompts that are off the active path. Read it again then.
    // The key is built from the thread, not from `outlineOptions`: that one is the skipped key while the outline is not read.
    const queryClient = useQueryClient();
    // The thread the flag is for: a re-read after a stream belongs to that chat's outline, not whichever one is open then.
    const reReadWhenIdle = useRef<string | undefined>(undefined);
    const previousPrompts = useRef<{ ids: ReadonlySet<string>; threadId: string | undefined }>({ ids: new Set(), threadId: undefined });

    useEffect(() => {
        // A sent prompt's optimistic id is replaced by its stored id; that is not a prompt that went away.
        const ids = new Set(loadedItems.filter((item) => !isProvisionalId(item.id)).map((item) => item.id));
        const previous = previousPrompts.current;

        previousPrompts.current = { ids, threadId };

        if (previous.threadId === threadId && promptsDropped(previous.ids, ids)) {
            // A regenerate hides prompts before the server moves the path, so a read made while streaming can be stale:
            // read again once streaming settles. Outside a stream the immediate read is already the current path.
            if (isStreaming) {
                reReadWhenIdle.current = threadId;
            }

            void queryClient.invalidateQueries({ queryKey: crpc.chat.prompt_outline.getThreadPromptOutline.queryKey({ threadId: threadId as Id<"threads"> }) });
        }
    }, [loadedItems, threadId, isStreaming, queryClient, crpc]);

    useEffect(() => {
        const pendingThreadId = reReadWhenIdle.current;

        if (isStreaming || pendingThreadId === undefined) {
            return;
        }

        reReadWhenIdle.current = undefined;

        if (pendingThreadId !== threadId) {
            return;
        }

        void queryClient.invalidateQueries({ queryKey: crpc.chat.prompt_outline.getThreadPromptOutline.queryKey({ threadId: threadId as Id<"threads"> }) });
    }, [isStreaming, threadId, queryClient, crpc]);

    // The shortcuts work with too few prompts for a rail and on a screen too narrow for one, so they are not the rail's.
    const itemsRef = useRef(items);
    const lastTurnRef = useRef<string | undefined>(undefined);

    useEffect(() => {
        itemsRef.current = items;
    });

    useEffect(() => {
        if (!turnKeys) {
            return undefined;
        }

        const jump = (direction: "next" | "previous") => {
            const order = itemsRef.current.filter((item) => !isProvisionalId(item.id)).map((item) => item.id);
            const target = turnTarget(order, measureTurnPosition(order, lastTurnRef.current), direction);

            if (target !== undefined) {
                lastTurnRef.current = target;
                // Focus stays where it is, so the keys can be pressed again and typing goes on.
                scrollToMessage(target, { align: "start", focus: false, threadId });
            }
        };
        const stopWatching = onReaderScroll(() => {
            lastTurnRef.current = undefined;
        });
        const next = () => jump("next");
        const previous = () => jump("previous");

        globalThis.addEventListener("nextTurn", next);
        globalThis.addEventListener("previousTurn", previous);

        return () => {
            stopWatching();
            globalThis.removeEventListener("nextTurn", next);
            globalThis.removeEventListener("previousTurn", previous);
        };
    }, [threadId, turnKeys]);

    if (!shouldShowMinimap(items)) {
        return null;
    }

    return <MinimapRail className={className} items={items} threadId={threadId} />;
};

export default ThreadMinimap;
