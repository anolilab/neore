"use client";

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { useMutation } from "@tanstack/react-query";
import type { FC } from "react";

import { useCRPC } from "@/lib/lunora/crpc";

import SwitchOffRow from "./switch-off-row";

interface UnattendedOffer {
    agentKey: string;
    agentLabel: string;
    folderId: string;
    folderLabel: string;
    /** A webhook may start it too. */
    unattendedOthers?: boolean;
}

/** The agents that the person's tasks, and their webhooks where that is on too, may start on this computer while they are away. */
const DeviceUnattended: FC<{ deviceId: string; name: string; offers: ReadonlyArray<UnattendedOffer> }> = ({ deviceId, name, offers }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const switchOff = useMutation(crpc.devices.functions.switchOffUnattended.mutationOptions());

    return (
        <div className="space-y-2">
            <p className="text-muted-foreground text-sm">
                {t`Your tasks can start these agents on this computer while you are away. To turn one on again later, use the Neore app there.`}
            </p>
            <ul aria-label={t`Agents that may be started without you on ${name}`} className="space-y-2">
                {offers.map(({ agentKey, agentLabel, folderId, folderLabel, unattendedOthers }) => (
                    <li className="space-y-1" key={`${agentKey}:${folderId}`}>
                        <SwitchOffRow
                            args={{ agentKey, deviceId: deviceId as Id<"devices">, folderId }}
                            done={t`Off. A run that is already at work goes on until you stop it in its chat.`}
                            label={t`Turn off starts of ${agentLabel} without you in ${folderLabel} on ${name}`}
                            switchOff={switchOff}
                        >
                            <span className="min-w-0 text-sm break-words">
                                {agentLabel} · {folderLabel}
                            </span>
                        </SwitchOffRow>
                        {unattendedOthers === true && (
                            <SwitchOffRow
                                args={{ agentKey, deviceId: deviceId as Id<"devices">, folderId, onlyOthers: true }}
                                done={t`Off for webhooks. A run that is already at work goes on until you stop it in its chat.`}
                                label={t`Turn off starts of ${agentLabel} by webhooks in ${folderLabel} on ${name}`}
                                switchOff={switchOff}
                            >
                                <span className="text-muted-foreground min-w-0 pl-3 text-xs break-words">
                                    {t`“Also by webhooks, with text others wrote” is on`}
                                </span>
                            </SwitchOffRow>
                        )}
                    </li>
                ))}
            </ul>
        </div>
    );
};

export default DeviceUnattended;
