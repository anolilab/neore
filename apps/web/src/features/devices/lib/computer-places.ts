/** Where work that starts without the person can go on their computers: each approved agent in each folder, and why one cannot be chosen. The backend judges it again. */
import type { ReturnOf } from "@lunora/react";
import type { api } from "@neore/backend/api";
import { isDeviceOnline } from "@neore/client-runtime";

type Device = ReturnOf<typeof api.devices.functions.listDevices>[number];

/** What names one: the ids a save sends. */
export interface ComputerChoice {
    agentKey: string;
    deviceId: string;
    folderId: string;
}

/** One that was saved, by the names of then. */
export interface SavedComputer extends ComputerChoice {
    agentLabel: string;
    deviceName: string;
    folderLabel: string;
}

/** Why nothing can start there until the person changes something, by the backend's own rule. */
export type ComputerRefusal = NonNullable<NonNullable<Device["acpOffers"]>[number]["othersRefusal"]>;

export interface ComputerPlace extends SavedComputer {
    isOnline: boolean;
    key: string;
    refusal: ComputerRefusal | undefined;
    worktreesLeft: number | undefined;
}

/** Why the form cannot be saved, whatever else is filled in. */
export type ComputerObstacle = "chosen_gone" | "chosen_refused" | "none_free";

export const computerKey = ({ agentKey, deviceId, folderId }: ComputerChoice): string => [deviceId, folderId, agentKey].join("\n");

/** What a save sends of one that was saved. */
export const computerChoiceOf = ({ agentKey, deviceId, folderId }: ComputerChoice): ComputerChoice => {
    return { agentKey, deviceId, folderId };
};

/** What stands in the way of a choice, if anything. The saved place can be kept as it is, whatever stands in its way today. */
export const computerObstacle = (
    places: ReadonlyArray<ComputerPlace>,
    choice: ComputerChoice | undefined,
    saved: SavedComputer | null,
): ComputerObstacle | undefined => {
    const key = choice && computerKey(choice);

    if (saved !== null && key === computerKey(saved)) {
        return undefined;
    }

    if (places.every(({ refusal }) => refusal !== undefined)) {
        return "none_free";
    }

    if (key === undefined) {
        return undefined;
    }

    const chosen = places.find((place) => place.key === key);

    if (chosen === undefined) {
        return "chosen_gone";
    }

    return chosen.refusal === undefined ? undefined : "chosen_refused";
};

/**
 * Only a computer with the desktop app has a window to ask in, so no server and no browser. `saved` is listed also when it is there no more.
 * `byWebhook`: what starts there brings text of others, which takes a switch of its own.
 */
export const computerPlacesOf = (devices: ReadonlyArray<Device>, saved: SavedComputer | null, now: number, byWebhook = false): ComputerPlace[] => {
    const places = devices
        .filter((device) => device.transport === undefined)
        .flatMap((device) =>
            (device.acpOffers ?? []).map(({ agentKey, agentLabel, folderId, folderLabel, othersRefusal, unattendedRefusal, worktreesLeft }): ComputerPlace => {
                return {
                    agentKey,
                    agentLabel,
                    deviceId: device._id,
                    deviceName: device.name,
                    folderId,
                    folderLabel,
                    isOnline: isDeviceOnline(device.lastSeenAt, now),
                    key: computerKey({ agentKey, deviceId: device._id, folderId }),
                    refusal: byWebhook ? othersRefusal : unattendedRefusal,
                    worktreesLeft,
                };
            }),
        );

    if (saved === null || places.some(({ key }) => key === computerKey(saved))) {
        return places;
    }

    return [...places, { ...saved, isOnline: false, key: computerKey(saved), refusal: "not_approved", worktreesLeft: undefined }];
};
