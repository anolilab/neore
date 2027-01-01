import type { ReturnOf } from "@lunora/react";
import type { api } from "@neore/backend/api";
import { isDeviceOnline, startTargets } from "@neore/client-runtime";

import type { FanOutAgent } from "./fan-out-store";
import { MIN_FAN_OUT } from "./fan-out-store";

type Device = ReturnOf<typeof api.devices.functions.listDevices>[number];

/** One approved folder on one online computer, with the agents approved there. */
export interface FanOutPlace {
    agents: FanOutAgent[];
    device: Device;
    /** The project a computer limited to some projects starts agents in; unset on any other computer. */
    fixedProjectId: string | undefined;
    folderId: string;
    folderLabel: string;
    key: string;
    /** Named only when the person has to tell the projects of one computer apart. */
    projectTitle: string | undefined;
    /** Why no agent of a send to several can start there. */
    refusal: "outdated" | "unsupported" | "worktrees_off" | undefined;
    worktreesLeft: number | undefined;
}

export const placeKey = (deviceId: string, folderId: string, fixedProjectId: string | undefined): string =>
    [deviceId, folderId, fixedProjectId ?? ""].join("\n");

/** Every place agents could be started in now, those that refuse it too: the person is told why, not left to look for a folder that is missing. */
export const placesOf = (devices: ReadonlyArray<Device>, projectId: string | undefined, now: number): FanOutPlace[] =>
    devices
        .filter((device) => device.transport !== "extension" && isDeviceOnline(device.lastSeenAt, now))
        .flatMap((device) => {
            const offers = device.acpOffers ?? [];
            const folders = offers.filter((offer, index) => offers.findIndex(({ folderId }) => folderId === offer.folderId) === index);

            return startTargets(device, projectId).flatMap((target) =>
                folders.map(({ folderId, folderLabel, worktreeRefusal, worktreesLeft }): FanOutPlace => {
                    const fixedProjectId = device.projectIds === undefined ? undefined : target.id;

                    return {
                        agents: offers
                            .filter((offer) => offer.folderId === folderId)
                            .map(({ agentKey, agentLabel }) => {
                                return { agentKey, agentLabel };
                            }),
                        device,
                        fixedProjectId,
                        folderId,
                        folderLabel,
                        key: placeKey(device._id, folderId, fixedProjectId),
                        projectTitle: target.title,
                        refusal: device.updateRequired ? "outdated" : worktreeRefusal,
                        worktreesLeft,
                    };
                }),
            );
        });

/** The place shown: the chosen one while it is there, else the first with several agents, else the first that could take one agent several times, else the first, which says what it lacks. */
export const shownPlace = (places: ReadonlyArray<FanOutPlace>, chosen: string | undefined): FanOutPlace | undefined =>
    places.find(({ key }) => key === chosen) ??
    places.find(({ agents, refusal }) => refusal === undefined && agents.length >= MIN_FAN_OUT) ??
    places.find(({ refusal }) => refusal === undefined) ??
    places[0];
