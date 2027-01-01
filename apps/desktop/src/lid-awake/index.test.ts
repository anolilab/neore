import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import { createLidAwake } from "./index";

const folder = mkdtempSync(path.join(tmpdir(), "neore-lid-offer-"));

afterAll(() => {
    rmSync(folder, { force: true, recursive: true });
});

describe(createLidAwake, () => {
    it.each([
        ["linux", {}, true],
        // Not offered until it was tried on a real Mac.
        ["darwin", {}, false],
        ["darwin", { NEORE_LID_AWAKE_MAC: "1" }, true],
        ["win32", { NEORE_LID_AWAKE_MAC: "1" }, false],
    ] as const)("on %s with %o offers the switch: %s", (platform, env, isSupported) => {
        const lid = createLidAwake({ dataDirectory: folder, env, log: () => {}, onChange: () => {}, platform, power: undefined });

        expect(lid.view().isSupported).toBe(isSupported);
    });
});
