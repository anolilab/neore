/**
 * `scripts/host-bundle.mjs` runs `cargo tree` before `cargo build --locked`. A `cargo` call without `--locked` rewrites a stale
 * `Cargo.lock`, and the locked build after it then passes over a lock nobody committed (desktop releases and the signed
 * Windows build both use this script). The script runs cargo; this reads its text.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const scriptPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "../scripts/host-bundle.mjs");
const script = readFileSync(scriptPath, "utf8");
const CARGO_CALLS = /cargo\(\[\s*"(tree|build)"[^\]]*\]\)/gu;

describe("the host bundle script's cargo calls", () => {
    it("reads the lock, never writes it: every `cargo tree` and `cargo build` has --locked", () => {
        // eslint-disable-next-line unicorn/prefer-iterator-to-array -- the TypeScript lib of this package has no Iterator#toArray
        const calls = [...script.matchAll(CARGO_CALLS)];

        // The tree check and the build; a new call kind is a new line here.
        expect(calls.map((call) => call[1])).toEqual(["tree", "build"]);

        for (const call of calls) {
            expect(call[0], `cargo ${call[1]}`).toContain('"--locked"');
        }
    });
});
