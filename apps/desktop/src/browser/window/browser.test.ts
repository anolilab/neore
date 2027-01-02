// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { ControlsView } from "./api";

const html = readFileSync(path.join(import.meta.dirname, "browser.html"), "utf8");

const view: ControlsView = {
    open: true,
    pointing: { isActive: true, isAvailable: true, isSending: false, isSupported: true, isWaiting: true, message: "", notes: 0 },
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
    { get: (known, name) => (name in known ? known[name as keyof typeof known] : vi.fn(async () => {})) },
);

const text = (): string => document.querySelector("#pointing-text")?.textContent ?? "";

describe("the panel's controls while a page is pointed at", () => {
    it("say they wait for an agent until there is a session, and drop the keyboard when told to", async () => {
        vi.stubGlobal("neoreBrowser", api);
        vi.stubGlobal(
            "ResizeObserver",
            class {
                observe = vi.fn();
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

        listeners.dropKeyboard();
        expect(document.activeElement).toBe(document.body);
    });
});
