"use client";

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { Button } from "@neore/ui/components/button";
import { useMutation } from "@tanstack/react-query";
import type { FC } from "react";
import { toast } from "sonner";

import { useCRPC } from "@/lib/lunora/crpc";

/** Shown while the person's API keys may start agents on this computer. Off can be chosen here; on only in the computer's own window. */
const DeviceKeyStarts: FC<{ deviceId: string; name: string }> = ({ deviceId, name }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const switchOff = useMutation(crpc.devices.functions.switchOffKeyStarts.mutationOptions());

    return (
        <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-muted-foreground text-sm">
                {t`Your API keys can start coding agents on this computer and write to its chats. To turn this on again later, use the Neore app there.`}
            </p>
            <Button
                aria-label={t`Turn off starts from API keys on ${name}`}
                disabled={switchOff.isPending}
                onClick={() => {
                    switchOff.mutate(
                        { deviceId: deviceId as Id<"devices"> },
                        {
                            onError: () => {
                                toast.error(t`Could not turn it off. Try again.`);
                            },
                            onSuccess: () => {
                                toast.success(t`Off. What an API key already started goes on until you stop it in its chat.`);
                            },
                        },
                    );
                }}
                size="sm"
                variant="outline"
            >
                {t`Turn off`}
            </Button>
        </div>
    );
};

export default DeviceKeyStarts;
