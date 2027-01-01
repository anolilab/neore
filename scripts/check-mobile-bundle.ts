/**
 * Fails a pull request when the mobile app's JavaScript grows past its budget. Reads the output of
 * `expo export` (run `pnpm --filter @neore/mobile run build` first): one production bundle of Hermes
 * bytecode (`.hbc`) per platform, listed in `metadata.json`. A phone downloads that file whole with every
 * over-the-air update and loads it at each cold start, so the raw size is what is checked; the gzip size is
 * printed beside it. Images and fonts in `assets/` are only added up, without a limit.
 *
 * The check runs in the `Build the browser extension and mobile app` step of `.github/workflows/test.yml`.
 * The web client has its own budget (`check-web-bundle.ts`).
 */
import { appendFileSync, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync } from "node:zlib";

const DIST_DIRECTORY = "apps/mobile/dist";

const PLATFORMS = ["ios", "android"] as const;

type Platform = (typeof PLATFORMS)[number];

/**
 * Bytes of ONE platform's bundle: 12 MiB = 12,582,912, about 4% above the larger of the two on main (iOS 12,077,451,
 * Android 12,068,324; Expo's own log rounds them to "12MB"). A heavy dependency or an accidental import is caught, a small
 * change is not. To grow the app on purpose, raise it in the same pull request as the change and say why there.
 */
export const BUNDLE_BUDGET_BYTES = 12 * 1024 * 1024;

export interface BundleRow {
    bytes: number;
    gzipBytes: number;
    platform: Platform;
}

export interface BundleReport {
    failures: string[];
    rows: BundleRow[];
}

const mebibytes = (bytes: number): string => `${(bytes / 1024 / 1024).toFixed(2)} MiB`;

const measureBundle = (distDirectory: string, platform: Platform): BundleRow => {
    const metadata = JSON.parse(readFileSync(join(distDirectory, "metadata.json"), "utf8")) as {
        fileMetadata?: Partial<Record<Platform, { bundle?: string }>>;
    };
    const file = metadata.fileMetadata?.[platform]?.bundle;

    if (!file?.endsWith(".hbc")) {
        throw new Error(`metadata.json lists no Hermes bundle (.hbc), found: ${file ?? "nothing"}`);
    }

    const content = readFileSync(join(distDirectory, file));

    return { bytes: content.length, gzipBytes: gzipSync(content).length, platform };
};

/** A bundle that cannot be read is a failure too: a check that finds nothing must not pass. */
export const checkBundles = (distDirectory: string, budgetBytes: number): BundleReport => {
    const report: BundleReport = { failures: [], rows: [] };

    for (const platform of PLATFORMS) {
        try {
            const row = measureBundle(distDirectory, platform);

            report.rows.push(row);

            if (row.bytes > budgetBytes) {
                report.failures.push(
                    `${platform}: ${mebibytes(row.bytes)} (${String(row.bytes)} bytes) is over the budget of ${mebibytes(budgetBytes)} by ${mebibytes(row.bytes - budgetBytes)}`,
                );
            }
        } catch (error) {
            report.failures.push(`${platform}: cannot measure the bundle in ${distDirectory}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    return report;
};

const assetsBytes = (distDirectory: string): number => {
    const directory = join(distDirectory, "assets");

    return existsSync(directory) ? readdirSync(directory).reduce((sum, name) => sum + statSync(join(directory, name)).size, 0) : 0;
};

const main = (): void => {
    const report = checkBundles(DIST_DIRECTORY, BUNDLE_BUDGET_BYTES);

    const table = [
        "| Platform | Hermes bundle | Bytes | gzip | Budget | Status |",
        "| --- | ---: | ---: | ---: | ---: | --- |",
        ...report.rows.map(
            (row) =>
                `| ${row.platform} | ${mebibytes(row.bytes)} | ${String(row.bytes)} | ${mebibytes(row.gzipBytes)} | ${mebibytes(BUNDLE_BUDGET_BYTES)} | ${row.bytes > BUNDLE_BUDGET_BYTES ? "over budget" : "ok"} |`,
        ),
        "",
        `Assets (images, fonts; no limit): ${mebibytes(assetsBytes(DIST_DIRECTORY))}`,
    ].join("\n");

    console.log(table);

    if (process.env.GITHUB_STEP_SUMMARY) {
        appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Mobile app bundle\n\n${table}\n`);
    }

    if (report.failures.length > 0) {
        const overBudget = report.rows.some((row) => row.bytes > BUNDLE_BUDGET_BYTES);

        console.error(
            [
                "Mobile app bundle check failed:",
                ...report.failures.map((failure) => `  - ${failure}`),
                "",
                ...(overBudget
                    ? [
                          "Every phone downloads this bundle with an update and loads it at a cold start.",
                          "Hermes bytecode has no per-package breakdown. To find what grew, look for a new dependency or import in the diff (package.json, pnpm-lock.yaml) and compare the module count at the end of each platform's build log with main.",
                          "If the growth is intended, raise BUNDLE_BUDGET_BYTES in scripts/check-mobile-bundle.ts in this pull request and say why.",
                      ]
                    : ["Run `pnpm --filter @neore/mobile run build` first; it writes the bundles this check reads."]),
            ].join("\n"),
        );
        process.exit(1);
    }
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main();
}
