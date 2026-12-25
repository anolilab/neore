/** Starting a coding agent on one of the person's computers: the pairs of agent and folder approved there, and the one call that starts one. */
import type { LunoraClient, ReturnOf } from "@lunora/client";
import { api } from "@neore/backend/api";
import type { Id } from "@neore/backend/dataModel";
import type { StartTarget } from "@neore/client-runtime";
import { isDeviceOnline, startTargets } from "@neore/client-runtime";

export type ComputersClient = Pick<LunoraClient, "mutation" | "query">;

export type Computer = ReturnOf<typeof api.devices.functions.listDevices>[number];

/** The computers as they are now: whether one is online is told by its last heartbeat, so the list is read again and again, not followed. */
export const readComputers = async (client: ComputersClient): Promise<Computer[]> => await client.query(api.devices.functions.listDevices, {});

/** One agent, folder and project the person can start. */
export interface StartChoice {
    agentKey: string;
    agentLabel: string;
    deviceId: string;
    folderId: string;
    folderLabel: string;
    key: string;
    project: StartTarget;
}

export interface StartableComputer {
    choices: StartChoice[];
    id: string;
    isOutdated: boolean;
    name: string;
}

/** The online computers an agent is approved on; `hasOnline` tells "none is online" from "none has an approved agent". */
export const startableComputers = (
    computers: ReadonlyArray<Computer>,
    { now, projectId }: { now: number; projectId: string | undefined },
): { computers: StartableComputer[]; hasOnline: boolean } => {
    // The person's own browser is paired like a computer and runs no agent.
    const online = computers.filter((computer) => computer.transport !== "extension" && isDeviceOnline(computer.lastSeenAt, now));

    return {
        computers: online
            .filter((computer) => (computer.acpOffers?.length ?? 0) > 0)
            .map((computer): StartableComputer => {
                // eslint-disable-next-line no-underscore-dangle -- `_id` is the Lunora document id, not a private field
                const deviceId = computer._id;

                return {
                    choices: (computer.acpOffers ?? []).flatMap((offer) =>
                        startTargets(computer, projectId).map((project) => {
                            return { ...offer, deviceId, key: `${deviceId}:${offer.agentKey}:${offer.folderId}:${project.id ?? ""}`, project };
                        }),
                    ),
                    id: deviceId,
                    isOutdated: computer.updateRequired,
                    name: computer.name,
                };
            }),
        hasOnline: online.length > 0,
    };
};

/**
 * Starts the agent and answers its new chat. `clientId` is the start's own id: the same start asked for again (its answer was lost) finds
 * the first one's chat instead of starting a second agent.
 */
export const startAgent = async (client: ComputersClient, choice: StartChoice, clientId: string): Promise<string | undefined> => {
    // `onlineOnly`: a start held for later could run on a reconnect, long after the person gave up on it.
    const { threadId } = await client.mutation(
        api.acp.remote.startHostSession,
        {
            agentKey: choice.agentKey,
            clientId,
            deviceId: choice.deviceId as Id<"devices">,
            folderId: choice.folderId,
            ...choice.project.id !== undefined && { projectId: choice.project.id as Id<"projects"> },
        },
        { onlineOnly: true },
    );

    return threadId;
};
