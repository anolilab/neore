import { beforeEach, describe, expect, it, vi } from "vitest";

import { disk, fileSystem } from "./disk-test-kit";
import { clearKeptRecordings, KEEP_MS, keepRecording, letGo, takeKeptRecording } from "./kept-recordings";

// eslint-disable-next-line no-restricted-syntax -- the file system is a native module
vi.mock(import("expo-file-system"), () => fileSystem as never);

const CLIP = "file:///cache/Audio/recording-1.m4a";
const NOW = 1_800_000_000_000;

const keep = async (chatKey: string, durationMs = 1500) => {
    disk.set(CLIP, NOW);

    return await keepRecording(chatKey, { durationMs, uri: CLIP });
};

describe("kept voice recordings", () => {
    beforeEach(async () => {
        await clearKeptRecordings();
        disk.clear();
    });

    it("are offered to their chat only, once, with their length, whatever its key holds", async () => {
        const uri = await keep("draft/~7~ä", 61_000.4);

        // Still in the message box that recorded it.
        expect(takeKeptRecording("draft/~7~ä", NOW)).toBeUndefined();

        letGo(uri);

        expect(takeKeptRecording("another", NOW)).toBeUndefined();
        expect(takeKeptRecording("draft/~7~ä", NOW)).toStrictEqual({ durationMs: 61_000, uri });
        expect(takeKeptRecording("draft/~7~ä", NOW)).toBeUndefined();
    });

    it("are deleted after a week, and by a sign-out", async () => {
        letGo(await keep("old"));

        expect(takeKeptRecording("old", NOW + KEEP_MS + 1)).toBeUndefined();
        expect(disk.size).toBe(0);

        await keep("new");
        await clearKeptRecordings();

        expect(disk.size).toBe(0);
    });

    it("stay where the recorder wrote them for a chat with no key, or when they cannot be moved", async () => {
        disk.set(CLIP, NOW);

        expect(await keepRecording(undefined, { durationMs: 1, uri: CLIP })).toBe(CLIP);
        expect(await keepRecording("thread", { durationMs: 1, uri: "file:///gone.m4a" })).toBe("file:///gone.m4a");
    });
});
