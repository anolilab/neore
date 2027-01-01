/** The switch for working on with the lid closed (`lid-awake/`). Off until the person switches it on, and never stored. */
import { $, ipcMessage } from "./dom";

const TIME = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });

export const initLidSwitch = (): void => {
    const toggle = $<HTMLInputElement>("lid-awake");
    const state = $("lid-awake-state");
    const error = $("lid-awake-error");
    // While the system is asked (on macOS its password prompt is open), what the app says is not yet the switch.
    let isAsking = false;

    const render = async (): Promise<void> => {
        const view = await neoreDevice.lidAwakeGet();

        if (isAsking) {
            return;
        }

        toggle.checked = view.isOn;
        toggle.disabled = !view.isSupported;

        let text = view.isSupported ? "" : "Not available on this system: Neore cannot make sure a closed laptop sleeps again here.";

        if (view.until !== undefined) {
            const now = view.isHolding ? "Holding the lid now." : "Holds during a run on mains power.";

            text = `${view.error ?? now} Off at ${TIME.format(view.until)}.`;
        }

        state.textContent = text;
    };

    neoreDevice.onLidAwake(async () => await render());

    toggle.addEventListener("change", async () => {
        const isOn = toggle.checked;

        error.textContent = "";
        isAsking = true;
        toggle.disabled = true;

        try {
            await neoreDevice.lidAwakeSet(isOn);
        } catch (error_) {
            error.textContent = ipcMessage(error_);
        } finally {
            isAsking = false;
        }

        await render();
    });

    render();
};
