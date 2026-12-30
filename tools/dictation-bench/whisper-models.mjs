// Downloads the whisper.cpp models the app offers, as `apps/desktop/src/dictation/catalog.ts` pins them: the benchmark measures the files
// people get. The catalog is read as text, since a build machine runs this before any install.
//
//   node whisper-models.mjs <folder> <id>...        (the ids of the catalog, for example small)
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { check, download, place } from "../../packages/dictation-tinyasr/download.mjs";

const TIMEOUT_MS = 900_000;

const catalog = readFileSync(fileURLToPath(new URL("../../apps/desktop/src/dictation/catalog.ts", import.meta.url)), "utf8");
const revision = /const MODEL_REVISION = "([0-9a-f]{40})"/u.exec(catalog)?.[1];
const specs = [...catalog.matchAll(/ModelSpec = \{([\s\S]*?)\n\};/gu)].map(([, spec]) => {
    const text = (name) => new RegExp(String.raw`\b${name}: "([^"]+)"`, "u").exec(spec)?.[1];

    return { bytes: Number(/\bbytes: ([\d_]+)/u.exec(spec)?.[1]?.replaceAll("_", "")), file: text("file"), id: text("id"), sha256: text("sha256") };
});

const [folder, ...ids] = process.argv.slice(2);

if (folder === undefined || ids.length === 0) {
    throw new Error("usage: node whisper-models.mjs <folder> <id>...");
}

for (const id of ids) {
    const spec = specs.find((candidate) => candidate.id === id);

    if (revision === undefined || spec?.file === undefined || spec.sha256 === undefined || !(spec.bytes > 0)) {
        throw new Error(`no model ${id} in catalog.ts`);
    }

    const url = `https://huggingface.co/ggerganov/whisper.cpp/resolve/${revision}/${spec.file}`;

    await place(path.join(folder, spec.file), spec, async () => check(spec.file, await download(url, TIMEOUT_MS), spec));
}
