// Runs the check of a first-party task (Track C) on more than its reference answer: the untouched tree and the reference (the basic proof), and the cases the task
// folder lists in `variants/variants.json`, each a folder of files laid over a base. A differently written correct answer must pass; a plausible wrong one (the fix at
// the symptom only, a test edited, the expected value written into the code) must fail. A case that does not behave as its entry says exits the script with 1.
//
//   node evals/coding/real/c-variants.mjs <task id>...                       (every task of the pilot's hard set when none is named)
//   EVAL_CHECK_IMAGE=neore-h2h-check node evals/coding/real/c-variants.mjs <task id>   (the check inside the image, as the pilot's agents' checks run)
//
// `variants/variants.json`: `{ "<case>": { "base": "setup" | "solution", "expect": "pass" | "fail", "why": "<one sentence>", "delete": ["<file to remove>"] } }`;
// the files of `variants/<case>/` are copied over the base (the repository, the task's `setup/`, and for "solution" the reference answer).
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const coding = path.join(here, "..");
const SENTINEL = "EVAL-CHECK-PASSED";
const scratch = path.join(homedir(), ".t3", "scratch", "harder-eval-src");

mkdirSync(scratch, { recursive: true });

const check = (taskDir, workdir) => {
    const nonce = randomUUID();
    const result = spawnSync("node", [path.join(here, "check.mjs")], {
        cwd: workdir,
        encoding: "utf8",
        env: { ...process.env, EVAL_NONCE: nonce, EVAL_TASK_DIR: taskDir, EVAL_WORKDIR: workdir },
        maxBuffer: 16 * 1024 * 1024,
        timeout: 900_000,
    });
    const text = `${result.stdout}${result.stderr}`;

    return {
        passed: result.status === 0 && result.stdout.trimEnd().split("\n").at(-1) === `${SENTINEL} ${nonce}`,
        reason: text.split("\n").find((line) => /^(real check|FAILED|rule )/u.test(line)) ?? text.trim().split("\n").at(-1) ?? "",
    };
};

const runCase = (id, name, entry) => {
    const taskDir = path.join(coding, "tasks", id);
    const meta = JSON.parse(readFileSync(path.join(taskDir, "task.json"), "utf8"));
    const work = mkdtempSync(path.join(scratch, `${id}-${name}-`));

    try {
        cpSync(path.join(coding, "repos", meta.repo), work, { recursive: true });

        if (existsSync(path.join(taskDir, "setup"))) {
            cpSync(path.join(taskDir, "setup"), work, { recursive: true });
        }

        if (entry.base === "solution") {
            cpSync(path.join(taskDir, "solution"), work, { recursive: true });
        }

        const overlay = path.join(taskDir, "variants", name);

        if (existsSync(overlay)) {
            cpSync(overlay, work, { recursive: true });
        }

        for (const gone of entry.delete ?? []) {
            rmSync(path.join(work, gone), { force: true, recursive: true });
        }

        const result = check(taskDir, work);
        const ok = result.passed === (entry.expect === "pass");

        console.log(`${ok ? "ok  " : "BAD "} ${id} / ${name}: ${result.passed ? "PASSED" : "FAILED"} (expected ${entry.expect}) ${result.passed ? "" : result.reason.slice(0, 150)}`);

        return ok;
    } finally {
        rmSync(work, { force: true, recursive: true });
    }
};

const ids = process.argv.slice(2);
let bad = 0;

for (const id of ids) {
    const file = path.join(coding, "tasks", id, "variants", "variants.json");
    const listed = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
    const cases = { untouched: { base: "setup", expect: "fail" }, reference: { base: "solution", expect: "pass" }, ...listed };

    for (const [name, entry] of Object.entries(cases)) {
        if (!runCase(id, name, entry)) {
            bad += 1;
        }
    }
}

console.log(bad === 0 ? "every case behaves as stated" : `${String(bad)} case(s) do not behave as stated`);
process.exit(bad === 0 ? 0 : 1);
