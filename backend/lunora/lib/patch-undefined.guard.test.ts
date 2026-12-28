/**
 * No `ctx.db.patch` may be able to pass `undefined` as a field value.
 *
 * The runtime refuses it ("Cannot patch field 'x' to undefined") while the
 * patch type accepts it, so `tsc` is silent and the failure waits for the first
 * request that takes that branch — `updateTriggerStats` threw on every
 * successful trigger run this way. This test type-checks every patch call under
 * `lunora/` (`test/patch-undefined.scan.ts`) and fails on one whose values can carry `undefined`:
 *
 * - an object-literal property whose value's type includes `undefined`, or is
 *   `any`/`unknown` (a `v.any()` argument can arrive without a value);
 * - a spread, or a whole patch object, with an optional or `undefined`-typed
 *   property — unless it came from `withoutUndefined()` (`lib/patch.ts`), whose
 *   result is branded for exactly this check.
 *
 * Fix a finding with `patchRow` / `patchById` when `undefined` meant "remove
 * the field", or `withoutUndefined({...})` when it meant "leave it unchanged".
 * A `null` also removes a `v.optional` column that does not accept `null`.
 */
import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";

import { describe, expect, it } from "vitest";

const SCAN = path.join(import.meta.dirname, "../../test/patch-undefined.scan.ts");

describe("ctx.db.patch", () => {
    // repo-rule-disable-next-line test-timeout-override -- type-checks the whole backend in a child process; 10.8 s on CI (scripts/vitest/timings/backend.json), more in the full run with coverage
    it("never receives a value that can be undefined", async () => {
        const { stdout } = await promisify(execFile)(process.execPath, [SCAN]);

        expect(JSON.parse(stdout)).toStrictEqual([]);
    }, 120_000);
});
