import { useEffect, useState } from "react";

import { useAuth } from "@/auth/auth-state";
import { withCatch } from "@/lib/guarded";
import { getClient } from "@/lib/lunora";
import { isNetworkFailure } from "@/offline/connectivity";
import { useOffline } from "@/offline/offline-context";

import type { FoundChats } from "./search-api";
import { searchChats } from "./search-api";

/** How long typing pauses before the phone searches: one read per pause, not one per key. */
export const SEARCH_DEBOUNCE_MS = 300;

type Answer = FoundChats & { kind: "found" } | { kind: "failed" };

/** What the screen shows for a query: nothing asked, no connection, on its way, or an answer to exactly this query. */
export type ChatSearch = Answer | { kind: "idle" } | { kind: "offline" } | { kind: "searching" };

/**
 * Searches as typing pauses. Being offline changes only what is said: a query without its answer is still asked, by "Try again" and by
 * each retry of the connection (`refreshTick`), since a request that gets through is what ends the offline state.
 */
export const useChatSearch = (typed: string): { retry: () => void; search: ChatSearch } => {
    const query = typed.trim();
    const { hasToken } = useAuth();
    const { isOffline, refreshTick, reportRead } = useOffline();
    const [attempt, setAttempt] = useState(0);
    const [answered, setAnswered] = useState<{ answer: Answer; query: string } | undefined>();
    const answer = answered?.query === query ? answered.answer : undefined;
    const canAsk = query !== "" && hasToken && answer?.kind !== "found";

    useEffect(() => {
        if (!canAsk) {
            return undefined;
        }

        // The effect ends with the query it asks: an answer to an older one never lands, and its failure says nothing about now.
        let isCurrent = true;
        const settle = (next: Answer, connection: "failed" | "succeeded" | undefined) => {
            if (!isCurrent) {
                return;
            }

            if (connection) {
                reportRead(connection);
            }

            setAnswered({ answer: next, query });
        };
        const ask = async () => {
            await withCatch(
                async () => {
                    const found = await searchChats(getClient(), query);

                    settle({ ...found, kind: "found" }, "succeeded");
                },
                (error: unknown) => {
                    settle({ kind: "failed" }, isNetworkFailure(error) ? "failed" : undefined);
                },
            );
        };
        const timer = setTimeout(ask, SEARCH_DEBOUNCE_MS);

        return () => {
            isCurrent = false;
            clearTimeout(timer);
        };
    }, [attempt, canAsk, query, refreshTick, reportRead]);

    const retry = () => {
        setAnswered(undefined);
        setAttempt((current) => current + 1);
    };

    if (query === "") {
        return { retry, search: { kind: "idle" } };
    }

    if (answer?.kind === "found") {
        return { retry, search: answer };
    }

    if (isOffline) {
        return { retry, search: { kind: "offline" } };
    }

    return { retry, search: answer ?? { kind: "searching" } };
};
