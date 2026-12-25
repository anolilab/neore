import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { settleQuietly } from "@/offline/quietly";

import { voicePlayer } from "./phone-voice-player";
import type { PlayerStatus } from "./voice-player";

const phone = vi.hoisted(() => {
    return {
        background: { emit: (_state: string) => {}, remove: vi.fn<() => void>() },
        mode: vi.fn<(mode: { allowsRecording: boolean; playsInSilentMode: boolean }) => Promise<void>>(async () => {}),
        player: { addListener: vi.fn<(event: string, listener: (status: PlayerStatus) => void) => void>(), pause: vi.fn<() => void>(), play: vi.fn<() => void>(), release: vi.fn<() => void>(), remove: vi.fn<() => void>() },
    };
});

// eslint-disable-next-line no-restricted-syntax -- a native module
vi.mock(import("expo-audio"), () => ({ createAudioPlayer: () => phone.player, setAudioModeAsync: phone.mode } as never));

// eslint-disable-next-line no-restricted-syntax -- react-native cannot load in Node
vi.mock(import("react-native"), () => ({
    AppState: {
        addEventListener: (_event: string, listener: (state: string) => void) => {
            phone.background.emit = listener;

            return phone.background;
        },
    },
} as never));

const play = async () => {
    // Not awaited: it watches for a refused play for some seconds more.
    settleQuietly(voicePlayer.toggle({ key: "a", load: async () => "file:///played/a.wav", threadId: "t1" }));
    await vi.advanceTimersByTimeAsync(0);

    const [event, tell] = phone.player.addListener.mock.lastCall ?? [];

    return { event, tell };
};

describe("voicePlayer on the phone", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        voicePlayer.close();
        vi.clearAllMocks();
        vi.useRealTimers();
    });

    it("is heard with the ringer off, which iOS mutes unless told otherwise", async () => {
        const { event } = await play();

        expect(event).toBe("playbackStatusUpdate");
        expect(phone.mode).toHaveBeenCalledWith({ allowsRecording: false, playsInSilentMode: true });
        expect(phone.mode.mock.invocationCallOrder[0]).toBeLessThan(phone.player.play.mock.invocationCallOrder[0] ?? 0);
    });

    it("releases the player at its end: remove() alone leaves it playing on iOS", async () => {
        await play();
        voicePlayer.close();

        expect(phone.player.release).toHaveBeenCalledTimes(1);
        expect(phone.background.remove).toHaveBeenCalledTimes(1);
    });

    it("frees a paused player once the app is in the background, and not when it is only inactive", async () => {
        const { tell } = await play();

        tell?.({ currentTime: 1, duration: 6, playing: true });
        tell?.({ currentTime: 1, duration: 6, playing: false });
        phone.background.emit("inactive");

        expect(phone.player.release).not.toHaveBeenCalled();

        phone.background.emit("background");

        expect(phone.player.release).toHaveBeenCalledTimes(1);
    });
});
