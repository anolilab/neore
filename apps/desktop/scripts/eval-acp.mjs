// `pnpm --filter @neore/desktop eval:acp`: the coding eval as a plain program. The sources import each other without file
// extensions, which Node cannot resolve, so `src/acp/eval/main.ts` is bundled with esbuild into a temporary folder and run from there.
// Settings come from environment variables (see `src/acp/eval/command.ts`); the exit code is the eval's.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import * as esbuild from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const folder = mkdtempSync(path.join(tmpdir(), "neore-eval-bundle-"));
const outfile = path.join(folder, "main.mjs");

// A bundled file's `import.meta.url` would be the bundle's. Each source keeps its own, because it finds its neighbours by it.
const keepOwnUrl = {
    name: "keep-own-url",
    setup(build) {
        // eslint-disable-next-line require-unicode-regexp -- esbuild hands the pattern to Go, whose engine takes no `u` flag
        build.onLoad({ filter: /\.(?:ts|mjs)$/ }, (args) => {
            const text = readFileSync(args.path, "utf8");

            if (!text.includes("import.meta.url")) {
                return undefined;
            }

            return {
                contents: text.replaceAll("import.meta.url", JSON.stringify(pathToFileURL(args.path).href)),
                loader: args.path.endsWith(".ts") ? "ts" : "js",
            };
        });
    },
};

try {
    await esbuild.build({
        banner: { js: 'import { createRequire as __createRequire } from "node:module"; const require = __createRequire(import.meta.url);' },
        bundle: true,
        entryPoints: [path.join(root, "src/acp/eval/main.ts")],
        format: "esm",
        logLevel: "warning",
        outfile,
        platform: "node",
        plugins: [keepOwnUrl],
        target: "node22",
    });

    await import(pathToFileURL(outfile).href);
} finally {
    rmSync(folder, { force: true, recursive: true });
}
