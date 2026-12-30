// Downloads the whisper.cpp models the app offers, by the app's own pins (`whisper-models.json`): the benchmark measures the files people get.
//
//   node whisper-models.mjs <folder> <id>...        (for example small)
import { readFileSync } from "node:fs";
import path from "node:path";

import { check, download, place } from "../../packages/dictation-tinyasr/download.mjs";

const TIMEOUT_MS = 15 * 60_000;

const { models, repository, revision } = JSON.parse(readFileSync(new URL("../../apps/desktop/src/dictation/whisper-models.json", import.meta.url), "utf8"));
const [folder, ...ids] = process.argv.slice(2);

if (folder === undefined || ids.length === 0) {
    throw new Error("usage: node whisper-models.mjs <folder> <id>...");
}

for (const id of ids) {
    const model = models[id];

    if (model === undefined) {
        throw new Error(`no model ${id} in whisper-models.json: ${Object.keys(models).join(", ")}`);
    }

    await place(path.join(folder, model.file), model, async () =>
        check(model.file, await download(`${repository}/resolve/${revision}/${model.file}`, TIMEOUT_MS), model),
    );
}
