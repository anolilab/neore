import { beforeEach, describe, expect, it, vi } from "vitest";

import type { NativePlayer, PlayerStatus } from "./voice-player";
import { createVoicePlayer } from "./voice-player";

interface FakePlayer extends NativePlayer {
    tell: (status: Partial<PlayerStatus>) => void;
    uri: string;
}

const DICTATION = Symbol("dictation");
const made: FakePlayer[] = [];
/** Whether the phone lets a note play: not while a call holds its sound. */
const phone = { isBusy: false };
const steps: string[] = [];

const setUp = () =>
    createVoicePlayer({
        create: (uri, onStatus) => {
            let status: PlayerStatus = { currentTime: 0, duration: 0, playing: false };
            const tell = (next: Partial<PlayerStatus>) => {
                status = { ...status, ...next };
                onStatus(status);
            };
            const player: FakePlayer = {
                pause: vi.fn<() => void>(() => tell({ playing: false })),
                play: vi.fn<() => void>(() => {
                    if (!phone.isBusy) {
                        tell({ duration: 6, playing: true });
                    }
                }),
                remove: vi.fn<() => void>(),
                seekTo: vi.fn<(seconds: number) => Promise<void>>(async (currentTime) => tell({ currentTime })),
                tell,
                uri,
            };

            steps.push("create");
            made.push(player);

            return player;
        },
        prepare: async () => {
            steps.push("prepare");
        },
        wait: async (ms) => {
            steps.push(`wait ${String(ms)}`);
        },
    });

const note = (key: string, load: () => Promise<string | undefined> = async () => `file:///played/${key}`, threadId = "t1") => {
    return { key, load: vi.fn(load), threadId };
};

/** A recording whose fetch ends when the test says so. */
const slowNote = (key: string) => {
    const fetching = { finish: (_uri: string | undefined) => {} };
    const request = note(
        key,
        async () =>
            await new Promise((resolve) => {
                fetching.finish = resolve;
            }),
    );

    return { fetching, request };
};

