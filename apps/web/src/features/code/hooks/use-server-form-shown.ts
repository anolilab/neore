import { useEffect, useState } from "react";

import { DEVICE_PAIRED_EVENT } from "@/features/devices/lib/device-events";
import { getNativeDeviceStatus, onNativeDeviceChanged } from "@/lib/native/device-bridge";

/**
 * Whether the Devices settings tab shows its form to add an SSH server: only in the desktop app, on a computer paired with
 * this account. Anywhere else a link to that form lands on a tab without it.
 */
export const useServerFormShown = (devices: ReadonlyArray<{ _id: string }> | undefined): boolean => {
    const [nativeDeviceId, setNativeDeviceId] = useState<string | undefined>(undefined);

    // Once, on each change of the shell, and after the Devices tab pairs this computer (the device relay does the same; a pairing
    // sends no shell change). Only the latest read counts: an older one that answers last must not put back a stale device.
    useEffect(() => {
        let latest = 0;

        const read = (): void => {
            latest += 1;

            const current = latest;

            void getNativeDeviceStatus().then((status) => {
                if (current !== latest) {
                    return undefined;
                }

                setNativeDeviceId(status?.deviceId ?? undefined);

                return undefined;
            });
        };

        const stopShellChanges = onNativeDeviceChanged(read);

        globalThis.addEventListener(DEVICE_PAIRED_EVENT, read);

        return () => {
            stopShellChanges();
            globalThis.removeEventListener(DEVICE_PAIRED_EVENT, read);
        };
    }, []);

    return nativeDeviceId !== undefined && devices?.some((device) => device._id === nativeDeviceId) === true;
};
