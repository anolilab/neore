import type { UsageFailure } from "@neore/client-runtime/device-usage";
import { UsageUnansweredError } from "@neore/client-runtime/device-usage";
import { useCallback, useEffect, useState } from "react";

import { withCatch } from "@/lib/guarded";
import { getClient } from "@/lib/lunora";
import { useOffline } from "@/offline/offline-context";

import type { UsageChat } from "./api";
import { MAX_SESSIONS, readUsageChats } from "./api";

export interface UsageRead<T> {
    data: T | undefined;
    /** Why the last question had no answer; `failed` for a lost connection. */
    failure: UsageFailure | "failed" | undefined;
    readAgain: () => void;
}

export const failureOf = (error: unknown): UsageFailure | "failed" => {
    if (error instanceof UsageUnansweredError) {
        return error.failure;
    }

    return "failed";
};

/**
 * Asks a computer again and again while `canRead` (the screen is seen): the computer measures fast until 15 seconds after the last question. The next
 * question waits until the last one was answered. What it says stays in this screen's state, never on the phone.
 */
export const useUsage = <T>(read: () => Promise<T>, everyMs: number, canRead: boolean): UsageRead<T> => {
    const { refreshTick } = useOffline();
    const [answer, setAnswer] = useState<Pick<UsageRead<T>, "data" | "failure">>({ data: undefined, failure: undefined });
    const [asked, setAsked] = useState(0);

    useEffect(() => {
        if (!canRead) {
            return undefined;
        }

        let isActive = true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const ask = async () => {
            const next = await withCatch(
                async () => { return { data: await read(), failure: undefined }; },
                (error) => { return { data: undefined, failure: failureOf(error) }; },
            );

            if (isActive) {
                setAnswer(next);
                timer = setTimeout(ask, everyMs);
            }
        };

        ask();

        return () => {
            isActive = false;
            clearTimeout(timer);
        };
    }, [asked, canRead, everyMs, read, refreshTick]);

    const readAgain = useCallback(() => {
        setAnswer(({ data }) => {
            return { data, failure: undefined };
        });
        setAsked((count) => count + 1);
    }, []);

    return { ...answer, readAgain };
};

/** The chat of a session: `gone` when it has none any more, `undefined` while that is not known. */
export type ChatOf = (sessionId: string) => UsageChat | "gone" | undefined;

/** Read again only when other sessions are shown. Name those that matter most first: only {@link MAX_SESSIONS} are asked for. */
export const useUsageChats = (deviceId: string, sessionIds: ReadonlyArray<string>): ChatOf => {
    const [chats, setChats] = useState<ReadonlyMap<string, UsageChat | "gone">>(new Map());
    const key = [...new Set(sessionIds)].slice(0, MAX_SESSIONS).toSorted((left, right) => left.localeCompare(right)).join("\n");

    useEffect(() => {
        let isActive = true;
        const ids = key === "" ? [] : key.split("\n");
        const read = async () => {
            const found = await withCatch(
                async () => await readUsageChats(getClient(), deviceId, ids),
                () => undefined,
            );

            if (isActive && found !== undefined) {
                setChats(new Map(ids.map((id) => [id, found.find(({ sessionId }) => sessionId === id) ?? "gone"])));
            }
        };

        read();

        return () => {
            isActive = false;
        };
    }, [deviceId, key]);

    return (sessionId) => chats.get(sessionId);
};
