/** The switch for the week of figures this computer keeps of what the coding agents used (`device/usage/`). */
import { $, ipcMessage } from "./dom";

export const initUsageSwitch = async (): Promise<void> => {
    const toggle = $<HTMLInputElement>("usage-measuring");
    const error = $("usage-measuring-error");

    toggle.checked = await neoreDevice.usageMeasuringGet();
    toggle.disabled = false;
    toggle.addEventListener("change", async () => {
        const isOn = toggle.checked;

        error.textContent = "";
        // One change at a time: a late failure must not turn back a newer choice.
        toggle.disabled = true;

        try {
            await neoreDevice.usageMeasuringSet(isOn);
        } catch (error_) {
            toggle.checked = !isOn;
            error.textContent = ipcMessage(error_);
        } finally {
            toggle.disabled = false;
        }
    });
};
