import { useEffect, useState } from "react";

import { useAuth } from "@/auth/auth-state";
import { withCatch } from "@/lib/guarded";
import { getClient } from "@/lib/lunora";
import { isNetworkFailure } from "@/offline/connectivity";
import { useOffline } from "@/offline/offline-context";

import type { FoundChat } from "./search-api";
import { searchChats } from "./search-api";

/** How long typing pauses before the phone searches: one read per pause, not one per key. */
export const SEARCH_DEBOUNCE_MS = 300;

type Answer = { chats: FoundChat[]; kind: "found" } | { kind: "failed" };

/** What the screen shows for a query: nothing asked, no connection, on its way, or an answer to exactly this query. */
export type ChatSearch = Answer | { kind: "idle" } | { kind: "offline" } | { kind: "searching" };

export const useChatSearch = (typed: string): { retry: () => void; search: ChatSearch } => {
    const query = typed.trim();
    const { hasToken } = useAuth();
    const { isOffline, reportRead } = useOffline();
    const [attempt, setAttempt] = useState(0);
    const [answered, setAnswered] = useState<{ answer: Answer; attempt: number; query: string } | undefined>();
    const canAsk = query !== "" && hasToken && !isOffline;

    useEffect(() => {
        if (!canAsk) {
            return undefined;
        }

        // The effect ends with the query it asks, so an answer to an older one never lands.
        let isCurrent = true;
        const settle = (answer: Answer) => {
            if (isCurrent) {
                setAnswered({ answer, attempt, query });
            }
        };
        const ask = async () => {
            await withCatch(
                async () => {
                    const chats = await searchChats(getClient(), query);

                    reportRead("succeeded");
                    settle({ chats, kind: "found" });
                },
                (error: unknown) => {
                    if (isNetworkFailure(error)) {
                        reportRead("failed");
                    }

                    settle({ kind: "failed" });
                },
            );
        };
        const timer = setTimeout(ask, SEARCH_DEBOUNCE_MS);

        return () => {
            isCurrent = false;
            clearTimeout(timer);
        };
    }, [attempt, canAsk, query, reportRead]);

    const retry = () => {
        setAttempt((current) => current + 1);
    };

    if (query === "") {
        return { retry, search: { kind: "idle" } };
    }

    if (answered?.query === query && answered.attempt === attempt) {
        return { retry, search: answered.answer };
    }

    return { retry, search: { kind: isOffline ? "offline" : "searching" } };
};
