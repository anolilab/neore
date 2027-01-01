"use client";

import { useLingui } from "@lingui/react/macro";
import { Switch } from "@neore/ui/components/switch";
import type { FC } from "react";

import SettingsRow from "@/components/settings/settings-row";
import { setHiding, useHiding } from "@/features/hiding/lib/hiding";
import { useHidingOffered } from "@/features/hiding/lib/use-hiding-offered";

/** Covers private details on this screen while a person shares it. Kept on this device only. */
const HideWhileSharingSetting: FC = () => {
    const { t } = useLingui();
    const isOn = useHiding();

    if (!useHidingOffered()) {
        return null;
    }

    return (
        <SettingsRow
            control={<Switch aria-describedby="hide-while-sharing-description" checked={isOn} id="hide-while-sharing" onCheckedChange={setHiding} />}
            description={t`For a call or a recording: covers your name, email addresses, billing details, keys, codes and share links on this screen. Press a cover to see one for a moment. What you save, send and copy stays the same. It does not cover what is written in chats, pictures or previews. On this device only.`}
            descriptionId="hide-while-sharing-description"
            htmlFor="hide-while-sharing"
            title={t`Hide private details while sharing`}
        />
    );
};

export default HideWhileSharingSetting;
