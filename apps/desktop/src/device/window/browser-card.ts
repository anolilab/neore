/** The browser panel's switch, its profiles, and copying a login into one. What is shown is what the main process says is set. */
import type { RecordingInfo } from "../../browser/recording/store";
import { $, element, ipcMessage } from "./dom";

const fill = (select: HTMLSelectElement, options: ReadonlyArray<{ id: string; label: string }>): void => {
    const { value } = select;

    select.replaceChildren(...options.map(({ id, label }) => new Option(label, id)));

    // The person's choice stays when the list is read again.
    if (options.some(({ id }) => id === value)) {
        // eslint-disable-next-line no-param-reassign -- the control is what this fills
        select.value = value;
    }
};

/** The recordings, with what plays and deletes each. */
const initRecordings = (onShown: () => void): (() => Promise<void>) => {
    const record = $("browser-record") as HTMLInputElement;
    const status = $("browser-recordings-status");
    const list = $("browser-recordings");

    const attempt = async (action: () => Promise<void>): Promise<void> => {
        status.textContent = "";

        try {
            await action();
        } catch (error) {
            status.textContent = ipcMessage(error);
        }
    };

    const button = (text: string, label: string, onClick: () => Promise<void>): HTMLElement => {
        const control = element("button", text);

        control.type = "button";
        control.setAttribute("aria-label", label);
        control.addEventListener("click", () => attempt(onClick));

        return control;
    };

    const row = ({ agent, at, id, moments }: RecordingInfo): HTMLElement => {
        const when = new Date(at).toLocaleString();
        const item = element("li");

        item.append(
            element("span", `${agent}, ${when}, ${moments === 1 ? "1 picture" : `${String(moments)} pictures`}`),
            button("Watch", `Watch the recording of ${agent}, ${when}`, () => neoreDevice.browserRecordingsOpen(id)),
            button("Delete", `Delete the recording of ${agent}, ${when}`, async () => {
                await neoreDevice.browserRecordingsDelete(id);
                status.textContent = "The recording was deleted.";
                // The button that had the focus is gone with its row.
                record.focus();
            }),
        );

        return item;
    };

    const show = async (): Promise<void> => {
        const { enabled, recordings } = await neoreDevice.browserRecordings();

        record.checked = enabled;
        onShown();
        list.replaceChildren(...recordings.map((recording) => row(recording)));
    };

    record.addEventListener("change", () =>
        attempt(async () => {
            await neoreDevice.browserRecordingsSet(record.checked);
            await show();
        }),
    );
    neoreDevice.onBrowserRecordings(() => {
        attempt(show);
    });

    return show;
};

/** `onShown` runs when the switches of the panel are drawn again. */
export const initBrowser = (onShown: () => void): void => {
    const enabled = $("browser-enabled") as HTMLInputElement;
    const source = $("browser-import-source") as HTMLSelectElement;
    const target = $("browser-import-profile") as HTMLSelectElement;
    const site = $("browser-import-site") as HTMLInputElement;
    const submit = $("browser-import-submit") as HTMLButtonElement;
    const status = $("browser-import-status");
    const stored = { value: false };
    const showRecordings = initRecordings(onShown);

    const showProfiles = async (): Promise<void> => {
        const [profiles, sources] = await Promise.all([neoreDevice.browserProfiles(), neoreDevice.browserImportSources()]);

        $("browser-profiles").replaceChildren(
            ...profiles.map(({ id, label }) => {
                const item = element("li");
                const clear = element("button", "Sign out and clear…");

                clear.type = "button";
                clear.setAttribute("aria-label", `Sign out and clear the profile ${label}`);
                clear.addEventListener("click", async () => {
                    try {
                        if (await neoreDevice.browserClearProfile(id)) {
                            status.textContent = `${label}: cleared.`;
                        }
                    } catch (error) {
                        $("browser-error").textContent = ipcMessage(error);
                    }
                });
                item.append(element("span", label), clear);

                return item;
            }),
        );
        fill(source, sources);
        fill(target, profiles);
        submit.disabled = sources.length === 0;

        if (sources.length === 0) {
            status.textContent = "No other browser was found on this computer.";
        }
    };

    const run = async (action: () => Promise<boolean>): Promise<void> => {
        $("browser-error").textContent = "";

        try {
            stored.value = await action();

            if (stored.value) {
                await showProfiles();
                await showRecordings();
            }
        } catch (error) {
            $("browser-error").textContent = ipcMessage(error);
        }

        enabled.checked = stored.value;
        $("browser-more").hidden = !stored.value;
        onShown();
    };

    enabled.addEventListener("change", () => {
        run(() => neoreDevice.browserSet(enabled.checked));
    });
    $("browser-import").addEventListener("submit", async (event) => {
        event.preventDefault();
        submit.disabled = true;
        status.textContent = "Waiting for your answer…";

        try {
            const result = await neoreDevice.browserImport({ profile: target.value, site: site.value, sourceId: source.value });

            status.textContent = result === null ? "Nothing was copied." : `Copied the login for ${result.site}. Reload its page in the browser panel.`;
        } catch (error) {
            status.textContent = ipcMessage(error);
        } finally {
            submit.disabled = false;
        }
    });
    run(() => neoreDevice.browserGet());
};
