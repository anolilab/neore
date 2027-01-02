/**
 * Fails a pull request when the web client's first-load JavaScript grows past its
 * budget. Reads the Vite manifest of a finished `apps/web` client build (run
 * `vite build` first) and measures the entry chunk plus everything it imports
 * statically, which is what every page downloads before it can run. Dynamic
 * imports are left out on purpose: they load on demand.
 *
 * The check runs on pull requests (`.github/workflows/bundle.yml`). The Worker
 * upload cap is a different, deploy-time check (`check-web-size.ts`).
 */
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

const CLIENT_DIRECTORY = "apps/web/dist/client";
const MANIFEST = join(CLIENT_DIRECTORY, ".vite", "manifest.json");

/** gzip KiB. Set just above the measured size, so a regression is caught and a
 * small change is not. Raise it in the same commit as the change that grows it. */
// 200 -> 201 with the snapshot page changes (#1279): the entry chunk measured 200.2 on main at e3176f98a5, just over the old line.
// 201 -> 238 with the Phosphor icons: the bundler folds ~50 small shared chunks into the entry since then (87 -> 38 chunks). What a page loads
// first went down with it, from 597 to 590, and that is the number to watch.
// 238 -> 239 with the phone menu on every page: it shares the chat's thread list, so the bundler splits 13 more shared chunks, and the entry holds
// the names of all chunks for preloading (237.7 -> 238.1). None of the menu's code is in the entry, and what a page loads first stays at 592.
// 239 -> 240 with the covers of private details while a screen is shared: whether hiding is on must be known before the first value is drawn, so the
// switch and the empty covers are in the entry (+0.6, 239.1 measured). The covers themselves, the sign and the shortcut load on demand.
// 240 -> 132 with the consent code loading after the page: `@c15t/*` (~87 KiB) is in a chunk of its own that the app loads once it has
// appeared (`src/lib/consent/consent-host.tsx`). 218.6 -> 131.3 measured; the rest of the way from 240 is the provider logo sheet, which left
// the entry before this (#2338). Nothing eagerly loaded may import `@c15t/*`.
const ENTRY_GZIP_BUDGET_KIB = 132;
// 600 -> 675 with the dependency refresh (#589): c15t 3 (@c15t/core + schema, ~+30),
// posthog-js 1.447 (~+14), TanStack Start's createServerFn as its own chunk (+11), and
// ~25 of small shared chunks the new chunk split hoists into the first load.
// 675 -> 676 with the countdown toast (#653): the card, its toast classes and the footer add ~0.2 KiB.
// 676 -> 677 with the use-case pages: their routes, copy and index card add ~0.4 KiB to the first load.
// 677 -> 678 with the add-project picker: its native-bridge check and the thread list's store state add ~0.1 KiB,
// but the CI build measured 677.0 for this change, just over the old line.
// 678 -> 485 with the consent code loading after the page: 573.6 -> 484.3 measured.
// 485 -> 486 after several small additions, the last the upload limits of large documents (~0.1 KiB): 485.2 measured.
// 486 -> 395 with Base UI in two chunks (`apps/web/vite.config.ts`): the first page loads the button and two providers of it, not all of it (485 -> 382
// measured). Jumping by ~100 means that something the first page imports needs another Base UI component: load that on demand.
const CLOSURE_GZIP_BUDGET_KIB = 395;

interface ManifestChunk {
    file: string;
    imports?: string[];
    isEntry?: boolean;
}

const manifest = JSON.parse(readFileSync(MANIFEST, "utf8")) as Record<string, ManifestChunk>;
const entryKey = Object.keys(manifest).find((key) => manifest[key]?.isEntry);

if (!entryKey) {
    throw new Error(`No entry chunk in ${MANIFEST}. Run \`vite build\` in apps/web first.`);
}

const gzipKiB = (file: string): number => gzipSync(readFileSync(join(CLIENT_DIRECTORY, file))).length / 1024;

const closure = new Set<string>();
const visit = (key: string): void => {
    const chunk = manifest[key];

    if (!chunk || closure.has(key)) {
        return;
    }

    closure.add(key);

    for (const imported of chunk.imports ?? []) {
        visit(imported);
    }
};

visit(entryKey);

const entryGzip = gzipKiB(manifest[entryKey]!.file);
const closureGzip = [...closure].reduce((sum, key) => sum + gzipKiB(manifest[key]!.file), 0);

const rows = [
    ["Entry chunk (gzip)", entryGzip, ENTRY_GZIP_BUDGET_KIB],
    [`Static closure, ${String(closure.size)} chunks (gzip)`, closureGzip, CLOSURE_GZIP_BUDGET_KIB],
] as const;

const table = [
    "| Measure | Size (KiB gzip) | Budget (KiB gzip) | Status |",
    "| --- | ---: | ---: | --- |",
    ...rows.map(([label, size, budget]) => `| ${label} | ${size.toFixed(1)} | ${String(budget)} | ${size > budget ? "over budget" : "ok"} |`),
].join("\n");

console.log(table);

if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `## Web client bundle\n\n${table}\n`);
}

const overBudget = rows.filter(([, size, budget]) => size > budget);

if (overBudget.length > 0) {
    console.error(`Web client bundle is over budget: ${overBudget.map(([label]) => label).join("; ")}.`);
    process.exit(1);
}
