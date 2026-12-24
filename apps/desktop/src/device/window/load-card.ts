/** The warnings about this computer's memory, disk and processor in the device window, each of which can be hidden. */
import type { LoadWarnings } from "../load";
import { $, element } from "./dom";

const TEXT: Record<keyof LoadWarnings, string> = {
    highCpu: "The processor has been very busy for a while. Agent runs may be slow.",
    lowDisk: "This computer is low on disk space. Agent runs may fail when they write files.",
    lowMemory: "This computer is low on memory. Agent runs may be slow or stop.",
};

const HIDDEN_KEY = "neore.hidden-load-warnings";
const REFRESH_MS = 30_000;

const readHidden = (): string[] => {
    try {
        // eslint-disable-next-line n/no-unsupported-features/node-builtins -- the window's own storage, not Node's
        const stored: unknown = JSON.parse(localStorage.getItem(HIDDEN_KEY) ?? "[]");

        return Array.isArray(stored) ? stored.filter((kind): kind is string => typeof kind === "string") : [];
    } catch {
        return [];
    }
};

export const initLoadCard = (): void => {
    const card = $("load-warnings");
    // Kept here too, so "Hide" works in a window whose storage cannot be written.
    const hidden = new Set(readHidden());
    let shown = "/0";

    const save = (): void => {
        try {
            // eslint-disable-next-line n/no-unsupported-features/node-builtins -- the window's own storage, not Node's
            localStorage.setItem(HIDDEN_KEY, JSON.stringify([...hidden]));
        } catch {
            // Storage is off: the choice lasts until the window closes.
        }
    };

    const render = async (): Promise<void> => {
        const warnings = await globalThis.neoreDevice.loadWarnings();
        const raised = (Object.keys(TEXT) as (keyof LoadWarnings)[]).filter((kind) => warnings[kind]);
        const visible = raised.filter((kind) => !hidden.has(kind));
        const held = raised.length - visible.length;
        const drawn = `${visible.join(",")}/${String(held)}`;

        // Redrawn only when the set changes, so nothing is announced twice and focus is not lost.
        if (drawn === shown) {
            return;
        }

        shown = drawn;
        card.hidden = raised.length === 0;
        card.replaceChildren(
            ...visible.map((kind) => {
                const row = element("div", undefined, "row");
                const hide = element("button", "Hide");

                hide.type = "button";
                hide.setAttribute("aria-label", `Hide: ${TEXT[kind]}`);
                hide.addEventListener("click", () => {
                    hidden.add(kind);

                    save();
                    render();
                });
                row.append(element("p", TEXT[kind], "warning"), hide);

                return row;
            }),
        );

        if (held > 0) {
            const restore = element("button", "Show hidden warnings");

            restore.type = "button";
            restore.addEventListener("click", () => {
                hidden.clear();
                save();
                render();
            });
            card.append(restore);
        }
    };

    render();
    setInterval(render, REFRESH_MS);
};
