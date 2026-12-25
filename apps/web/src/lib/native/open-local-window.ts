/** Opens the desktop app's own window on this computer. Loaded when asked: the device code stays off the first load. */
export const openLocalWindow = async (): Promise<void> => {
    const { openNativeDeviceSettings } = await import("./device-bridge");

    await openNativeDeviceSettings();
};
