import { afterEach, describe, expect, it, vi } from "vitest";

import type { LockedView } from "../channels";
import { LOCKED_RECORDING_MS } from "../channels";

interface FakeElement {
    addEventListener: (event: string, listener: () => void) => void;
    click: () => void;
    hidden: boolean;
    style: Record<string, string>;
    textContent: string;
}

const fakeElement = (hidden: boolean): FakeElement => {
    const element: FakeElement = {
        addEventListener: (_event, listener) => {
            element.click = listener;
        },
        click: () => {},
        hidden,
        style: {},
        textContent: "",
    };

    return element;
};

/** The page with a microphone that works: its elements, its bridge, and what the main process and the system tell it. */
const openPage = async () => {
    const elements = Object.fromEntries(
        ["actions", "cancel", "finish", "hint", "level", "meter", "status", "time", "tip"].map((id) => [id, fakeElement(id === "actions" || id === "time")]),
    );
    const told: { locked: (view: LockedView) => void; stop: () => void; transcribing: () => void } = { locked: () => {}, stop: () => {}, transcribing: () => {} };
    const api = {
        audio: vi.fn(),
        cancel: vi.fn(),
        ended: vi.fn(),
        failed: vi.fn(),
        finish: vi.fn(),
        onLocked: (handler: typeof told.locked) => {
            told.locked = handler;
        },
        onStop: (handler: typeof told.stop) => {
            told.stop = handler;
        },
        onTranscribing: (handler: typeof told.transcribing) => {
            told.transcribing = handler;
        },
    };
    const track = {
        addEventListener: (_event: string, listener: () => void) => {
            track.unplug = listener;
        },
        stop: vi.fn(),
        unplug: () => {},
    };
    const FakeAudioContext = function FakeAudioContext() {
        return { close: async () => {}, createMediaStreamSource: () => node, createScriptProcessor: () => node };
    };
    const node = { addEventListener: () => {}, connect: () => {}, disconnect: () => {} };

    vi.stubGlobal("neoreDictation", api);
    vi.stubGlobal("document", { querySelector: (selector: string) => elements[selector.slice(1)] ?? null });
    vi.stubGlobal("navigator", {
        mediaDevices: {
            getUserMedia: async () => {
                return { getTracks: () => [track] };
            },
        },
    });
    vi.stubGlobal("AudioContext", FakeAudioContext);
    await import("./dictation");
    await vi.advanceTimersByTimeAsync(0);

    return { api, elements, told, track };
};

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetModules();
});

describe("the dictation page", () => {
    it("lets go of the microphone and reports a failure when the audio graph cannot be built", async () => {
        const stop = vi.fn();
        const api = { audio: vi.fn(), ended: vi.fn(), failed: vi.fn(), onLocked: vi.fn(), onStop: vi.fn(), onTranscribing: vi.fn() };

        vi.stubGlobal("neoreDictation", api);
        vi.stubGlobal("document", { querySelector: () => null });
        vi.stubGlobal("navigator", {
            mediaDevices: {
                getUserMedia: async () => {
                    return { getTracks: () => [{ stop }] };
                },
            },
        });
        vi.stubGlobal(
            "AudioContext",
            vi.fn(() => {
                return {
                    close: async () => {},
                    createMediaStreamSource: () => {
                        throw new Error("no graph");
                    },
                };
            }),
        );

        await import("./dictation");

        await vi.waitFor(() => expect(api.failed).toHaveBeenCalledWith("error"));

        expect(stop).toHaveBeenCalledOnce();
    });

    it("shows a locked recording: that it records, for how long, how to stop it, and that its end is near", async () => {
        vi.useFakeTimers();

        const { api, elements, told } = await openPage();

        expect(elements.status?.textContent).toBe("Listening…");
        expect(elements.actions?.hidden).toBe(true);

        told.locked({ shortcut: "Ctrl Shift D", startedAt: Date.now() - 1000 });
        await vi.advanceTimersByTimeAsync(64_000);

        expect(elements.status?.textContent).toContain("Recording");
        expect(elements.time).toMatchObject({ hidden: false, textContent: "1:05 of 10:00" });
        expect(elements.hint?.textContent).toContain("Ctrl Shift D");
        expect(elements.actions?.hidden).toBe(false);
        expect(elements.tip?.hidden).toBe(true);

        elements.finish?.click();
        elements.cancel?.click();
        expect(api.finish).toHaveBeenCalledOnce();
        expect(api.cancel).toHaveBeenCalledOnce();

        await vi.advanceTimersByTimeAsync(LOCKED_RECORDING_MS - 65_000 - 30_000);
        expect(elements.status?.textContent).toContain("less than a minute");
    });

    it("lets go of the microphone at the stop, then says that the text is being made and leaves only Cancel", async () => {
        vi.useFakeTimers();

        const { api, elements, told, track } = await openPage();

        told.locked({ shortcut: "Ctrl Shift D", startedAt: Date.now() });
        told.stop();
        await vi.advanceTimersByTimeAsync(1000);
        expect(track.stop).toHaveBeenCalledOnce();
        expect(api.ended).toHaveBeenCalledOnce();

        told.transcribing();
        await vi.advanceTimersByTimeAsync(1000);
        expect(elements.status?.textContent).toBe("Turning your speech into text…");
        expect([elements.actions?.hidden, elements.finish?.hidden, elements.cancel?.hidden, elements.time?.hidden]).toStrictEqual([false, true, false, true]);
    });

    it("reports a microphone that goes away while it records", async () => {
        vi.useFakeTimers();

        const { api, track } = await openPage();

        track.unplug();
        expect(api.failed).toHaveBeenCalledWith("lost");
    });
});
