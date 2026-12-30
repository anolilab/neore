"use client";

import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { useMutation } from "@tanstack/react-query";
import type { FC } from "react";

import { useCRPC } from "@/lib/lunora/crpc";

import SwitchOffRow from "./switch-off-row";

/** Shown while the person's API keys may start agents on this computer. */
const DeviceKeyStarts: FC<{ deviceId: string; name: string }> = ({ deviceId, name }) => {
    const { t } = useLingui();
    const crpc = useCRPC();
    const switchOff = useMutation(crpc.devices.functions.switchOffKeyStarts.mutationOptions());

    return (
        <SwitchOffRow
            args={{ deviceId: deviceId as Id<"devices"> }}
            done={t`Off. What an API key already started goes on until you stop it in its chat.`}
            label={t`Turn off starts from API keys on ${name}`}
            switchOff={switchOff}
        >
            <p className="text-muted-foreground text-sm">
                {t`Your API keys can start coding agents on this computer and write to its chats. To turn this on again later, use the Neore app there.`}
            </p>
        </SwitchOffRow>
    );
};

export default DeviceKeyStarts;
