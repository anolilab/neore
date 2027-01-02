// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import path from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

import type { PickerState } from "./picker-api";

const html = readFileSync(path.join(import.meta.dirname, "picker.html"), "utf8");

const api = {
    cancel: vi.fn(),
    done: vi.fn(),
    handOver: vi.fn(),
    hover: vi.fn(),
    onChanged: vi.fn<(handler: () => void) => void>(),
    onOutline: vi.fn(),
    pick: vi.fn(),
    remove: vi.fn(),
    save: vi.fn(),
    state: vi.fn<() => Promise<PickerState>>(),
    wheel: vi.fn(),
};

const note = { data: new Uint8Array(1), height: 10, id: "a", note: "Too close", width: 10 };
const card = { data: new Uint8Array(1), height: 10, id: "b", note: "", place: { height: 10, width: 10, x: 0, y: 0 }, width: 10, words: [] };

const handOver = (): HTMLButtonElement => document.querySelector("#hand-over") as HTMLButtonElement;
const escape = (isComposing: boolean): void => {
    document.querySelector("#surface")?.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, isComposing, key: "Escape" }));
};

const open = async (state: PickerState): Promise<void> => {
    api.state.mockResolvedValue(state);
    document.documentElement.innerHTML = html;
    vi.resetModules();
    await import("./picker");
    await vi.waitFor(() => expect(handOver().textContent).not.toBe(""));
};

beforeEach(() => {
    vi.clearAllMocks();
    // No canvas here: the notes' pictures are not what is looked at.
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
    vi.stubGlobal("neorePicker", api);
    vi.stubGlobal("createImageBitmap", async () => {
        return { close: () => {} };
    });
});

describe("the picker's page", () => {
    it("ends pointing at Escape, but not at the one that closes an input method's list", async () => {
        await open({ isSending: false, message: "", notes: [] });

        escape(true);
        expect(api.done).not.toHaveBeenCalled();

        escape(false);
        expect(api.done).toHaveBeenCalledOnce();
    });

    it("hands nothing over while a card is open", async () => {
        await open({ isSending: false, message: "", notes: [note] });
        expect(handOver().disabled).toBe(false);

        api.state.mockResolvedValue({ card, isSending: false, message: "", notes: [note] });
        api.onChanged.mock.calls[0]?.[0]();
        await vi.waitFor(() => expect(handOver().disabled).toBe(true));
    });
});
