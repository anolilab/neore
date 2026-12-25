import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createDirectSetting } from "./setting";

let folder = "";

beforeEach(() => {
    folder = mkdtempSync(path.join(tmpdir(), "neore-direct-"));
});

afterEach(() => {
    rmSync(folder, { force: true, recursive: true });
});

describe("the switch for direct connections", () => {
    it("is on until the person turns it off, which lasts", () => {
        const file = path.join(folder, "a", "preview.json");
        const setting = createDirectSetting(file);

        expect(setting.get()).toBe(true);
        const heard: boolean[] = [];

        setting.onChange(() => {
            heard.push(setting.get());
        });
        setting.set(false);
        expect(setting.get()).toBe(false);
        expect(heard).toEqual([false]);
        expect(createDirectSetting(file).get()).toBe(false);
        setting.set(true);
        expect(createDirectSetting(file).get()).toBe(true);
    });

    it("never turns itself on over a file it does not understand", () => {
        const file = path.join(folder, "preview.json");

        for (const text of ["{}", "null", '{"direct":"true"}']) {
            writeFileSync(file, text);
            expect(createDirectSetting(file).get(), text).toBe(false);
        }
    });
});
