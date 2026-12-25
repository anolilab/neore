import { useEffect, useState } from "react";

import { hasNativeCapability } from "@/lib/native/bridge";

import { DEVICE_PAIRED_EVENT } from "./device-events";

/**
 * Whether the desktop shell this page runs in is the paired computer `deviceId`: only then can the page open that computer's own device window.
 * From a browser, or from a shell on another computer, it is false, so a pointer to that window is never a button that does nothing.
 * The device code is loaded when asked (`device-bridge`), so it stays off the first load.
 */
export const useIsThisComputer = (deviceId: string): boolean => {
    const [here, setHere] = useState(false);

    useEffect(() => {
        if (!hasNativeCapability("device")) {
            return undefined;
        }

        let current = true;
        const read = async (): Promise<void> => {
            const { getNativeDeviceStatus } = await import("@/lib/native/device-bridge");
            const status = await getNativeDeviceStatus();

            if (current) {
                setHere(status?.deviceId === deviceId);
            }
        };

        const readAgain = (): void => {
            read().catch(() => undefined);
        };

        readAgain();
        // A pairing made in this tab sends no shell change, so the Devices tab says so (as `useServerFormShown` listens too).
        globalThis.addEventListener(DEVICE_PAIRED_EVENT, readAgain);

        return () => {
            current = false;
            globalThis.removeEventListener(DEVICE_PAIRED_EVENT, readAgain);
        };
    }, [deviceId]);

    return here;
};
