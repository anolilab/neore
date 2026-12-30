/** What the coding agents on one of the person's computers use, asked of that computer through the server. Nothing here is saved on the phone. */
import type { LunoraClient, ReturnOf } from "@lunora/client";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import type { UsageReader } from "@neore/client-runtime/device-usage";
import { remoteUsage } from "@neore/client-runtime/device-usage";

import type { Computer } from "../api";

export type DiagnosticsClient = Pick<LunoraClient, "mutation" | "query">;

export type UsageChat = ReturnOf<typeof api.devices.usage_chats.listUsageChats>[number];

/** The most sessions the server names at once. */
export const MAX_SESSIONS = 50;

// `onlineOnly`: a question or a Stop held for later would reach the computer long after the person stopped looking.
const ONLINE_ONLY = { onlineOnly: true } as const;

/** The computers that can be asked: the person's own with the desktop app, the one seen last first. A server is not measured. */
export const measuredComputers = (computers: ReadonlyArray<Computer>): Computer[] =>
    computers
        .filter((computer) => computer.transport === undefined && computer.viaDeviceId === undefined)
        .toSorted((left, right) => (right.lastSeenAt ?? 0) - (left.lastSeenAt ?? 0));

export const usageOf = (client: () => DiagnosticsClient, id: string): UsageReader => {
    const deviceId = id as Id<"devices">;

    return remoteUsage({
        answer: async (callId) => await client().query(api.devices.usage.getUsageAnswer, { callId }),
        ask: async (view) => await client().mutation(api.devices.usage.askUsage, { deviceId, view }, ONLINE_ONLY),
        drop: async (callId) => await client().mutation(api.devices.usage.dropUsageAnswer, { callId }, ONLINE_ONLY),
        stop: async (request) => await client().mutation(api.devices.usage.stopUsage, { deviceId, ...request }, ONLINE_ONLY),
    });
};

/** The chats of sessions. A locked chat comes without its title, and a session whose chat is gone is not in the answer. */
export const readUsageChats = async (client: DiagnosticsClient, id: string, sessionIds: string[]): Promise<UsageChat[]> => {
    if (sessionIds.length === 0) {
        return [];
    }

    return await client.query(api.devices.usage_chats.listUsageChats, { deviceId: id as Id<"devices">, sessionIds });
};
