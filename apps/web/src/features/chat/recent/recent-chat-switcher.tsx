import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import cn from "@neore/ui/utils/cn";
import { getPlatformModifierForEvents } from "@neore/ui/utils/keyboard-shortcuts";
import { LockIcon } from "@phosphor-icons/react";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import type { FC } from "react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import useAllThreadsData from "@/features/chat/core/hooks/use-all-threads-data";
import { useCurrentThreadId } from "@/features/chat/core/stores/thread-store-hooks";
import shownChatTitle from "@/features/chat/lib/shown-chat-title";
import { isTabShortcutBlocked } from "@/features/chat/split/tab-shortcuts";
import { useOpenChatInMainView } from "@/features/chat/split/use-open-chat";
import { shortcutIdentity } from "@/features/keyboard/lib/shortcut-identity";
import { useUIStateStore } from "@/features/layout/stores/ui-state-store";
import { useCRPC } from "@/lib/lunora/crpc";
import { isNativeShell } from "@/lib/native/bridge";

import type { ListedChat, RecentChat } from "./recent-chats";
import { recentChats, settled, switchStepOf, withVisit } from "./recent-chats";

/** The suffix that gives the read of a chat outside the sidebar's list a query key of its own. */
const READ_KEY = "recent-chats";

/** A quick press and release switches without drawing the list. */
const SHOW_AFTER_MS = 150;

interface OpenSwitcher {
    chats: RecentChat[];
    index: number;
    isShown: boolean;
}

/** A chord the person bound themselves (Settings > Keyboard) keeps its key: the switcher stays out of its way. */
const isBoundByPerson = (event: KeyboardEvent): boolean => {
    // The recorder stores what the key types, which on some layouts is not a backquote.
    const chords = new Set(["`", event.key.toLowerCase()].map((key) => shortcutIdentity(`ctrl+${event.shiftKey ? "shift+" : ""}${key}`)));

    return Object.values(useUIStateStore.getState().keyboardShortcuts).some(
        (binding) => typeof binding === "string" && binding !== "" && chords.has(shortcutIdentity(binding)),
    );
};

/**
 * Switches to a recent chat as Ctrl+Tab switches windows: hold Control and press the key left of 1 to step through the chats, Shift
 * to step back, release Control to open the chosen one, Escape to stay. Focus never moves while the keys are held, so the list is
 * drawn for the eye and each step is announced.
 */
