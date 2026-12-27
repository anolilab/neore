// @vitest-environment jsdom

/** A voice take can be thrown away, and a microphone button that cannot start says why. */
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";

import ComposerVoiceInput from "./composer-voice-input";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                t: (strings: TemplateStringsArray | { message: string }, ...values: unknown[]) =>
                    "message" in strings ? strings.message : String.raw({ raw: strings }, ...values),
            };
        },
    };
});

// The unit-test transform does not compile Lingui macros: a descriptor carries its English source.
vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray, ...values: unknown[]) => {
            const text = String.raw({ raw: strings }, ...values);

            return { id: text, message: text };
        },
    };
});

const scribe = vi.hoisted(() => {
    return {
        fetchScribeToken: vi.fn(),
        SCRIBE_CONNECTION_FAILED: "Connection to the transcription service failed",
        SCRIBE_CONNECTION_LOST: "Connection to the transcription service was lost",
        startScribeSession: vi.fn(),
    };
});

vi.mock("./dictation/elevenlabs-scribe", () => scribe);
vi.mock("sonner", () => {
    return { toast: { error: vi.fn() } };
});

/** The browser's recognition, driven by the test: the one the last take made. */
const recognition: {
    current: { abort: ReturnType<typeof vi.fn>; onend: (() => void) | null; onresult: ((event: unknown) => void) | null } | undefined;
} = { current: undefined };

/** Called with `new`. */
function createRecognition() {
    const made = {
        abort: vi.fn(() => made.onend?.()),
        addEventListener: vi.fn(),
        onend: null as (() => void) | null,
        onresult: null as ((event: unknown) => void) | null,
        start: vi.fn(),
        stop: vi.fn(() => made.onend?.()),
    };

    recognition.current = made;

    return made;
}

const hear = (transcript: string, isFinal: boolean) =>
    act(() => recognition.current?.onresult?.({ resultIndex: 0, results: [{ 0: { transcript }, isFinal }] }));

/** Called with `new`. */
function createAudioContext() {
    return { close: async () => {} };
}

const ANY_TEXT = /./;

const composerText = () => useChatUIStore.getState().composerText;
const button = (name: string) => screen.getByRole("button", { name });

const startTake = async () => {
    await userEvent.click(button("Voice input"));
    await screen.findByRole("button", { name: "Stop listening" });
};

/** A browser whose realtime engine can run too, so the take waits for a token. */
const stubRealtime = () => {
    vi.stubGlobal("AudioWorkletNode", vi.fn());
    vi.stubGlobal("WebSocket", vi.fn());
    vi.stubGlobal("AudioContext", createAudioContext);
    Object.defineProperty(navigator, "mediaDevices", { configurable: true, value: { getUserMedia: vi.fn() } });
};

