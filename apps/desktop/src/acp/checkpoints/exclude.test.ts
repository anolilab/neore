import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { MAX_PATH_BYTES } from "./exclude";

const LIMIT = /pub const MAX_PATH_BYTES: usize = (\d+);/u;

describe("the longest path a capture records", () => {
    it("is the one the core's writer and the signed restore list accept", () => {
        const rust = readFileSync(path.join(import.meta.dirname, "../../../../../packages/device-core/src/folder_view.rs"), "utf8");

        expect(MAX_PATH_BYTES).toBe(Number(LIMIT.exec(rust)?.[1]));
    });
});
