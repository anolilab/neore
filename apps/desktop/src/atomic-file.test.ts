import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

    it("uses the temporary file a crash left again, so they never pile up", async () => {
        const file = path.join(folder, "state.json");
        const names: string[] = [];
        const crash: AtomicSyncFs = {
            closeSync: () => {},
            fsyncSync: () => {},
            openSync: (name) => {
                names.push(name);

                return 7;
            },
            renameSync: () => {},
            rmSync: () => {},
            writeFileSync: () => {},
        };

        for (let start = 0; start < 3; start += 1) {
            writeFileAtomicSync(file, "x", { platform: "win32" }, crash);
        }

        expect(new Set(names).size).toBe(1);
    });

    it("takes the next name when something is in the way of the first, and when what it left there could not be removed", async () => {
        const file = path.join(folder, "state.json");

        await mkdir(`${file}.1.tmp`);
        await writeFileAtomic(file, "async");
        expect(await readFile(file, "utf8")).toBe("async");
        writeFileAtomicSync(file, "sync");
        expect(await readFile(file, "utf8")).toBe("sync");

        const names: string[] = [];
        const refuse = (): never => {
            throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
        };
        const stuck: AtomicSyncFs = {
            closeSync: () => {},
            fsyncSync: () => {},
            openSync: (name) => {
                names.push(name);

                return 7;
            },
            renameSync: refuse,
            rmSync: refuse,
            writeFileSync: () => {},
        };
        const other = path.join(folder, "other.json");

        for (let write = 0; write < 2; write += 1) {
            expect(() => {
                writeFileAtomicSync(other, "x", { platform: "linux" }, stuck);
            }).toThrow("EBUSY");
        }

        expect(names).toEqual([`${other}.1.tmp`, `${other}.2.tmp`]);

        const opened: string[] = [];
        const stuckAsync: AtomicFs = {
            open: async (name) => {
                opened.push(name);

                return { close: async () => {}, sync: async () => {}, writeFile: async () => {} };
            },
            rename: async () => refuse(),
            rm: async () => refuse(),
        };

        for (let write = 0; write < 2; write += 1) {
            // eslint-disable-next-line no-await-in-loop -- one write after the other
            await expect(writeFileAtomic(other, "x", { platform: "linux" }, stuckAsync)).rejects.toThrow("EBUSY");
        }

        expect(opened).toEqual([`${other}.3.tmp`, `${other}.4.tmp`]);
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

describe("a file that another program holds, on Windows", () => {
    const heldBy = (code: string): Error => Object.assign(new Error(code), { code, syscall: "rename" });

    /** A disk with one file, whose rename throws each of `failures` in turn. */
    const heldDisk = (failures: (Error | undefined)[]) => {
        const disk = { file: "old", renames: 0, temporary: new Map<string, string>() };
        const rename = (from: string): void => {
            disk.renames += 1;

            const failure = failures.shift();

            if (failure !== undefined) {
                throw failure;
            }

            disk.file = disk.temporary.get(from) ?? "";
            disk.temporary.delete(from);
        };
        let last = "";
        const open = (file: string): void => {
            last = file;
        };
        const sync: AtomicSyncFs = {
            closeSync: () => {},
            fsyncSync: () => {},
            openSync: (file) => {
                open(file);

                return 7;
            },
            renameSync: rename,
            rmSync: (file) => {
                disk.temporary.delete(file);
            },
            writeFileSync: (_fd, content) => {
                disk.temporary.set(last, String(content));
            },
        };
        const async: AtomicFs = {
            open: async (file) => {
                open(file);

                return { close: async () => {}, sync: async () => {}, writeFile: async (content) => {
                    disk.temporary.set(file, String(content));
                } };
            },
            rename: async (from) => {
                rename(from);
            },
            rm: async (file) => {
                disk.temporary.delete(file);
            },
        };

        return { async, disk, sync };
    };
    const target = "C:/data/state.json";
    const windows = { platform: "win32" } as const;

    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it.each(["EPERM", "EACCES", "EBUSY"])("is replaced once it is let go (%s)", async (code) => {
        const { async, disk } = heldDisk([heldBy(code), heldBy(code)]);
        const written = writeFileAtomic(target, "new", windows, async);

        await vi.advanceTimersByTimeAsync(100);
        await written;

        expect(disk).toMatchObject({ file: "new", renames: 3 });
    });

    it("is given up after about two seconds, at once for another reason, and at once elsewhere", async () => {
        const held = heldDisk(Array.from({ length: 100 }, () => heldBy("EBUSY")));
        const refused = expect(writeFileAtomic(target, "new", windows, held.async)).rejects.toThrow("EBUSY");

        await vi.advanceTimersByTimeAsync(2000);
        await refused;
        expect(held.disk).toMatchObject({ file: "old", renames: 41, temporary: new Map() });

        const full = heldDisk([heldBy("ENOSPC")]);

        await expect(writeFileAtomic(target, "new", windows, full.async)).rejects.toThrow("ENOSPC");

        const elsewhere = heldDisk([heldBy("EPERM")]);

        await expect(writeFileAtomic(target, "new", { platform: "linux" }, elsewhere.async)).rejects.toThrow("EPERM");
        expect([full.disk.renames, elsewhere.disk.renames]).toEqual([1, 1]);
    });

    it("does not hold a synchronous write up, and only its newest content lands", async () => {
        const { disk, sync } = heldDisk([heldBy("EBUSY"), heldBy("EBUSY"), heldBy("EBUSY")]);

        writeFileAtomicSync(target, "first", windows, sync);
        writeFileAtomicSync(target, "second", windows, sync);
        expect(disk.file).toBe("old");
        expect(disk.temporary.size).toBe(2);

        await vi.advanceTimersByTimeAsync(100);
        expect(disk).toMatchObject({ file: "second", temporary: new Map() });
        await vi.advanceTimersByTimeAsync(5000);
        expect(disk.renames).toBe(4);
    });

    it("lets a waiting write land when the newer one could not be written", async () => {
        const { disk, sync } = heldDisk([heldBy("EBUSY")]);

        writeFileAtomicSync(target, "first", windows, sync);
        expect(() => {
            writeFileAtomicSync(target, "second", windows, {
                ...sync,
                renameSync: () => {
                    throw heldBy("ENOSPC");
                },
            });
        }).toThrow("ENOSPC");

        await vi.advanceTimersByTimeAsync(100);
        expect(disk).toMatchObject({ file: "first", temporary: new Map() });
    });

    it.each(["a folder", "a read-only file"])("is not taken for %s, which no waiting changes", async (kind) => {
        const lasting = path.join(folder, "state.json");

        if (kind === "a folder") {
            await mkdir(lasting);
        } else {
            await writeFile(lasting, "old", { mode: 0o444 });
        }

        const { async, disk, sync } = heldDisk([heldBy("EPERM"), heldBy("EPERM")]);

        expect(() => {
            writeFileAtomicSync(lasting, "new", windows, sync);
        }).toThrow("EPERM");
        await expect(writeFileAtomic(lasting, "new", windows, async)).rejects.toThrow("EPERM");
        expect(disk).toMatchObject({ renames: 2, temporary: new Map() });
    });

    it("says so when a synchronous write never landed, and leaves no temporary file", async () => {
        const log = vi.spyOn(console, "error").mockImplementation(() => {});
        const { disk, sync } = heldDisk(Array.from({ length: 100 }, () => heldBy("EACCES")));

        writeFileAtomicSync(target, "new", windows, sync);
        await vi.advanceTimersByTimeAsync(3000);

        expect(disk).toMatchObject({ file: "old", temporary: new Map() });
        expect(log).toHaveBeenCalledExactlyOnceWith(expect.stringContaining("state.json was not saved"));
    });
});
