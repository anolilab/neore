// Fetches what `upstream.json` pins and the repository does not hold: the engine's source and its models.
//
//   node fetch.mjs source            → vendor/tinyasr, where Cargo.toml looks for it
//   node fetch.mjs models <folder>   → the unpacked models, as the helper reads them
//
// File by file and not with git, whose history of the models is about 2 GB.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

import { check, download, place } from "./download.mjs";

const AT_ONCE = 4;
// Four packs of 30 MB share the line: this is enough at 1.5 Mbit/s.
const MODEL_TIMEOUT_MS = 15 * 60_000;

const root = fileURLToPath(new URL(".", import.meta.url));
const upstream = JSON.parse(readFileSync(path.join(root, "upstream.json"), "utf8"));
const raw = `${upstream.repository.replace("https://github.com/", "https://raw.githubusercontent.com/")}/${upstream.commit}`;

const fetchSource = async ([name, sha256]) => {
    await place(path.join(root, "vendor", "tinyasr", name), { sha256 }, async () => check(name, await download(`${raw}/${name}`), { sha256 }));
};

const fetchModel = async (folder, [name, model]) => {
    await place(path.join(folder, name), model, async () => {
        const packed = check(`${name}.gz`, await download(`${raw}/models/${name}.gz`, MODEL_TIMEOUT_MS), model.download);

        return check(name, gunzipSync(packed, { maxOutputLength: model.bytes }), model);
    });
};

const [what, folder] = process.argv.slice(2);
let jobs;

if (what === "source") {
    jobs = Object.entries(upstream.source).map((entry) => () => fetchSource(entry));
} else if (what === "models" && folder !== undefined) {
    jobs = Object.entries(upstream.models).map((entry) => () => fetchModel(path.resolve(folder), entry));
} else {
    throw new Error("usage: node fetch.mjs source | models <folder>");
}

await Promise.all(
    Array.from({ length: AT_ONCE }, async () => {
        for (let job = jobs.shift(); job !== undefined; job = jobs.shift()) {
            await job();
        }
    }),
);
