import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import type { FC } from "react";

import { openLocalWindow } from "@/lib/native/open-local-window";

import { useIsThisComputer } from "../lib/use-this-computer";

/**
 * The button to the device settings, for a step only that computer's own window can do (its switch for sign-in from other devices, a login finished in
 * the agent's terminal). Shown only in the desktop app on that very computer; from anywhere else the sentence beside it says where to go.
 */
const OpenDeviceSettings: FC<{ deviceId: string }> = ({ deviceId }) => {
    const { t } = useLingui();
    const here = useIsThisComputer(deviceId);

    if (!here) {
        return null;
    }

    return (
        <Button
            onClick={() => {
                openLocalWindow().catch(() => undefined);
            }}
            size="sm"
            variant="outline"
        >
            {t`Open device settings`}
        </Button>
    );
};

export default OpenDeviceSettings;
