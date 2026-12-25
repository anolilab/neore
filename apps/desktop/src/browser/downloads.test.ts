import { EventEmitter } from "node:events";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import type { DownloadItem } from "electron";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runDownload } from "./downloads";

const place = { root: "" };

/** A download as Electron hands it over: nothing arrives while it is paused. */
const createItem = (name: string, outcome: "completed" | "interrupted" = "completed") => {
    // oxlint-disable-next-line unicorn/prefer-event-target -- stands in for `DownloadItem`, which is an EventEmitter
    const item = Object.assign(new EventEmitter(), {
        cancel: vi.fn(),
        getFilename: () => name,
        getMimeType: () => "text/plain",
        getState: () => item.state,
        pause: vi.fn(),
        resume: () => {
            writeFileSync(item.target, "bytes");
            item.state = outcome;
            item.emit("done", {}, outcome);
        },
        setSavePath: (file: string) => {
            item.target = file;
        },
        state: "progressing",
        target: "",
    });

    return item;
};

const run = async (item: ReturnType<typeof createItem>, allow: boolean, target: string | undefined) => {
    const marked: string[] = [];
    const ask = vi.fn(async () => await { allow });
    const pickPath = vi.fn(async () => await target);
    const folder = path.join(place.root, "waiting");
    const result = await runDownload(item as unknown as DownloadItem, { from: "https://files.example", site: "https://a.example" }, ask, {
        folder,
        mark: async (file) => {
            marked.push(file);
            await Promise.resolve();
        },
        pickPath,
    });

    return { ask, folder, marked, pickPath, result };
};

beforeEach(() => {
    place.root = mkdtempSync(path.join(tmpdir(), "neore-downloads-"));
});

afterEach(() => {
    rmSync(place.root, { force: true, recursive: true });
});

describe("a file a page wants to save", () => {
    it("waits in the app's folder and is moved, already marked, where the person chose", async () => {
        const target = path.join(place.root, "report.txt");
        const item = createItem("../../evil\u{202E}txt");
        const { ask, folder, marked, pickPath, result } = await run(item, true, target);

        expect(readFileSync(target, "utf8")).toBe("bytes");
        expect(result).toBe("Saved report.txt.");
        expect(marked).toEqual([item.target]);
        expect(path.dirname(item.target)).toBe(folder);
        expect(readdirSync(folder)).toEqual([]);

        const [[question]] = ask.mock.calls as unknown as [[{ file: string }]];

        // The page's name cannot leave the folder or disguise itself.
        expect(question.file).not.toMatch(/[/\\\u{202E}]/u);
        expect(pickPath).toHaveBeenCalledWith(question.file);
    });

    it("leaves nothing behind when the person says no, in the panel or in the save dialog", async () => {
        for (const [allow, target] of [
            [false, path.join(place.root, "a")],
            [true, undefined],
        ] as const) {
            const item = createItem("a.txt");
            // eslint-disable-next-line no-await-in-loop -- one after the other
            const { folder, result } = await run(item, allow, target);

            expect(result).toBeUndefined();
            expect(item.cancel).toHaveBeenCalledOnce();
            expect(readdirSync(folder)).toEqual([]);
        }
    });

    it("leaves no half or unmarked file where it cannot be put, and names the page that asks before the file's server", async () => {
        const folder = path.join(place.root, "not-there");
        const { ask, result } = await run(createItem("a.txt"), true, path.join(folder, "a.txt"));

        expect(result).toBe("a.txt could not be saved.");
        expect(existsSync(folder)).toBe(false);
        expect(ask).toHaveBeenCalledWith({ file: "a.txt", from: "https://files.example", kind: "download", site: "https://a.example" });
    });

    it("says so when it breaks off, and saves no half file", async () => {
        const target = path.join(place.root, "half.txt");
        const { folder, result } = await run(createItem("half.txt", "interrupted"), true, target);

        expect(result).toBe("half.txt could not be downloaded.");
        expect(existsSync(target)).toBe(false);
        expect(readdirSync(folder)).toEqual([]);
    });
});
