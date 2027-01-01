import { useLingui } from "@lingui/react/macro";
import type { LunoraClient, ReturnOf } from "@lunora/react";
import { useLunora } from "@lunora/react";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import { isDeviceOnline } from "@neore/client-runtime";
import type { UsageReader } from "@neore/client-runtime/device-usage";
import { remoteUsage, UsageUnansweredError } from "@neore/client-runtime/device-usage";
import { useQuery } from "@tanstack/react-query";
import { createContext, useMemo } from "react";

import { useCRPC } from "@/lib/lunora/crpc";
import { hasNativeCapability } from "@/lib/native/bridge";
import { getNativeDeviceStatus } from "@/lib/native/device-bridge";
import { thisComputer } from "@/lib/native/device-usage";

export interface UsageComputer {
    /** `undefined` for the computer this page runs on while it is not paired. */
    deviceId: string | undefined;
    /** The page runs in the desktop app of this computer. */
    isHere: boolean;
    isOnline: boolean;
    key: string;
    name: string;
    reader: UsageReader;
}

type Device = ReturnOf<typeof api.devices.functions.listDevices>[number];

/** A computer that is the desktop app itself: a server is not measured, and the person's own browser is no computer. */
export const isOwnDesktop = ({ transport, viaDeviceId }: Pick<Device, "transport" | "viaDeviceId">): boolean =>
    transport === undefined && viaDeviceId === undefined;

const outdated = async (): Promise<never> => {
    throw new UsageUnansweredError("outdated");
};
const OUTDATED: UsageReader = { readNow: outdated, readPast: outdated, stop: outdated };

/** Sent now or not at all: a write is otherwise kept for the next connection, and a Stop would end whatever runs by then with nobody looking. */
const NOW_OR_NEVER = { onlineOnly: true } as const;

export const readerOf = (client: Pick<LunoraClient, "mutation" | "query">, id: string): UsageReader => {
    const deviceId = id as Id<"devices">;

    return remoteUsage({
        answer: async (callId) => await client.query(api.devices.usage.getUsageAnswer, { callId }),
        ask: async (view) => await client.mutation(api.devices.usage.askUsage, { deviceId, view }, NOW_OR_NEVER),
        drop: async (callId) => await client.mutation(api.devices.usage.dropUsageAnswer, { callId }, NOW_OR_NEVER),
        stop: async (request) => await client.mutation(api.devices.usage.stopUsage, { deviceId, ...request }, NOW_OR_NEVER),
    });
};

/** The computer the page shows. Set by the page, once it knows which. */
export const UsageComputerContext = createContext<UsageComputer>({
    deviceId: undefined,
    isHere: true,
    isOnline: true,
    key: "here",
    name: "",
    reader: thisComputer,
});

/** How often the list is read: a computer is online for 75 seconds after its last heartbeat. */
const LIST_EVERY_MS = 30_000;
/** This computer may be paired, or unpaired, while the page is open. */
const DEVICE_EVERY_MS = 10_000;

/**
 * The computers whose figures can be shown, the one this page runs on first and then the one seen last, and the names of the servers, whose cannot.
 * `computers` is `undefined` while it is not known what there is.
 */
export const useUsageComputers = (): { computers: UsageComputer[] | undefined; hasFailed: boolean; servers: string[] } => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const client = useLunora();
    const isShell = hasNativeCapability("device");
    const { data: status } = useQuery({
        enabled: isShell,
        gcTime: 0,
        networkMode: "always",
        queryFn: async () => (await getNativeDeviceStatus()) ?? null,
        queryKey: ["device-usage", "device"],
        refetchInterval: DEVICE_EVERY_MS,
    });
    const {
        data: devices,
        dataUpdatedAt,
        isError,
    } = useQuery({ ...crpc.devices.functions.listDevices.queryOptions({}, { live: false }), refetchInterval: LIST_EVERY_MS });
    const hereId = status?.deviceId ?? undefined;
    const isKnown = !isShell || status !== undefined;

    return useMemo(() => {
        const desktops = (devices ?? []).filter((device) => isOwnDesktop(device));
        const here: UsageComputer = {
            deviceId: hereId,
            isHere: true,
            isOnline: true,
            key: "here",
            name: desktops.find(({ _id }) => _id === hereId)?.name ?? t`This computer`,
            reader: hasNativeCapability("usage") ? thisComputer : OUTDATED,
        };
        const elsewhere = desktops
            .filter(({ _id }) => _id !== hereId)
            .toSorted((left, right) => (right.lastSeenAt ?? 0) - (left.lastSeenAt ?? 0))
            .map(({ _id, lastSeenAt, name }): UsageComputer => {
                return { deviceId: _id, isHere: false, isOnline: isDeviceOnline(lastSeenAt, dataUpdatedAt), key: _id, name, reader: readerOf(client, _id) };
            });
        // What this computer uses can be shown without the list: also offline, or signed out.
        const isReady = isKnown && (isShell || devices !== undefined);

        return {
            computers: isReady ? [...(isShell ? [here] : []), ...elsewhere] : undefined,
            hasFailed: isError && !isReady,
            servers: (devices ?? []).filter(({ transport }) => transport === "headless" || transport === "ssh").map(({ name }) => name),
        };
    }, [client, dataUpdatedAt, devices, hereId, isError, isKnown, isShell, t]);
};