describe(createVoicePlayer, () => {
    beforeEach(() => {
        made.length = 0;
        steps.length = 0;
        phone.isBusy = false;
    });

    it("readies the phone's sound before it plays, then pauses and goes on where it was", async () => {
        const player = setUp();
        const request = note("a");

        await player.toggle(request);

        expect(steps).toStrictEqual(["prepare", "create", "wait 5000"]);
        expect(player.stateOf("a")).toMatchObject({ duration: 6, phase: "playing" });

        made[0]?.tell({ currentTime: 3 });
        await player.toggle(request);

        expect(player.stateOf("a")).toMatchObject({ currentTime: 3, phase: "paused" });

        await player.toggle(request);

        expect(player.stateOf("a")).toMatchObject({ currentTime: 3, phase: "playing" });
        expect(made[0]?.seekTo).not.toHaveBeenCalled();
        expect(request.load).toHaveBeenCalledTimes(1);
        // Before going on too: a dictation in between changes the mode.
        expect(steps).toStrictEqual(["prepare", "create", "wait 5000", "prepare"]);
    });

    it("starts from the beginning once it was heard to its end", async () => {
        const player = setUp();

        await player.toggle(note("a"));
        made[0]?.tell({ currentTime: 5.97, playing: false });
        await player.toggle(note("a"));

        expect(player.stateOf("a")).toMatchObject({ currentTime: 0, phase: "playing" });
    });

    it("stays loading until it is heard, whatever the player says first", async () => {
        const player = setUp();
        const { fetching, request } = slowNote("a");
        const playing = player.toggle(request);

        expect(player.stateOf("a")?.phase).toBe("loading");

        // A second press meanwhile starts nothing.
        await player.toggle(request);

        expect(request.load).toHaveBeenCalledTimes(1);

        fetching.finish("file:///played/a");
        await playing;

        expect(player.stateOf("a")?.phase).toBe("playing");
    });

    it("frees the note before when another plays, and hears nothing more of it", async () => {
        const player = setUp();

        await player.toggle(note("a"));
        await player.toggle(note("b"));
        made[0]?.tell({ currentTime: 4 });

        expect(made[0]?.remove).toHaveBeenCalledTimes(1);
        expect(player.stateOf("a")).toBeUndefined();
        expect(player.stateOf("b")?.phase).toBe("playing");
    });

    it("plays only the last of two notes pressed while the first is fetched", async () => {
        const player = setUp();
        const { fetching, request } = slowNote("a");
        const first = player.toggle(request);

        await player.toggle(note("b"));
        fetching.finish("file:///played/a");
        await first;

        expect(made.map(({ uri }) => uri)).toStrictEqual(["file:///played/b"]);
        expect(player.stateOf("b")?.phase).toBe("playing");
    });

    it("plays nothing once the chat was left while the recording was fetched", async () => {
        const player = setUp();
        const { fetching, request } = slowNote("a");
        const playing = player.toggle(request);

        player.close();
        fetching.finish("file:///played/a");
        await playing;

        expect(made).toHaveLength(0);
        expect(player.stateOf("a")).toBeUndefined();
    });

    it("says that a recording could not be fetched, and fetches it again on the next press", async () => {
        const player = setUp();
        const request = note("a");

        request.load.mockResolvedValueOnce(undefined);
        await player.toggle(request);

        expect(player.stateOf("a")?.phase).toBe("failed");

        await player.toggle(request);

        expect(player.stateOf("a")?.phase).toBe("playing");
    });

    it("says that a file could not be played, frees its player, and fetches the file again", async () => {
        const player = setUp();
        const request = note("a");

        await player.toggle(request);
        made[0]?.tell({ error: "Source error", playing: false });

        expect(player.stateOf("a")?.phase).toBe("failed");
        expect(made[0]?.remove).toHaveBeenCalledTimes(1);

        await player.toggle(request);

        expect(request.load).toHaveBeenCalledTimes(2);
        expect(player.stateOf("a")?.phase).toBe("playing");
    });

    it("does not wait forever for a note the phone refuses to play: a call holds its sound", async () => {
        const player = setUp();

        phone.isBusy = true;
        await player.toggle(note("a"));

        expect(player.stateOf("a")?.phase).toBe("failed");
        // Freed: Android would start it by itself when the call ends.
        expect(made[0]?.remove).toHaveBeenCalledTimes(1);

        phone.isBusy = false;
        await player.toggle(note("a"));

        expect(player.stateOf("a")?.phase).toBe("playing");
    });

    it("never fails a dictation over a player that cannot be paused", async () => {
        const player = setUp();

        await player.toggle(note("a"));
        vi.mocked(made[0]?.pause ?? vi.fn()).mockImplementation(() => {
            throw new Error("The player is gone.");
        });

        await expect(player.silence(DICTATION)).resolves.toBeUndefined();
        expect(player.isHeld()).toBe(true);
    });

    it("keeps silent for the dictation that asked, whatever another message box says", async () => {
        const player = setUp();

        await player.silence(DICTATION);
        player.allow(Symbol("another chat"));

        expect(player.isHeld()).toBe(true);
    });

    it("is silent before a dictation opens the microphone, plays nothing during it, and goes on after it", async () => {
        const player = setUp();
        const request = note("a");

        await player.toggle(request);
        steps.length = 0;
        await player.silence(DICTATION);

        expect(player.stateOf("a")?.phase).toBe("paused");
        expect(steps).toStrictEqual(["wait 150"]);

        await player.toggle(request);
        await player.toggle(note("b"));

        // Not even readied: that would take the audio session from the recording.
        expect(steps).toStrictEqual(["wait 150"]);
        expect(player.isHeld()).toBe(true);

        player.allow(DICTATION);
        await player.toggle(request);

        expect(player.stateOf("a")?.phase).toBe("playing");
    });

    it("does not keep a dictation waiting when nothing plays, and lets a note go that was being fetched", async () => {
        const player = setUp();
        const { fetching, request } = slowNote("a");
        const playing = player.toggle(request);

        await player.silence(DICTATION);
        fetching.finish("file:///played/a");
        await playing;

        expect(steps).not.toContain("wait 150");
        expect(made).toHaveLength(0);
        expect(player.stateOf("a")).toBeUndefined();
    });

    it("stops a note of a refused chat, and leaves another chat's alone", async () => {
        const player = setUp();

        await player.toggle(note("a"));
        player.forget((threadId) => threadId === "t2");

        expect(player.stateOf("a")?.phase).toBe("playing");

        player.forget((threadId) => threadId === "t1");

        expect(player.stateOf("a")).toBeUndefined();
        expect(made[0]?.remove).toHaveBeenCalledTimes(1);
    });

    it("keeps no paused player in the background, where iOS would resume it by itself on return", async () => {
        const player = setUp();

        await player.toggle(note("a"));
        player.toBackground();

        expect(player.stateOf("a")?.phase).toBe("playing");

        await player.toggle(note("a"));
        player.toBackground();

        expect(made[0]?.remove).toHaveBeenCalledTimes(1);
    });
});
