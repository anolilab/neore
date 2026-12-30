/** The switch for the week of figures this computer keeps of what the coding agents used (`device/usage/`). */
import { $, ipcMessage } from "./dom";

export const initUsageSwitch = async (): Promise<void> => {
    const toggle = $<HTMLInputElement>("usage-measuring");
    const error = $("usage-measuring-error");

    toggle.checked = await neoreDevice.usageMeasuringGet();
    toggle.disabled = false;
    toggle.addEventListener("change", async () => {
        error.textContent = "";

        try {
            await neoreDevice.usageMeasuringSet(toggle.checked);
        } catch (error_) {
            toggle.checked = !toggle.checked;
            error.textContent = ipcMessage(error_);
        }
    });
};
