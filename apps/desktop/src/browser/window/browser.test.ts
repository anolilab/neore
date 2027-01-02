// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { ControlsView } from "./api";

const html = readFileSync(path.join(import.meta.dirname, "browser.html"), "utf8");

const view: ControlsView = {
    open: true,
    pointing: { isActive: true, isAvailable: true, isHeld: false, isSending: false, isSupported: true, isWaiting: true, message: "", notes: 0 },
    tabs: [],
};
const listeners = { changed: () => {}, dropKeyboard: () => {} };

/** The preload's half: what the page listens to, what it reads, and nothing for the rest. */
const api = new Proxy(
    {
        onChanged: (handler: () => void) => {
            listeners.changed = handler;
        },
        onDropKeyboard: (handler: () => void) => {
            listeners.dropKeyboard = handler;
        },
        view: async () => view,
    },
    { get: (known, name) => Reflect.get(known, name) ?? vi.fn(async () => {}) },
);

const text = (): string => document.querySelector("#pointing-text")?.textContent ?? "";

describe("the panel's controls while a page is pointed at", () => {
    it("say they wait for an agent, and that the keys are held, which is where the keyboard goes when told to drop it", async () => {
        vi.stubGlobal("neoreBrowser", api);
        vi.stubGlobal(
            "ResizeObserver",
            class {
                public observe = vi.fn();
            },
        );
        document.documentElement.innerHTML = html;
        await import("./browser");
        await vi.waitFor(() => expect(text()).toBe("Waiting for the agent…"));

        view.pointing.isWaiting = false;
        listeners.changed();
        await vi.waitFor(() => expect(text()).toBe("Pointing. The page gets no clicks."));

        const address = document.querySelector("#address") as HTMLInputElement;

        address.focus();
        expect(document.activeElement).toBe(address);

        const line = document.querySelector("#keys-held") as HTMLElement;

        // Told before the view that shows the line is read.
        listeners.dropKeyboard();
        expect(document.activeElement).toBe(line);

        view.pointing.isActive = false;
        view.pointing.isHeld = true;
        listeners.changed();
        await vi.waitFor(() => expect(document.querySelector<HTMLElement>("#pointing")?.hidden).toBe(true));
        expect(line.hidden).toBe(false);

        view.pointing.isHeld = false;
        listeners.changed();
        await vi.waitFor(() => expect(line.hidden).toBe(true));
    });
});
