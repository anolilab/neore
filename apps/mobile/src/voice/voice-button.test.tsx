// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { clockOf } from "./clock";
import type { Dictation } from "./use-dictation";
import { VoiceBar, VoiceButton } from "./voice-button";
import type { VoiceProgress } from "./voice-input";

const phone = vi.hoisted(() => {
    return { announced: [] as string[], awake: 0 };
});

// eslint-disable-next-line no-restricted-syntax -- react-native cannot load in Node
vi.mock(import("react-native"), () => ({
    AccessibilityInfo: {
        announceForAccessibility: (message: string) => {
            phone.announced.push(message);
        },
    },
    Platform: { OS: "ios" },
    Pressable: ({ accessibilityLabel, children, disabled, onPress, onPressIn }: { accessibilityLabel?: string; children: ReactNode; disabled?: boolean; onPress?: () => void; onPressIn?: () => void }) => (
            <button aria-label={accessibilityLabel} disabled={disabled} onClick={onPress ?? onPressIn} type="button">{children}</button>
    ),
    Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
    View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
} as never));

// eslint-disable-next-line no-restricted-syntax -- native module
vi.mock(import("expo-keep-awake"), async () => {
    const { useEffect } = await import("react");

    return {
        useKeepAwake: () => {
            useEffect(() => {
                phone.awake += 1;

                return () => {
                    phone.awake -= 1;
                };
            }, []);
        },
    } as never;
});

const mounted: { container: HTMLElement; root?: Root } = { container: document.createElement("div") };
const progress = { current: { isPaused: false, limitSeconds: 600, seconds: 0 } as VoiceProgress };
const readProgress = () => progress.current;

const voiceOf = (parts: Partial<Dictation>): Dictation => {
    return {
        discard: vi.fn(async () => {}),
        error: undefined,
        finish: vi.fn(async () => {}),
        isHandsFree: false,
        phase: "idle",
        progress: readProgress,
        release: async () => {},
        retry: vi.fn(async () => {}),
        start: async () => {},
        willGoOnAway: true,
        ...parts,
    };
};

const show = (voice: Dictation) => {
    act(() => mounted.root?.render(<VoiceBar voice={voice} />));
};

const labels = (): (string | null)[] => [...mounted.container.querySelectorAll("button")].map((button) => button.textContent);

const press = (label: string) => {
    act(() => [...mounted.container.querySelectorAll("button")].find((button) => button.textContent === label)?.click());
};

describe(VoiceBar, () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
        phone.announced = [];
        progress.current = { isPaused: false, limitSeconds: 600, seconds: 0 };
        mounted.container = document.createElement("div");
        mounted.root = createRoot(mounted.container);
    });

    afterEach(() => {
        act(() => mounted.root?.unmount());
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    it("shows the time of a hands-free recording, keeps the screen on, and ends or drops it", () => {
        const voice = voiceOf({ isHandsFree: true, phase: "recording" });

        show(voice);
        progress.current = { ...progress.current, seconds: 75 };
        act(() => {
            vi.advanceTimersByTime(600);
        });

        expect(mounted.container.textContent).toContain("1:15 / 10:00");
        expect(labels()).toStrictEqual(["Discard", "Done"]);
        expect(phone.awake).toBe(1);

        press("Done");

        expect(voice.finish).toHaveBeenCalledOnce();

        press("Discard");

        expect(voice.discard).toHaveBeenCalledOnce();
        expect(phone.announced.at(-1)).toBe("Recording discarded.");

        show(voiceOf({}));

        expect(mounted.container.textContent).toBe("");
        expect(phone.awake).toBe(0);
    });

    it("offers Discard but no Done while the button is held, and says once that the time is nearly up", () => {
        progress.current = { ...progress.current, seconds: 589 };
        show(voiceOf({ phase: "recording" }));

        expect(labels()).toStrictEqual(["Discard"]);

        for (const seconds of [590, 591, 592]) {
            progress.current = { ...progress.current, seconds };
            act(() => {
                vi.advanceTimersByTime(500);
            });
        }

        expect(phone.announced.filter((message) => message === "Seconds left: 10")).toHaveLength(1);
    });

    it("says that the system paused the recording", () => {
        progress.current = { ...progress.current, isPaused: true };
        show(voiceOf({ isHandsFree: true, phase: "recording" }));

        expect(mounted.container.textContent).toContain("Paused.");
    });

    it("offers a recording that failed to be sent again or dropped", () => {
        const voice = voiceOf({ error: "It is still on this phone.", phase: "failed" });

        show(voice);

        expect(mounted.container.textContent).toContain("It is still on this phone.");
        expect(labels()).toStrictEqual(["Discard", "Try again"]);

        press("Try again");

        expect(voice.retry).toHaveBeenCalledOnce();
    });

    it("can end a running recording while writing is off, but not start one", () => {
        const button = (phase: Dictation["phase"]) => {
            act(() => mounted.root?.render(<VoiceButton disabledReason="Offline" isDisabled voice={voiceOf({ phase })} />));

            return mounted.container.querySelector("button")?.disabled;
        };

        expect(button("idle")).toBe(true);
        expect(button("recording")).toBe(false);
        expect(button("failed")).toBe(true);
    });
});

describe(clockOf, () => {
    it.each([[0, "0:00"], [9, "0:09"], [75, "1:15"], [600, "10:00"]])("writes %i seconds as %s", (seconds, clock) => {
        expect(clockOf(seconds)).toBe(clock);
    });
});