const RecentChatSwitcher: FC = () => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const openThreadId = useCurrentThreadId();
    const openChat = useOpenChatInMainView();
    const { collected, lunora, pinned, temporary } = useAllThreadsData();
    // Only what the open chat's page already read: no request of its own.
    const { data: openThread } = useQuery({
        ...crpc.chat.functions.getThread.queryOptions(openThreadId === undefined ? skipToken : { threadId: openThreadId as Id<"threads"> }),
        enabled: false,
    });
    const visitsRef = useRef<string[]>([]);
    const [switcher, setSwitcher] = useState<OpenSwitcher>();
    // The keys arrive faster than React renders: a step reads and writes here, and the state follows it.
    const switcherRef = useRef<OpenSwitcher>(undefined);
    const showTimer = useRef<ReturnType<typeof setTimeout>>(undefined);

    useEffect(() => {
        if (openThreadId !== undefined) {
            visitsRef.current = withVisit(visitsRef.current, openThreadId);
        }
    }, [openThreadId]);

    const update = (next: OpenSwitcher | undefined): void => {
        switcherRef.current = next;
        setSwitcher(next);
    };

    const close = (): void => {
        clearTimeout(showTimer.current);
        update(undefined);
    };

    /** What a chat outside the sidebar's list is now: `null` when it is gone, `undefined` when it could not be read. */
    const read = async (threadId: string): Promise<ListedChat | null | undefined> => {
        const options = crpc.chat.functions.getThread.queryOptions({ threadId: threadId as Id<"threads"> }, { live: false });

        try {
            return (await queryClient.fetchQuery({
                ...options,
                queryKey: [...options.queryKey, READ_KEY],
                retry: false,
                staleTime: 0,
            })) as unknown as ListedChat | null;
        } catch {
            return undefined;
        }
    };

    /** Fills in the unread rows while the switcher is open. */
    const settle = async (threadId: string): Promise<void> => {
        const answer = await read(threadId);
        const open = switcherRef.current;

        if (answer === undefined || open === undefined) {
            return;
        }

        const next = { ...open, ...settled(open, threadId, answer) };

        if (next.chats.length === 0) {
            close();
        } else {
            update(next);
        }
    };

    /** Opens the chosen chat. One not read yet is read first: when it is gone, the next in line opens in its place. */
    const openChosen = async (chosenFrom: OpenSwitcher): Promise<void> => {
        let line: { chats: RecentChat[]; index: number } = chosenFrom;

        for (;;) {
            const chat = line.chats[line.index];

            if (chat === undefined || chat.threadId === openThreadId) {
                return;
            }

            const answer = chat.isUnread ? await read(chat.threadId) : undefined;
            const next = answer === undefined ? line : settled(line, chat.threadId, answer);

            if (next.chats[next.index]?.threadId === chat.threadId) {
                openChat(chat.threadId);

                return;
            }

            line = next;
        }
    };

    const onKeyDown = useEffectEvent((event: KeyboardEvent) => {
        const open = switcherRef.current;

        if (open !== undefined && event.key === "Escape") {
            event.preventDefault();
            event.stopPropagation();
            close();

            return;
        }

        const step = switchStepOf(event, { inDesktopShell: isNativeShell(), isMac: getPlatformModifierForEvents() === "cmd" });

        if (step === undefined || isBoundByPerson(event)) {
            return;
        }

        if (open !== undefined) {
            event.preventDefault();
            event.stopPropagation();
            clearTimeout(showTimer.current);
            update({ ...open, index: (open.index + step + open.chats.length) % open.chats.length, isShown: true });

            return;
        }

        // An editor is no obstacle: the chord types nothing. A dialog is, and so is a held key.
        if (isTabShortcutBlocked({ defaultPrevented: event.defaultPrevented, repeat: event.repeat, target: null })) {
            return;
        }

        const listed = [...pinned, ...collected, ...lunora, ...temporary] as unknown as ListedChat[];
        const chats = recentChats(visitsRef.current, listed, openThreadId, (openThread ?? undefined) as unknown as ListedChat | undefined);
        // The first chat is the open one, when one is open: the first step leaves it.
        const isFirstOpen = chats[0]?.threadId === openThreadId;

        if (chats.length < (isFirstOpen ? 2 : 1)) {
            return;
        }

        event.preventDefault();
        event.stopPropagation();
        update({ chats, index: step === 1 ? Number(isFirstOpen) : chats.length - 1, isShown: false });

        for (const chat of chats) {
            if (chat.isUnread) {
                void settle(chat.threadId);
            }
        }

        showTimer.current = setTimeout(() => {
            if (switcherRef.current !== undefined) {
                update({ ...switcherRef.current, isShown: true });
            }
        }, SHOW_AFTER_MS);
    });

    const onKeyUp = useEffectEvent((event: KeyboardEvent) => {
        const open = switcherRef.current;

        if (event.key !== "Control" || open === undefined) {
            return;
        }

        close();
        void openChosen(open);
    });

    const onBlur = useEffectEvent(() => {
        // The release of Control goes to another window: nothing was chosen.
        if (switcherRef.current !== undefined) {
            close();
        }
    });

    useEffect(() => {
        const keyDown = (event: KeyboardEvent): void => onKeyDown(event);
        const keyUp = (event: KeyboardEvent): void => onKeyUp(event);
        const blur = (): void => onBlur();

        globalThis.addEventListener("keydown", keyDown, { capture: true });
        globalThis.addEventListener("keyup", keyUp, { capture: true });
        globalThis.addEventListener("blur", blur);

        return () => {
            globalThis.removeEventListener("keydown", keyDown, { capture: true });
            globalThis.removeEventListener("keyup", keyUp, { capture: true });
            globalThis.removeEventListener("blur", blur);
            clearTimeout(showTimer.current);
        };
    }, []);

    const nameOf = (chat: RecentChat): string => {
        if (chat.isUnread) {
            return t`Chat`;
        }

        return chat.isLocked ? t`Locked chat` : shownChatTitle(chat.title, t`New chat`) || t`Untitled chat`;
    };
    const chosen = switcher?.chats[switcher.index];
    const position = (switcher?.index ?? 0) + 1;
    const total = switcher?.chats.length ?? 0;
    const chosenName = chosen === undefined ? "" : nameOf(chosen);

    return (
        <>
            <div className="sr-only" role="status">
                {chosen !== undefined && t`${chosenName}, ${position} of ${total}`}
            </div>
            {switcher?.isShown && (
                <div
                    aria-hidden="true"
                    className="pointer-events-none fixed inset-0 z-50 flex items-center justify-center p-4"
                    data-testid="recent-chat-switcher"
                >
                    <div className="bg-popover text-popover-foreground w-full max-w-sm rounded-xl border p-2 shadow-lg">
                        <p className="text-muted-foreground px-2 pt-1 pb-2 text-xs">{t`Recent chats`}</p>
                        {switcher.chats.map((chat, index) => (
                            <div
                                className={cn(
                                    "flex h-9 items-center gap-2 rounded-md px-2 text-sm",
                                    index === switcher.index && "bg-accent text-accent-foreground",
                                )}
                                data-chosen={index === switcher.index ? "" : undefined}
                                key={chat.threadId}
                            >
                                {chat.isLocked && <LockIcon className="size-3.5 shrink-0" />}
                                <span className="truncate">{nameOf(chat)}</span>
                            </div>
                        ))}
                    </div>
                </div>
            )}
        </>
    );
};

export default RecentChatSwitcher;
