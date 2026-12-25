import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { KEEP_MS, MAX_RECORDINGS, RecordingStore } from "./store";

let root = "";
let folder = "";
let clock = 0;
let store: RecordingStore;

const recording = (over: object = {}) => {
    return { agent: "Ada", at: clock, profile: "agent-a1", steps: [{ at: 0, caption: "Opens https://a.example", click: { x: 1, y: 2 }, height: 600, width: 800 }], ...over };
};
const picture = Buffer.from("jpeg");

beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), "neore-recordings-"));
    folder = path.join(root, "browser-recordings");
    clock = 1_000_000_000_000;
    store = new RecordingStore(folder, () => clock);
});

afterEach(() => {
    rmSync(root, { force: true, recursive: true });
});

describe("the recordings on this computer", () => {
    it("are kept for the person alone, and read back as they were", async () => {
        const id = await store.add(recording(), [picture]);

        await expect(store.read(id)).resolves.toEqual({ ...recording(), id, moments: 1 });
        await expect(store.picture(id, 0)).resolves.toEqual(picture);
        await expect(store.picture(id, 1)).resolves.toBeUndefined();
        await expect(store.list()).resolves.toEqual([{ agent: "Ada", at: clock, id, moments: 1, profile: "agent-a1" }]);

        if (process.platform !== "win32") {
            // eslint-disable-next-line no-bitwise -- the permission bits
            const modeOf = (...parts: string[]): number => statSync(path.join(folder, ...parts)).mode & 0o777;

            expect([modeOf(id), modeOf(id, "0.jpg"), modeOf(id, "recording.json")]).toEqual([0o700, 0o600, 0o600]);
        }
    });

    it("are found by an id of ours and nothing else", async () => {
        writeFileSync(path.join(root, "recording.json"), "{}");
        mkdirSync(folder);

        for (const id of ["..", "../..", "", "a/b", `${"0".repeat(8)}-0000-0000-0000-${"0".repeat(12)}/..`]) {
            // eslint-disable-next-line no-await-in-loop -- one after the other
            await expect(store.read(id)).resolves.toBeUndefined();
            // eslint-disable-next-line no-await-in-loop -- as above
            await expect(store.picture(id, 0)).resolves.toBeUndefined();
            // eslint-disable-next-line no-await-in-loop -- as above
            await store.remove(id);
        }

        expect(readdirSync(root)).toEqual(["browser-recordings", "recording.json"]);
    });

    it("make room: the newest fifty, for thirty days, and nothing that was left half-written", async () => {
        for (let count = 0; count < MAX_RECORDINGS + 2; count += 1) {
            clock += 1;
            // eslint-disable-next-line no-await-in-loop -- in order
            await store.add(recording(), [picture]);
        }

        await expect(store.list()).resolves.toHaveLength(MAX_RECORDINGS);
        mkdirSync(path.join(folder, "left.new"));
        clock += KEEP_MS;
        await store.add(recording(), []);
        expect(readdirSync(folder)).toHaveLength(1);
    });

    it("leave each other alone when many end at once", async () => {
        await Promise.all(Array.from({ length: 12 }, async () => await store.add(recording(), [picture])));
        await expect(store.list()).resolves.toHaveLength(12);
    });

    it("go with their profile, or all of them, also one that is being written then", async () => {
        await store.add(recording(), [picture]);
        await store.add(recording({ profile: "agent-b2" }), [picture]);
        await store.clear("agent-a1");
        await expect(store.list()).resolves.toMatchObject([{ profile: "agent-b2" }]);

        const writing = store.add(recording(), [picture]);

        await store.clear();
        await writing;
        await expect(store.list()).resolves.toEqual([]);
    });
});
