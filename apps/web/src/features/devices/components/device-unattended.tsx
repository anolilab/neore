"use client";

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { Button } from "@neore/ui/components/button";
import { useMutation } from "@tanstack/react-query";
import type { FC } from "react";
import { toast } from "sonner";

import { useCRPC } from "@/lib/lunora/crpc";

interface UnattendedOffer {
    agentKey: string;
    agentLabel: string;
    folderId: string;
    folderLabel: string;
}

/** The agents that the person's tasks may start on this computer while they are away. Off can be chosen here; on only in the computer's own window. */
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
                {offers.map(({ agentKey, agentLabel, folderId, folderLabel }) => (
                    <li className="flex flex-wrap items-center justify-between gap-2" key={`${agentKey}:${folderId}`}>
                        <span className="min-w-0 text-sm break-words">
                            {agentLabel} · {folderLabel}
                        </span>
                        <Button
                            aria-label={t`Turn off starts of ${agentLabel} without you in ${folderLabel} on ${name}`}
                            disabled={switchOff.isPending}
                            onClick={() => {
                                switchOff.mutate(
                                    { agentKey, deviceId: deviceId as Id<"devices">, folderId },
                                    {
                                        onError: () => {
                                            toast.error(t`Could not turn it off. Try again.`);
                                        },
                                        onSuccess: () => {
                                            toast.success(t`Off. A run that is already at work goes on until you stop it in its chat.`);
                                        },
                                    },
                                );
                            }}
                            size="sm"
                            variant="outline"
                        >
                            {t`Turn off`}
                        </Button>
                    </li>
                ))}
            </ul>
        </div>
    );
};

export default DeviceUnattended;
