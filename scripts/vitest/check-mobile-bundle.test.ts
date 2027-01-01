import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { checkBundles } from "../check-mobile-bundle";

let dist: string;

const writeExport = (sizes: { android?: number; ios?: number }): void => {
    const fileMetadata: Record<string, { bundle: string }> = {};

    for (const [platform, size] of Object.entries(sizes)) {
        const bundle = `_expo/static/js/${platform}/index-abc.hbc`;

        mkdirSync(join(dist, "_expo/static/js", platform), { recursive: true });
        writeFileSync(join(dist, bundle), Buffer.alloc(size, 1));
        fileMetadata[platform] = { bundle };
    }

    writeFileSync(join(dist, "metadata.json"), JSON.stringify({ fileMetadata }));
};

describe(checkBundles, () => {
    beforeEach(() => {
        dist = mkdtempSync(join(tmpdir(), "mobile-dist-"));
    });

    afterEach(() => {
        rmSync(dist, { force: true, recursive: true });
    });

    it("passes bundles under the budget and at it", () => {
        writeExport({ android: 100, ios: 99 });

        const report = checkBundles(dist, 100);

        expect(report.failures).toStrictEqual([]);
        expect(report.rows.map((row) => [row.platform, row.bytes])).toStrictEqual([
            ["ios", 99],
            ["android", 100],
        ]);
    });

    it("fails a bundle over the budget and names the platform and the difference", () => {
        writeExport({ android: 100, ios: 2 * 1024 * 1024 + 1 });

        const report = checkBundles(dist, 1024 * 1024);

        expect(report.failures).toHaveLength(1);
        expect(report.failures[0]).toContain("ios: 2.00 MiB (2097153 bytes) is over the budget of 1.00 MiB by 1.00 MiB");
    });

    it("fails when a platform's bundle file is missing", () => {
        writeExport({ android: 100, ios: 100 });
        rmSync(join(dist, "_expo/static/js/ios/index-abc.hbc"));

        const report = checkBundles(dist, 1000);

        expect(report.failures).toHaveLength(1);
        expect(report.failures[0]).toContain("ios: cannot measure the bundle");
    });

    it("fails when the export is missing or lists no Hermes bundle for a platform", () => {
        expect(checkBundles(dist, 1000).failures).toHaveLength(2);

        writeExport({ android: 100 });

        const report = checkBundles(dist, 1000);

        expect(report.rows.map((row) => row.platform)).toStrictEqual(["android"]);
        expect(report.failures).toStrictEqual([expect.stringContaining("ios: cannot measure the bundle")]);
    });
});
