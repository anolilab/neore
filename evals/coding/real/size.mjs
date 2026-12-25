// The size check of Track B: how much readable text (source, tests, documentation) a repository holds, so that a session which explores it before its first edit is long enough
// to need folding and compaction. A repository enters Track B only with at least 800 KB of it.
//
//   node evals/coding/real/size.mjs <folder> [--min-kb 800]
//
// Prints the bytes by kind and an estimate of tokens at three bytes to a token (the first-party agent's own estimate). Exit 1 below the minimum.
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const BYTES_PER_TOKEN = 3;
export const MINIMUM_BYTES = 800 * 1024;

const SKIPPED = new Set([".git", "node_modules", "target", "vendor", "__pycache__", "dist", "build"]);
const KINDS = [
    ["docs", /\.(md|rst|txt|adoc)$/u],
    ["tests", /(^|\/)(tests?|spec)\/|_test\.(go|py|rs)$|(^|\/)test_[^/]*\.py$/u],
    ["source", /\.(go|py|rs|ts|tsx|js|mjs|c|h|cc|cpp|java|rb)$/u],
];

/** Bytes of readable text by kind, for a folder: files that are not valid UTF-8 text or that are links are left out. */
export const measure = (folder, base = folder, totals = { docs: 0, files: 0, source: 0, tests: 0 }) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
        const file = path.join(folder, entry.name);

        if (entry.isDirectory()) {
            if (!SKIPPED.has(entry.name)) {
                measure(file, base, totals);
            }

            continue;
        }

        const name = path.relative(base, file).split(path.sep).join("/");
        const kind = KINDS.find(([, pattern]) => pattern.test(name))?.[0];

        if (kind === undefined || lstatSync(file).isSymbolicLink()) {
            continue;
        }

        const bytes = readFileSync(file);

        if (bytes.includes(0)) {
            continue;
        }

        totals[kind] += bytes.length;
        totals.files += 1;
    }

    return totals;
};

export const summarize = (totals) => {
    const bytes = totals.docs + totals.source + totals.tests;

    return { ...totals, bytes, tokens: Math.round(bytes / BYTES_PER_TOKEN) };
};

const main = () => {
    const [folder, flag, kb] = process.argv.slice(2);

    if (folder === undefined) {
        throw new Error("usage: size.mjs <folder> [--min-kb 800]");
    }

    const minimum = flag === "--min-kb" ? Number(kb) * 1024 : MINIMUM_BYTES;
    const result = summarize(measure(folder));

    process.stdout.write(
        `${JSON.stringify(result)}\n${result.bytes >= minimum ? "enough" : "TOO SMALL"}: ${String(Math.round(result.bytes / 1024))} KB of readable text, about ${String(result.tokens)} tokens (at least ${String(Math.round(minimum / 1024))} KB wanted)\n`,
    );
    process.exitCode = result.bytes >= minimum ? 0 : 1;
};

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main();
}
