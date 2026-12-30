/** Where a task for a coding agent on the person's own computer can go: each approved agent in each folder, and why one cannot be chosen. The backend judges it again. */
import type { ReturnOf } from "@lunora/react";
import type { api } from "@neore/backend/api";
import { isDeviceOnline } from "@neore/client-runtime";

import type { BoardTask } from "./task-board";

type Device = ReturnOf<typeof api.devices.functions.listDevices>[number];

/** What names one: the ids a save sends. */
export type ComputerChoice = Pick<NonNullable<BoardTask["computerAgent"]>, "agentKey" | "folderId"> & { deviceId: string };

export type ComputerRefusal = "gone" | "limited" | "outdated" | "switch_off" | "worktrees_off";

export interface ComputerPlace extends ComputerChoice {
    agentLabel: string;
    deviceName: string;
    folderLabel: string;
    isOnline: boolean;
    key: string;
    /** Why no run can go there, until the person changes something. */
    refusal: ComputerRefusal | undefined;
    worktreesLeft: number | undefined;
}

export const computerKey = ({ agentKey, deviceId, folderId }: ComputerChoice): string => [deviceId, folderId, agentKey].join("\n");

const refusalOf = (device: Device, offer: NonNullable<Device["acpOffers"]>[number]): ComputerRefusal | undefined => {
    // An app that is too old for it says nothing of the switch.
    if (device.updateRequired || offer.unattended === undefined) {
        return "outdated";
    }

    // The chat of a run is in no project.
    if (device.projectIds !== undefined) {
        return "limited";
    }

    if (offer.worktreeRefusal !== undefined) {
        return offer.worktreeRefusal === "worktrees_off" ? "worktrees_off" : "outdated";
    }

    return offer.unattended ? undefined : "switch_off";
};

/**
 * What keeps the form from being saved, whatever else is filled in: no place takes a task, or the chosen one takes none any more. The task's own place (`saved`) can be
 * kept as it is, whatever stands in its way today.
 */
export const computerObstacle = (
    places: ReadonlyArray<ComputerPlace>,
    choice: ComputerChoice | undefined,
    saved: BoardTask["computerAgent"],
): "chosen_refused" | "none_free" | undefined => {
    const key = choice && computerKey(choice);

    if (key !== undefined && saved !== null && key === computerKey(saved)) {
        return undefined;
    }

    if (places.every(({ refusal }) => refusal !== undefined)) {
        return "none_free";
    }

    return key !== undefined && places.find((place) => place.key === key)?.refusal !== undefined ? "chosen_refused" : undefined;
};

/** Only a computer with the desktop app has a window to ask in, so no server and no browser. `saved`: the task's own, listed also when it is there no more. */
export const computerPlacesOf = (devices: ReadonlyArray<Device>, saved: BoardTask["computerAgent"], now: number): ComputerPlace[] => {
    const places = devices
        .filter((device) => device.transport === undefined)
        .flatMap((device) =>
            (device.acpOffers ?? []).map((offer): ComputerPlace => {
                const { agentKey, agentLabel, folderId, folderLabel, worktreesLeft } = offer;

                return {
                    agentKey,
                    agentLabel,
                    deviceId: device._id,
                    deviceName: device.name,
                    folderId,
                    folderLabel,
                    isOnline: isDeviceOnline(device.lastSeenAt, now),
                    key: computerKey({ agentKey, deviceId: device._id, folderId }),
                    refusal: refusalOf(device, offer),
                    worktreesLeft,
                };
            }),
        );

    if (saved === null || places.some(({ key }) => key === computerKey(saved))) {
        return places;
    }

    return [...places, { ...saved, isOnline: false, key: computerKey(saved), refusal: "gone", worktreesLeft: undefined }];
};
