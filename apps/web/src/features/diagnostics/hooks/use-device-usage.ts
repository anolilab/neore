import type { Id } from "@neore/backend/dataModel";
import type { Period } from "@neore/client-runtime/device-usage";
import { UsageUnansweredError } from "@neore/client-runtime/device-usage";
import { skipToken, useQuery } from "@tanstack/react-query";
import { use } from "react";

import { useCRPC } from "@/lib/lunora/crpc";

import { UsageComputerContext } from "./use-usage-computers";

/** The computer measures at this pace while somebody asks, and stops 15 seconds after the last time. */
const NOW_EVERY_MS = 2000;
/** From another device each question goes over the backend and back. */
const NOW_ELSEWHERE_EVERY_MS = 5000;
const PAST_EVERY_MS = 60_000;
/** A chat renamed, locked or deleted on another device: the answer is not live. */
const NAMES_EVERY_MS = 60_000;

/** Asked once more from another device, where a question can get lost: but not when the computer cannot answer. */
const shouldRetry =
    (isHere: boolean) =>
    (failures: number, error: Error): boolean =>
        !isHere && failures === 0 && !(error instanceof UsageUnansweredError);

/** The figures of now, read again while the page can be seen. */
export const useUsageNow = () => {
    const { isHere, key, reader } = use(UsageComputerContext);

    return useQuery({
        gcTime: 0,
        // This computer answers without a connection, and for another one a lost connection is to be said.
        networkMode: "always",
        queryFn: reader.readNow,
        queryKey: ["device-usage", key, "now"],
        refetchInterval: isHere ? NOW_EVERY_MS : NOW_ELSEWHERE_EVERY_MS,
        refetchIntervalInBackground: false,
        retry: shouldRetry(isHere),
    });
};

export const useUsagePast = (period: Period) => {
    const { isHere, key, reader } = use(UsageComputerContext);

    return useQuery({
        networkMode: "always",
        queryFn: async () => await reader.readPast(period),
        queryKey: ["device-usage", key, period],
        refetchInterval: PAST_EVERY_MS,
        refetchIntervalInBackground: false,
        retry: shouldRetry(isHere),
    });
};

export interface UsageChat {
    agentLabel: string;
    isLocked?: true;
    sessionId: string;
    threadId: string;
    title?: string;
}

/** The most sessions the backend names at once. */
const MAX_SESSIONS = 50;

/** The chat of a session: `null` when it has none any more, `undefined` while that is not known. */
export type ChatOf = (sessionId: string) => UsageChat | null | undefined;

interface UsageChats {
    chatOf: ChatOf;
    /** Why their names are not known, where the last question failed. */
    error: Error | null;
    isFetching: boolean;
    refetch: () => Promise<unknown>;
}

/** The chats of sessions of the computer that is shown. Name those that matter most first: only {@link MAX_SESSIONS} are asked for. */
export const useUsageChats = (sessionIds: ReadonlyArray<string>): UsageChats => {
    const crpc = useCRPC();
    const { deviceId } = use(UsageComputerContext);
    // In one order, so that the same sessions are the same question whichever uses more.
    const asked = [...new Set(sessionIds)].slice(0, MAX_SESSIONS).toSorted((left, right) => left.localeCompare(right));
    const {
        data: named,
        error,
        isFetching,
        isPlaceholderData,
        refetch,
    } = useQuery({
        ...crpc.devices.usage_chats.listUsageChats.queryOptions(
            deviceId !== undefined && asked.length > 0 ? { deviceId: deviceId as Id<"devices">, sessionIds: asked } : skipToken,
        ),
        placeholderData: (previous) => previous,
        refetchInterval: NAMES_EVERY_MS,
    });
    const chats = new Map(named?.map((chat) => [chat.sessionId, chat]));
    // An older answer that stays while a new one is on its way says nothing of a session that is new.
    const isAnswered = (sessionId: string): boolean => named !== undefined && !isPlaceholderData && asked.includes(sessionId);

    return { chatOf: (sessionId) => chats.get(sessionId) ?? (isAnswered(sessionId) ? null : undefined), error, isFetching, refetch };
};
