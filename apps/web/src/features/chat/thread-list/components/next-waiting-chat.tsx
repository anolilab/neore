import { useLingui } from "@lingui/react/macro";
import { useQueryClient } from "@tanstack/react-query";
import { useRouter } from "@tanstack/react-router";
import type { FC } from "react";
import { lazy, Suspense, useEffect, useState } from "react";

import { THREAD_LIST_PAGINATION_OPTS } from "@/features/chat/core/constants/query-options";
import { CHAT_THREAD_PATH_RE } from "@/features/chat/core/stores/thread-path";
import { useOpenChatInMainView } from "@/features/chat/split/use-open-chat";
import { useCRPC } from "@/lib/lunora/crpc";
import { showInfo } from "@/lib/toast";

import { NEXT_WAITING_CHAT_EVENT, pickNextWaitingChat } from "../lib/next-waiting-chat";

// The chat list's grouping is large and most pages never ask for it.
export const WaitingChatsRead = lazy(() => import("./waiting-chats-read"));

/** Opens the waiting chat after the open one, or says that none waits. */
export const useOpenNextWaitingChat = (): ((waitingIds: ReadonlyArray<string>) => void) => {
    const { t } = useLingui();
    // Shows the chat's pane first where the split view is on, as other keys that open a chat do.
    const openChat = useOpenChatInMainView();
    const router = useRouter();

    return (waitingIds) => {
        // Read at the time of the press, not of the render that made this function.
        const openThreadId = router.state.location.pathname.match(CHAT_THREAD_PATH_RE)?.[1];
        const next = pickNextWaitingChat(waitingIds, openThreadId);

        if (next === undefined) {
            showInfo(t`No chat needs you right now.`, { duration: 2500, id: "next-waiting-chat" });

            return;
        }

        openChat(next);
    };
};

/** Answers the `nextWaitingChat` shortcut. It reads nothing until the shortcut is pressed. */
const NextWaitingChat: FC = () => {
    const crpc = useCRPC();
    const queryClient = useQueryClient();
    const open = useOpenNextWaitingChat();
    const [isAsked, setIsAsked] = useState(false);

    useEffect(() => {
        const ask = (): void => {
            const { queryKey } = crpc.chat.composite.getThreadListData.queryOptions({ paginationOpts: THREAD_LIST_PAGINATION_OPTS });
            const cached = queryClient.getQueryCache().find({ exact: true, queryKey });

            // A list nobody shows is not kept up to date: ask again before acting on it. One on the page is live.
            if (cached !== undefined && cached.getObserversCount() === 0) {
                void queryClient.refetchQueries({ exact: true, queryKey }).then(() => setIsAsked(true));

                return;
            }

            setIsAsked(true);
        };

        globalThis.addEventListener(NEXT_WAITING_CHAT_EVENT, ask);

        return () => globalThis.removeEventListener(NEXT_WAITING_CHAT_EVENT, ask);
    }, [crpc, queryClient]);

    if (!isAsked) {
        return null;
    }

    return (
        <Suspense fallback={null}>
            <WaitingChatsRead
                onRead={(waitingIds) => {
                    setIsAsked(false);
                    open(waitingIds);
                }}
            />
        </Suspense>
    );
};

export default NextWaitingChat;
