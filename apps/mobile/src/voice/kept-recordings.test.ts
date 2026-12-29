import { beforeEach, describe, expect, it, vi } from "vitest";

import { disk, fileSystem } from "./disk-test-kit";
import { clearKeptRecordings, KEEP_MS, keepRecording, letGo, sweepKeptRecordings, takeKeptRecording } from "./kept-recordings";

// eslint-disable-next-line no-restricted-syntax -- the file system is a native module
vi.mock(import("expo-file-system"), () => fileSystem as never);
// eslint-disable-next-line no-restricted-syntax -- the folder is a native module's
vi.mock(import("@/offline/no-backup-folder"), () => {
    return { noBackupFolder: async () => "/no-backup" };
});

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
        expect(await takeKeptRecording("draft/~7~ä", NOW)).toBeUndefined();

        letGo(uri);

        expect(await takeKeptRecording("another", NOW)).toBeUndefined();
        expect(await takeKeptRecording("draft/~7~ä", NOW)).toStrictEqual({ durationMs: 61_000, uri });
        expect(await takeKeptRecording("draft/~7~ä", NOW)).toBeUndefined();
    });

    it("lie where the system does not empty them, none of them in the cache", async () => {
        const uri = await keep("thread");

        expect(disk.keys().toArray()).toStrictEqual([uri]);
        expect(uri.startsWith("file:///no-backup/")).toBe(true);
    });

    it("that an earlier version left in the cache move there once, and are offered as before", async () => {
        disk.set("file:///cache/kept-recordings/thread~1500.m4a", NOW);

        // The sweep of the app's start is on its way as the chat looks.
        const sweeping = sweepKeptRecordings(NOW);

        expect(await takeKeptRecording("thread", NOW)).toStrictEqual({ durationMs: 1500, uri: "file:///no-backup/kept-recordings/thread~1500.m4a" });
        await sweeping;
        expect(disk.size).toBe(1);
    });

    it("are deleted after a week, and by a sign-out", async () => {
        letGo(await keep("old"));

        // One the app was ended over before it had its name goes with them.
        disk.set("file:///no-backup/kept-recordings/recording-2.m4a", NOW);
        await sweepKeptRecordings(NOW + KEEP_MS);

        expect(disk.size).toBe(2);

        await sweepKeptRecordings(NOW + KEEP_MS + 1);

        expect(disk.size).toBe(0);

        await keep("new");
        disk.set("file:///cache/kept-recordings/thread~1500.m4a", NOW);
        await clearKeptRecordings();

        expect(disk.size).toBe(0);
    });

    it("are found where they are when they moved and did not get their name", async () => {
        const rename = vi.spyOn(fileSystem.File.prototype, "rename").mockImplementation(() => {
            throw new Error("disk I/O error");
        });
        const uri = await keep("thread");

        rename.mockRestore();

        expect(disk.has(uri)).toBe(true);
    });

    it("stay where the recorder wrote them for a chat with no key, or when they cannot be moved", async () => {
        disk.set(CLIP, NOW);

        expect(await keepRecording(undefined, { durationMs: 1, uri: CLIP })).toBe(CLIP);
        expect(await keepRecording("thread", { durationMs: 1, uri: "file:///gone.m4a" })).toBe("file:///gone.m4a");
    });
});
