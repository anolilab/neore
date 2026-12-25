// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ChatFile } from "./chat-files";
import { MessageFiles } from "./message-files";
import { voicePlayer } from "./phone-voice-player";
import type { PlayerStatus } from "./voice-player";

const phone = vi.hoisted(() => {
    return {
        announce: vi.fn<(message: string) => void>(),
        get: vi.fn<(request: { threadId: string; url: string }) => Promise<string | undefined>>(),
        tell: (_status: PlayerStatus) => {},
    };
});

// eslint-disable-next-line no-restricted-syntax -- the phone's files are native modules
vi.mock(import("./file-tools"), () => ({ chatPictures: {}, chatRecordings: { discard: () => {}, get: phone.get } } as never));

// The player's own rules, over a native player that starts at once.
// eslint-disable-next-line no-restricted-syntax -- a native module
vi.mock(import("./phone-voice-player"), async () => {
    const { createVoicePlayer } = await import("./voice-player");

    return {
        voicePlayer: createVoicePlayer({
            create: (_uri, onStatus) => {
                phone.tell = onStatus;

                return {
                    pause: () => onStatus({ currentTime: 3, duration: 65, playing: false }),
                    play: () => onStatus({ currentTime: 0, duration: 65, playing: true }),
                    remove: () => {},
                    seekTo: async () => {},
                };
            },
            onBackground: () => {},
            prepare: async () => {},
            wait: async () => {},
        }),
    };
});

// eslint-disable-next-line no-restricted-syntax -- react-native's primitives cannot load in Node; there is nothing to inject
vi.mock(import("react-native"), () => ({
    AccessibilityInfo: { announceForAccessibility: phone.announce },
    Image: () => null,
    Pressable: ({ accessibilityLabel, children, disabled, onPress }: { accessibilityLabel?: string; children: ReactNode; disabled?: boolean; onPress?: () => void }) => (
        <button aria-label={accessibilityLabel} disabled={disabled} onClick={onPress} type="button">
            {children}
        </button>
    ),
    Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
    View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
} as never));

const note = (signature: string): ChatFile => {
    return { isImage: false, isVoiceNote: true, mediaType: "audio/wav", name: "voice-note.wav", url: `https://api.neore.test/a?sig=${signature}` };
};

const dictation = Symbol("dictation");
const page: { container?: HTMLElement; root?: Root } = {};
const show = (files: ChatFile[]) => act(() => page.root?.render(<MessageFiles files={files} onOpen={async () => "opened"} threadId="t1" />));
const buttons = () => [...page.container?.querySelectorAll("button") ?? []];
const labels = () => buttons().map((button) => button.getAttribute("aria-label"));
const press = async () => {
    await act(async () => buttons()[0]?.click());
};

describe("a voice note in a chat", () => {
    beforeEach(() => {
        vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
        phone.announce.mockReset();
        phone.get.mockReset().mockResolvedValue("file:///played/a.wav");
        page.container = document.createElement("div");
        page.root = createRoot(page.container);
    });

    afterEach(() => {
        act(() => page.root?.unmount());
        voicePlayer.close();
        voicePlayer.allow(dictation);
        vi.unstubAllGlobals();
    });

    it("fetches the recording on the first press only, and shows how far it is", async () => {
        show([note("1")]);

        expect(phone.get).not.toHaveBeenCalled();
        expect(labels()).toStrictEqual(["Play: Voice note"]);

        const [button] = buttons();

        await press();
        act(() => phone.tell({ currentTime: 61, duration: 65, playing: true }));

        expect(phone.get).toHaveBeenCalledWith(expect.objectContaining({ threadId: "t1", url: "https://api.neore.test/a?sig=1" }));
        expect(page.container?.textContent).toContain("1:01 / 1:05");
        expect(labels()).toStrictEqual(["Pause: Voice note"]);
        // The same button throughout, so a screen reader keeps its place.
        expect(buttons()[0]).toBe(button);
    });

    it("plays on while its message is scrolled away, and when the chat is read again with a new signature", async () => {
        show([note("1")]);
        await press();
        show([]);
        show([note("2")]);

        expect(labels()).toStrictEqual(["Pause: Voice note"]);
    });

    it("says aloud that a recording could not be fetched, offers it as a file, and lets Play try again", async () => {
        phone.get.mockResolvedValueOnce(undefined);
        show([note("1")]);
        await press();

        expect(page.container?.textContent).toContain("The voice note could not be played.");
        expect(phone.announce).toHaveBeenCalledWith(expect.stringContaining("The voice note could not be played."));
        expect(labels()).toStrictEqual(["Play: Voice note", "File: voice-note.wav"]);

        // Scrolled away and back: said once, not each time.
        show([]);
        show([note("1")]);

        expect(phone.announce).toHaveBeenCalledTimes(1);

        await press();

        expect(labels()).toStrictEqual(["Pause: Voice note"]);
    });

    it("keeps Play off while the person dictates", async () => {
        show([note("1")]);
        await act(async () => voicePlayer.silence(dictation));

        expect(buttons()[0]?.disabled).toBe(true);

        act(() => voicePlayer.allow(dictation));

        expect(buttons()[0]?.disabled).toBe(false);
    });
});
