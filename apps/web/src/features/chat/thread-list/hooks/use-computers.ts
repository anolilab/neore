import { useLingui } from "@lingui/react/macro";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useMemo } from "react";

import { useCRPC } from "@/lib/lunora/crpc";

import type { RowComputer } from "../contexts/thread-row-hints-context";
import type { BranchNode, ThreadGroup } from "../types";

/** How long a computer's name is shown before a new look asks again. */
const STALE_MS = 5 * 60_000;

const computerIdsOf = (groups: ReadonlyArray<ThreadGroup>): string => {
    const ids = new Set<string>();
    const collect = (node: BranchNode): void => {
        if (node.hostDeviceId !== undefined) {
            ids.add(node.hostDeviceId);
        }

        node.children.forEach((child) => collect(child));
    };

    groups.forEach((group) => group.threads.forEach((thread) => collect(thread)));

    return [...ids].toSorted((a, b) => a.localeCompare(b)).join(",");
};

/**
 * The computers the listed chats run on, by id. Asked only while a listed chat runs on one, and not live: a computer's row is written with every
 * sign of life. A computer the list has not named before is a new question, so its name comes at once. A computer that is not in the map is not known
 * yet: its row draws no name, so none shows and goes.
 */
export const useComputers = (groups: ReadonlyArray<ThreadGroup>): ReadonlyMap<string, RowComputer> => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const idsKey = useMemo(() => computerIdsOf(groups), [groups]);
    const options = crpc.devices.functions.listDevices.queryOptions({}, { live: false });
    const {
        data: devices,
        isError,
        isPlaceholderData,
    } = useQuery({
        ...options,
        enabled: idsKey !== "",
        placeholderData: keepPreviousData,
        queryKey: [...options.queryKey, { computers: idsKey }],
        staleTime: STALE_MS,
    });

    return useMemo(() => {
        const computers = new Map<string, RowComputer>();
        const ids = idsKey === "" ? [] : idsKey.split(",");

        for (const id of ids) {
            const device = devices?.find((candidate) => candidate._id === id);

            if (device !== undefined) {
                // A server is reached over SSH or paired itself by code; everything else is a computer someone sits at.
                computers.set(id, { isServer: device.transport === "ssh" || device.transport === "headless", name: device.name });
            } else if (isError) {
                computers.set(id, { isServer: false, name: t`Runs on your computer` });
            } else if (devices !== undefined && !isPlaceholderData) {
                computers.set(id, { isServer: false, name: t`Device removed` });
            }
        }

        return computers;
    }, [devices, idsKey, isError, isPlaceholderData, t]);
};
