import type { Id } from "@neore/backend/dataModel";
import { skipToken, useQuery } from "@tanstack/react-query";

import { useCRPC } from "@/lib/lunora/crpc";
import { getNativeDeviceStatus } from "@/lib/native/device-bridge";
import type { Period } from "@/lib/native/device-usage";
import { readUsageNow, readUsagePast } from "@/lib/native/device-usage";

/** The computer measures at this pace while somebody asks, and stops 15 seconds after the last time. */
const NOW_EVERY_MS = 2000;
const PAST_EVERY_MS = 60_000;
/** A chat renamed, locked or deleted on another device: the answer is not live. */
const NAMES_EVERY_MS = 60_000;
/** The computer may be paired, or unpaired, while the page is open. */
const DEVICE_EVERY_MS = 10_000;

/** The figures of now, read again while the page can be seen. */
export const useUsageNow = () =>
    useQuery({
        gcTime: 0,
        // This computer answers without a connection.
        networkMode: "always",
        queryFn: readUsageNow,
        queryKey: ["device-usage", "now"],
        refetchInterval: NOW_EVERY_MS,
        refetchIntervalInBackground: false,
        retry: false,
    });

export const useUsagePast = (period: Period) =>
    useQuery({
        networkMode: "always",
        queryFn: async () => await readUsagePast(period),
        queryKey: ["device-usage", period],
        refetchInterval: PAST_EVERY_MS,
        refetchIntervalInBackground: false,
        retry: false,
    });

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

/** The chats of sessions of this computer. Name those that matter most first: only {@link MAX_SESSIONS} are asked for. */
export const useUsageChats = (sessionIds: ReadonlyArray<string>): UsageChats => {
    const crpc = useCRPC();
    const { data: device } = useQuery({
        gcTime: 0,
        networkMode: "always",
        queryFn: async () => (await getNativeDeviceStatus()) ?? null,
        queryKey: ["device-usage", "device"],
        refetchInterval: DEVICE_EVERY_MS,
    });
    const deviceId = device?.deviceId;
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
            typeof deviceId === "string" && asked.length > 0 ? { deviceId: deviceId as Id<"devices">, sessionIds: asked } : skipToken,
        ),
        placeholderData: (previous) => previous,
        refetchInterval: NAMES_EVERY_MS,
    });
    const chats = new Map(named?.map((chat) => [chat.sessionId, chat]));
    // An older answer that stays while a new one is on its way says nothing of a session that is new.
    const isAnswered = (sessionId: string): boolean => named !== undefined && !isPlaceholderData && asked.includes(sessionId);

    return { chatOf: (sessionId) => chats.get(sessionId) ?? (isAnswered(sessionId) ? null : undefined), error, isFetching, refetch };
};
