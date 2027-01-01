import type { DeviceWindowApi } from "./api";

/**
 * Turns something on after the person's yes. The update names the pairing epoch read before the question: the core refuses it if the pairing changed while the dialog
 * was open.
 */
export const confirmThenUpdate = async (device: Pick<DeviceWindowApi, "confirm" | "settingsGet" | "settingsUpdate">, question: string, update: Record<string, unknown>): Promise<void> => {
    const { pairingEpoch } = await device.settingsGet();

    if (await device.confirm(question)) {
        await device.settingsUpdate({ expectPairingEpoch: pairingEpoch, ...update });
    }
};