describe("ComposerVoiceInput", () => {
    beforeEach(() => {
        scribe.fetchScribeToken.mockReset();
        scribe.startScribeSession.mockReset();
        vi.stubGlobal("SpeechRecognition", createRecognition);
        act(() => useChatUIStore.getState().setComposerText("Dear team,"));
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        delete (navigator as { mediaDevices?: unknown }).mediaDevices;
        delete (navigator as { permissions?: unknown }).permissions;
        act(() => useChatUIStore.getState().setComposerText(""));
    });

    it("cancels a take: the transcript goes, the text from before stays, and a late result adds nothing", async () => {
        render(<ComposerVoiceInput />);
        await startTake();
        hear("please ignore", true);
        hear("this", false);
        expect(composerText()).toContain("please ignore");

        await userEvent.click(button("Cancel voice input"));

        expect(recognition.current?.abort).toHaveBeenCalledOnce();
        expect(composerText()).toBe("Dear team,");
        expect(button("Voice input").matches(":focus")).toBe(true);

        hear("late words", true);
        expect(composerText()).toBe("Dear team,");
    });

    it("keeps text typed around the transcript when the take is cancelled", async () => {
        render(<ComposerVoiceInput />);
        await startTake();
        hear("spoken", true);
        act(() => useChatUIStore.getState().setComposerText(`${composerText()} and typed`));

        await userEvent.click(button("Cancel voice input"));

        expect(composerText()).toBe("Dear team, and typed");
    });

    it("takes out the words still standing as they were heard when the transcript was edited, and says it cancelled", async () => {
        render(<ComposerVoiceInput />);
        await startTake();
        hear("first part", true);
        hear("second part", true);
        act(() => useChatUIStore.getState().setComposerText("Dear team, first part, my own words, second part"));

        await userEvent.click(button("Cancel voice input"));

        expect(composerText()).toBe("Dear team, , my own words,");
        expect(screen.getByText("Voice input cancelled")).toBeTruthy();
    });

    it("keeps the transcript on Stop", async () => {
        render(<ComposerVoiceInput />);
        await startTake();
        hear("keep me", false);

        await userEvent.click(button("Stop listening"));

        await screen.findByRole("button", { name: "Voice input" });
        expect(composerText()).toContain("keep me");
        expect(screen.queryByRole("button", { name: "Cancel voice input" })).toBeNull();
    });

    it("gives up a take cancelled while the microphone is still being asked for, and lets a new one start", async () => {
        stubRealtime();

        const cancel = vi.fn();
        let open: (session: { cancel: () => void; stop: () => Promise<void> }) => void = () => {};

        scribe.fetchScribeToken.mockResolvedValue("token");
        scribe.startScribeSession.mockReturnValueOnce(
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- not in the compiler's `lib` yet
            new Promise((resolve) => {
                open = resolve;
            }),
        );
        render(<ComposerVoiceInput />);

        await userEvent.click(button("Voice input"));
        await waitFor(() => expect(scribe.startScribeSession).toHaveBeenCalledOnce());
        await userEvent.click(button("Cancel voice input"));
        expect(button("Voice input")).toBeTruthy();

        await act(async () => open({ cancel, stop: async () => {} }));
        expect(cancel).toHaveBeenCalledOnce();
        expect(button("Voice input")).toBeTruthy();

        scribe.startScribeSession.mockResolvedValueOnce({ cancel: vi.fn(), stop: async () => {} });
        await startTake();
        expect(scribe.startScribeSession).toHaveBeenCalledTimes(2);
    });

    it("tells a lost connection in the reader's words, and a text of the server as it came", async () => {
        stubRealtime();

        let callbacks: { onError: (message: string) => void } | undefined;

        scribe.fetchScribeToken.mockResolvedValue("token");
        scribe.startScribeSession.mockImplementation(async (options: { callbacks: { onError: (message: string) => void } }) => {
            callbacks = options.callbacks;

            return { cancel: vi.fn(), stop: async () => {} };
        });
        render(<ComposerVoiceInput />);
        await userEvent.click(button("Voice input"));
        await waitFor(() => expect(scribe.startScribeSession).toHaveBeenCalledOnce());

        act(() => callbacks?.onError(scribe.SCRIBE_CONNECTION_LOST));
        expect(vi.mocked(toast.error)).toHaveBeenLastCalledWith("Speech recognition error: Connection to the transcription service was lost");

        act(() => callbacks?.onError("quota_exceeded"));
        expect(vi.mocked(toast.error)).toHaveBeenLastCalledWith("Speech recognition error: quota_exceeded");
    });

    it("adds the words to what is in the box now: text typed before and after them while dictating stays", async () => {
        render(<ComposerVoiceInput />);
        await startTake();
        hear("first", true);
        act(() => useChatUIStore.getState().setComposerText(`Intro. ${composerText()} and more typed`));
        hear("second", true);

        expect(composerText()).toBe("Intro. Dear team, first second and more typed");

        // The person emptied the box and wrote something else: the next words follow it, and nothing typed is lost.
        act(() => useChatUIStore.getState().setComposerText("Something else"));
        hear("third", true);

        expect(composerText()).toBe("Something else third");
    });

    it("lets a take go when the chat changes: the microphone stops and nothing reaches the next chat's draft", async () => {
        const view = render(<ComposerVoiceInput threadId="chat-a" />);

        await startTake();
        hear("for chat a", true);
        expect(composerText()).toBe("Dear team, for chat a");

        const spoken = recognition.current;

        view.rerender(<ComposerVoiceInput threadId="chat-b" />);
        act(() => useChatUIStore.getState().setComposerText("chat b draft"));

        expect(spoken?.abort).toHaveBeenCalledOnce();

        act(() => spoken?.onresult?.({ resultIndex: 0, results: [{ 0: { transcript: "late words" }, isFinal: true }] }));
        expect(composerText()).toBe("chat b draft");
        expect(button("Voice input")).toBeTruthy();
    });

    it("releases a microphone that was still being asked for when the composer goes", async () => {
        stubRealtime();

        const cancel = vi.fn();
        let open: (session: { cancel: () => void; stop: () => Promise<void> }) => void = () => {};

        scribe.fetchScribeToken.mockResolvedValue("token");
        scribe.startScribeSession.mockReturnValueOnce(
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- not in the compiler's `lib` yet
            new Promise((resolve) => {
                open = resolve;
            }),
        );

        const view = render(<ComposerVoiceInput />);

        await userEvent.click(button("Voice input"));
        await waitFor(() => expect(scribe.startScribeSession).toHaveBeenCalledOnce());
        view.unmount();

        await act(async () => open({ cancel, stop: async () => {} }));
        expect(cancel).toHaveBeenCalledOnce();
    });

    describe("a button that cannot start", () => {
        /** The reason the button gives, once it has refused a click and the keyboard shortcut. */
        const refusal = async (): Promise<string | undefined> => {
            const microphone = button("Voice input");

            await userEvent.click(microphone);
            act(() => {
                globalThis.dispatchEvent(new CustomEvent("audioRecordToggle"));
            });

            const isRefused = microphone.getAttribute("aria-disabled") === "true" && screen.queryByRole("button", { name: "Stop listening" }) === null;
            const reason = screen.getAllByText(ANY_TEXT).find(({ id }) => id !== "" && id === microphone.getAttribute("aria-describedby"));

            return isRefused ? (reason?.textContent ?? undefined) : undefined;
        };

        it("names a browser without voice input", async () => {
            vi.stubGlobal("SpeechRecognition", undefined);
            render(<ComposerVoiceInput />);
            await expect(refusal()).resolves.toBe("This browser does not support voice input.");
        });

        it("names a locked message box", async () => {
            render(<ComposerVoiceInput disabled />);
            await expect(refusal()).resolves.toBe("Voice input is off while the message box is locked.");
        });

        it("names a refused microphone, until the person allows it", async () => {
            const permission = Object.assign(new EventTarget(), { state: "denied" });

            Object.defineProperty(navigator, "permissions", { configurable: true, value: { query: async () => permission } });
            render(<ComposerVoiceInput />);

            const reason = "Microphone access is blocked. Allow it in your browser settings to use voice input.";

            await screen.findByText(reason);
            await expect(refusal()).resolves.toBe(reason);

            act(() => {
                permission.state = "granted";
                permission.dispatchEvent(new Event("change"));
            });
            await startTake();
        });
    });
});
