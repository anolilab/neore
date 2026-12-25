/** The browser panel's switch. What is shown is what the main process says is set, so a refused change does not look applied. */
import { $, ipcMessage } from "./dom";

export const initBrowser = (): void => {
    const enabled = $("browser-enabled") as HTMLInputElement;
    const stored = { value: false };
    const run = async (action: () => Promise<boolean>): Promise<void> => {
        $("browser-error").textContent = "";

        try {
            stored.value = await action();
        } catch (error) {
            $("browser-error").textContent = ipcMessage(error);
        }

        enabled.checked = stored.value;
    };

    enabled.addEventListener("change", () => {
        run(() => neoreDevice.browserSet(enabled.checked));
    });
    run(() => neoreDevice.browserGet());
};
