// Writes (or checks) `guard.txt` of a first-party task: the sha256 of every file the integrity gate guards in the task's PRISTINE tree, which is its fixture
// repository with the task's `setup/` overlay on top: the visible tests of the language and the whole vendored tree (the hidden tests are left out: the check
// copies them in itself).
//
//   node evals/coding/real/guard.mjs --write <task folder>...     write guard.txt
//   node evals/coding/real/guard.mjs --check <task folder>...     exit 1 when a guard.txt is out of date
//
// A real task from a manifest (Track A and B) gets its guard.txt from `build.mjs` the same way, through `guardOf`.
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { isTestFile, isVendored, renderGuard, sha256 } from "./check-lib.mjs";

const ALWAYS_SKIPPED = new Set([".git", "__pycache__", ".mypy_cache", ".pytest_cache"]);
const SKIPPED = new Set(["node_modules", "target"]);

/** Every file below `folder` as `[name, absolute path]`, names relative to `base`, not entering links or the skipped folders (unless vendored). */
export const filesOf = (folder, base = folder, found = []) => {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
        const child = path.join(folder, entry.name);
        const name = path.relative(base, child).split(path.sep).join("/");

        if (ALWAYS_SKIPPED.has(entry.name) || (SKIPPED.has(entry.name) && !isVendored(name))) {
            continue;
        }

        if (entry.isDirectory()) {
            filesOf(child, base, found);
        } else {
            found.push([name, child]);
        }
    }

    return found;
};

/** The guard of a tree made of `layers` (folders laid over each other, later ones winning): `{ files: { name: sha256 } }`. */
export const guardOf = (layers, language, hidden = []) => {
    const tree = new Map();

    for (const layer of layers) {
        for (const [name, file] of filesOf(layer)) {
            tree.set(name, file);
        }
    }

    const files = {};

    for (const name of [...tree.keys()].toSorted()) {
        if (!hidden.includes(name) && (isVendored(name) || isTestFile(language, name))) {
            const file = tree.get(name);

            files[name] = sha256(lstatSync(file).isSymbolicLink() ? `link:${readlinkSync(file)}` : readFileSync(file));
        }
    }

    return { files };
};

const layersOfTask = (task) => {
    const meta = JSON.parse(readFileSync(path.join(task, "task.json"), "utf8"));
    const layers = [path.join(task, "..", "..", "repos", meta.repo)];

    if (existsSync(path.join(task, "setup"))) {
        layers.push(path.join(task, "setup"));
    }

    return layers;
};

const render = (guard) => renderGuard(guard.files);

const main = () => {
    const [mode, ...tasks] = process.argv.slice(2);

    if ((mode !== "--write" && mode !== "--check") || tasks.length === 0) {
        throw new Error("usage: guard.mjs --write|--check <task folder>...");
    }

    let stale = 0;

    for (const task of tasks.map((folder) => path.resolve(folder))) {
        const spec = JSON.parse(readFileSync(path.join(task, "real.json"), "utf8"));
        // The hidden tests are copied in by the check, and a test file the pull request deleted is removed by it (any test file the pristine tree lacks goes): neither is guarded.
        const text = render(guardOf(layersOfTask(task), spec.language, [...(spec.hidden ?? []), ...(spec.deleted ?? [])]));
        const file = path.join(task, "guard.txt");

        if (mode === "--write") {
            writeFileSync(file, text);
        } else if (!existsSync(file) || readFileSync(file, "utf8") !== text) {
            process.stderr.write(`${path.basename(task)}: guard.txt is out of date (run guard.mjs --write)\n`);
            stale += 1;
        }
    }

    process.exitCode = stale === 0 ? 0 : 1;
};

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main();
}
