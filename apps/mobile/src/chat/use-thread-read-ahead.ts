import { getNetworkStateAsync } from "expo-network";
import { useIsFocused } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { AppState } from "react-native";

import { forgetChatFiles } from "@/chat/files/file-tools";
import { forgetLastThread } from "@/chat/last-thread-store";
import { readNewestRows } from "@/chat/message-pages";
import { returnedPrompts } from "@/chat/returned-prompts";
import { fetchMessagePage, toRow } from "@/chat/thread-messages";
import type { ScopedCache } from "@/offline/cache";
import { settleQuietly } from "@/offline/quietly";
import type { ReadAhead } from "@/offline/read-ahead";
import { canReadOnNetwork, createReadAhead } from "@/offline/read-ahead";

interface ReadAheadSource {
    accountId: string | undefined;
    cache: ScopedCache | undefined;
    /** A person is acting in the list (picking chats, a batch under way): nothing is read ahead meanwhile. */
    isBusy: boolean;
    isOffline: boolean;
    isSignedIn: boolean;
}

/**
 * The list's read ahead (`offline/read-ahead.ts`) for the signed-in account: `afterListRead` is asked once the list has been read and
 * shown. It ends when the list is covered by another screen (a chat was tapped), the account changes or signs out.
 */
export const useThreadReadAhead = ({ accountId, cache, isBusy, isOffline, isSignedIn }: ReadAheadSource): Pick<ReadAhead, "afterListRead"> => {
    const isFocused = useIsFocused();
    const current = useRef<ReadAhead | undefined>(undefined);
    const conditions = useRef({ isBusy, isFocused, isOffline });
    const [facade] = useState<Pick<ReadAhead, "afterListRead">>(() => {
        return { afterListRead: async (rows, listReadAt) => await current.current?.afterListRead(rows, listReadAt) };
    });

    useEffect(() => {
        conditions.current = { isBusy, isFocused, isOffline };
    }, [isBusy, isFocused, isOffline]);

    useEffect(() => {
        if (!isSignedIn || cache === undefined || accountId === undefined) {
            return undefined;
        }

        const readAhead = createReadAhead({
            cache,
            canRead: async () => {
                if (conditions.current.isBusy || !conditions.current.isFocused || conditions.current.isOffline || AppState.currentState !== "active") {
                    return false;
                }

                return canReadOnNetwork(await getNetworkStateAsync());
            },
            fetchRows: async (threadId, startedAt) =>
                await readNewestRows(
                    async (cursor, pageSize) => await fetchMessagePage(threadId, cursor, pageSize),
                    (message) => toRow(message, threadId, startedAt, accountId),
                ),
            isRefused: (threadId) => returnedPrompts.isRefused(threadId),
            onRefusal: (threadId) => returnedPrompts.forget(threadId),
            onRefused: (threadId) => {
                forgetChatFiles([threadId]);
                settleQuietly(forgetLastThread({ threadId, userId: accountId }));
            },
        });

        current.current = readAhead;

        return () => {
            readAhead.stop();
            current.current = undefined;
        };
    }, [accountId, cache, isSignedIn]);

    useEffect(() => {
        if (!isFocused) {
            current.current?.giveWay();
        }
    }, [isFocused]);

    return facade;
};
