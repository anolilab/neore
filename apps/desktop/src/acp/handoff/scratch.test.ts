import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { clearScratch, withScratch } from "./scratch";

describe("a folder that cannot be removed", () => {
    const parent = mkdtempSync(path.join(tmpdir(), "scratch-"));
    const closed: string[] = [];
    /** Off Windows, a folder this account may not look into. */
    const close = (scratch: string): void => {
        const folder = path.join(scratch, "held");

        mkdirSync(folder);
        writeFileSync(path.join(folder, "file"), "");
        chmodSync(folder, 0o000);
        closed.push(folder);
    };

    afterAll(() => {
        for (const folder of closed) {
            if (existsSync(folder)) {
                chmodSync(folder, 0o700);
            }
        }

        rmSync(parent, { force: true, recursive: true });
    });

    it("changes nothing of what the work in it came to", async () => {
        await expect(
            withScratch({ scratch: parent }, async (scratch) => {
                close(scratch);

                return "fetched";
            }),
        ).resolves.toBe("fetched");
        await expect(
            withScratch({ scratch: parent }, async (scratch) => {
                close(scratch);

                throw new Error("the work's own reason");
            }),
        ).rejects.toThrow("the work's own reason");
    });
});

describe("what an app that stopped left of its downloads", () => {
    const parent = mkdtempSync(path.join(tmpdir(), "scratch-"));

    afterAll(() => {
        rmSync(parent, { force: true, recursive: true });
    });

    it("goes when the app starts, but for what this start of it made", async () => {
        const left = path.join(parent, "handoff-left");
        const startedAt = Date.now() - 1000;

        mkdirSync(left);
        writeFileSync(path.join(left, "tmp_pack"), "half");
        // A minute old: the app was started again right after a crash.
        utimesSync(left, new Date(startedAt - 60_000), new Date(startedAt - 60_000));

        await withScratch({ scratch: parent }, async (scratch) => {
            await clearScratch(parent, startedAt);
            expect(existsSync(left)).toBe(false);
            expect(existsSync(scratch)).toBe(true);
        });

        expect(readdirSync(parent)).toStrictEqual([]);
        // Where nothing was ever fetched there is no such folder.
        await expect(clearScratch(path.join(parent, "none"), startedAt)).resolves.toBeUndefined();
    });
});
