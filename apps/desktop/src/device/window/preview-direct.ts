/** The switch for direct connections between the person's computers, for shared previews. Not there in a build that cannot share one. */
import { $, ipcMessage } from "./dom";

export const initPreviewDirect = async (): Promise<void> => {
    const toggle = $<HTMLInputElement>("preview-direct");
    const error = $("preview-direct-error");
    const isOn = await neoreDevice.previewDirectGet();

    if (isOn === null) {
        return;
    }

    toggle.checked = isOn;
    $("preview-direct-section").hidden = false;
    toggle.addEventListener("change", async () => {
        error.textContent = "";

        try {
            await neoreDevice.previewDirectSet(toggle.checked);
        } catch (error_) {
            toggle.checked = !toggle.checked;
            error.textContent = ipcMessage(error_);
        }
    });
};
