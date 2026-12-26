// The key scan of run.sh (`leak_scan`): a string of the shape of an API key is caught, and a help text that only names the prefix is not.
// The strings are built here from parts, so that this file does not match the scan it tests (the scan reads this folder).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = readFileSync(path.join(here, "run.sh"), "utf8");
const start = script.indexOf("leak_scan() {");
const end = script.indexOf("\n}\n", start) + 3;
const scan = script.slice(start, end);

const prefix = ["sk", "ant"].join("-");
const synthetic = `${prefix}-api03-${"AbC_d-0123456789".repeat(2)}`;

const run = (content) => {
    const root = mkdtempSync(path.join(tmpdir(), "h2h-scan-"));
    const out = path.join(root, "out");
    const folder = path.join(root, "here");

    mkdirSync(out);
    mkdirSync(folder);
    writeFileSync(path.join(out, "main.mjs"), content);

    try {
        return spawnSync("sh", ["-c", `out='${out}'; here='${folder}'; ${scan}\nleak_scan "test"`], { encoding: "utf8" });
    } finally {
        rmSync(root, { force: true, recursive: true });
    }
};

test("a synthetic key-shaped string is caught", () => {
    const result = run(`const a = "${synthetic}";\n`);

    assert.equal(result.status, 5);
    assert.match(result.stderr, /looks like an API key/u);
});

test("a key-shaped string in a binary file is caught too", () => {
    assert.equal(run(`\u0000\u0001${synthetic}\u0000`).status, 5);
});

test("a help text that names the prefix is not", () => {
    const help = `"\`sk-…\`, \`sk-proj-…\`, \`${prefix}-…\`"`;

    assert.equal(run(`const help = ${help};\n`).status, 0);
    assert.equal(run(`the prefix ${prefix}- and ${prefix}-api03-short\n`).status, 0);
});
