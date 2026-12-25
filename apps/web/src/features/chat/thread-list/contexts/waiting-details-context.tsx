import type { ReactNode } from "react";
import { createContext, use, useLayoutEffect, useState } from "react";
import type { StoreApi } from "zustand";
import { createStore, useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";

import type { WaitingDetail } from "../hooks/use-waiting-details";
import { useWaitingDetails } from "../hooks/use-waiting-details";

interface WaitingDetails {
    details: ReadonlyMap<string, WaitingDetail> | undefined;
}

const WaitingDetailsContext = createContext<StoreApi<WaitingDetails> | null>(null);

const NO_DETAILS = createStore<WaitingDetails>(() => {
    return { details: undefined };
});

/**
 * Reads what the waiting chats say for the whole list in one query, and only while `enabled` (a listed chat waits). The details sit in
 * a store rather than a context value, so a change for one chat re-renders its row, not every row.
 */
export const WaitingDetailsProvider = ({ children, enabled }: { children: ReactNode; enabled: boolean }) => {
    const details = useWaitingDetails(enabled);
    const [store] = useState(() =>
        createStore<WaitingDetails>(() => {
            return { details };
        }),
    );

    useLayoutEffect(() => {
        store.setState({ details });
    }, [details, store]);

    return <WaitingDetailsContext value={store}>{children}</WaitingDetailsContext>;
};

/**
 * What the server says of this chat's open requests: undefined outside a list, before the answer, when it was cut short, and for a chat
 * it does not list. The row decides whether the chat still waits; an old answer says nothing about that. Compared by value: the
 * server lists chats oldest first, so when one is answered the entries after it move up a place, and the answer's structural sharing
 * (by place) would give each a new object with the same content.
 */
export const useWaitingDetail = (threadId: string): WaitingDetail | undefined =>
    useStore(
        use(WaitingDetailsContext) ?? NO_DETAILS,
        useShallow((state: WaitingDetails) => state.details?.get(threadId)),
    );
