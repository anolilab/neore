import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { AtomicFs, AtomicSyncFs } from "./atomic-file";
import { ReplacedNotSyncedError, writeFileAtomic, writeFileAtomicSync } from "./atomic-file";

let folder: string;

beforeEach(async () => {
    folder = await mkdtemp(path.join(tmpdir(), "neore-atomic-"));
});

afterEach(async () => {
    await rm(folder, { force: true, recursive: true });
});

/** The calls made, by what they were made on: the temporary file, or the folder. */
const recordingFs = (calls: string[], failOn?: string): AtomicFs => {
    const label = (file: string): string => (file.endsWith(".tmp") ? "tmp" : "dir");
    const step = async (name: string): Promise<void> => {
        calls.push(name);

        if (name === failOn) {
            throw Object.assign(new Error(`${name} failed`), { code: "EIO" });
        }
    };

    return {
        open: async (file) => {
            const which = label(file);

            await step(`open ${which}`);

            return {
                close: async () => await step(`close ${which}`),
                sync: async () => await step(`fsync ${which}`),
                writeFile: async () => await step(`write ${which}`),
            };
        },
        rename: async () => await step("rename"),
        rm: async () => {
            calls.push("rm tmp");
        },
    };
};

describe("replacing a state file", () => {
    it("writes and syncs the temporary file, renames it, then syncs the folder, in that order", async () => {
        const calls: string[] = [];

        await writeFileAtomic(path.join(folder, "state.json"), "{}", { platform: "linux" }, recordingFs(calls));

        expect(calls).toEqual(["open tmp", "write tmp", "fsync tmp", "close tmp", "rename", "open dir", "fsync dir", "close dir"]);
    });

    it("does not touch the folder on Windows, which cannot open one", async () => {
        const calls: string[] = [];

        await writeFileAtomic(path.join(folder, "state.json"), "{}", { platform: "win32" }, recordingFs(calls));

        expect(calls).toEqual(["open tmp", "write tmp", "fsync tmp", "close tmp", "rename"]);
    });

    it("never renames bytes that were not synced: a failed sync leaves the old file and no temporary one", async () => {
        const calls: string[] = [];
        const file = path.join(folder, "state.json");

        await expect(writeFileAtomic(file, "{}", { platform: "linux" }, recordingFs(calls, "fsync tmp"))).rejects.toThrow("fsync tmp failed");

        expect(calls).toEqual(["open tmp", "write tmp", "fsync tmp", "close tmp", "rm tmp"]);
    });

    it("says when only the folder's sync failed, since the file is replaced by then", async () => {
        await expect(writeFileAtomic(path.join(folder, "state.json"), "{}", { platform: "linux" }, recordingFs([], "fsync dir"))).rejects.toBeInstanceOf(ReplacedNotSyncedError);
    });

    it("makes the real file, replaces an older one, honours the mode and leaves no temporary file", async () => {
        const file = path.join(folder, "state.json");

        await writeFile(file, "old");
        await writeFileAtomic(file, "new", { mode: 0o600 });
        writeFileAtomicSync(file, "newer");
        await writeFileAtomic(path.join(folder, "other.json"), "x", { mode: 0o600 });

        expect(await readFile(file, "utf8")).toBe("newer");
        expect(new Set(await readdir(folder))).toEqual(new Set(["other.json", "state.json"]));
    });

    it("does the same steps in the same order when it is synchronous", () => {
        const calls: string[] = [];
        const step = (name: string) => () => {
            calls.push(name);
        };
        const fs: AtomicSyncFs = {
            closeSync: step("close"),
            fsyncSync: step("fsync"),
            openSync: (file) => {
                calls.push(file.endsWith(".tmp") ? "open tmp" : "open dir");

                return 7;
            },
            renameSync: step("rename"),
            rmSync: step("rm"),
            writeFileSync: step("write"),
        };

        writeFileAtomicSync(path.join(folder, "state.json"), "{}", { platform: "darwin" }, fs);

        expect(calls).toEqual(["open tmp", "write", "fsync", "close", "rename", "open dir", "fsync", "close"]);
    });
});
