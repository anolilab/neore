/** The table of addresses is the computer's own (`packages/device-core/src/acp_clone.rs`), so the two parsers cannot drift. */
import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { fitsCloneUrlBytes, parseCloneRepo } from "./clone-repo";

const TABLE = JSON.parse(readFileSync(path.resolve(import.meta.dirname, "../../../../packages/device-core/tests/common/repo-addresses.json"), "utf8")) as {
    address: string;
    expect: { directory: string; url: string } | null;
}[];

describe(parseCloneRepo, () => {
    it.each(TABLE.map((row) => [row.address, row.expect ?? undefined] as const))("judges %j as the computer does", (address, expected) => {
        expect(parseCloneRepo(address)).toEqual(expected);
    });

    it("counts an address in bytes, as the computer does", () => {
        expect(fitsCloneUrlBytes("é".repeat(150))).toBe(true);
        expect(fitsCloneUrlBytes("é".repeat(151))).toBe(false);
    });
});
