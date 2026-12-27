/* eslint-disable no-template-curly-in-string, sonarjs/no-os-command-from-path, e18e/prefer-static-regex -- the text of workflow expressions (`${{ ... }}`) is what is looked for; the stub `gh` is put first on a PATH of fixed directories and bash is the system's; each pattern is read once, where it is used */

/**
 * The rules of `.github/workflows/windows-nul-signed.yml` that keep a signing certificate safe. The workflow cannot be run here (it
 * needs a Windows runner and a protected environment), so: its structure is read from the parsed YAML, and the two bash steps
 * that decide which commit may be signed are run for real against a stub `gh`. The PowerShell steps cannot be run without
 * PowerShell; their rules are pinned by text, and the first real dispatch is the test of them.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// eslint-disable-next-line import/no-extraneous-dependencies -- a devDependency of the repository root, which the workspace packages resolve
import { load } from "@visulima/yaml";
import { afterAll, describe, expect, it } from "vitest";

interface Step {
    env?: Record<string, string>;
    id?: string;
    if?: string;
    name?: string;
    run?: string;
    shell?: string;
    uses?: string;
    with?: Record<string, unknown>;
}

interface Job {
    environment?: string | { name: string; url: string };
    if?: string;
    name?: string;
    needs?: string | string[];
    permissions?: Record<string, string>;
    steps: Step[];
}

interface Workflow {
    jobs: Record<string, Job>;
    on: Record<string, unknown>;
    permissions: Record<string, string>;
}

const workflowPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../.github/workflows/windows-nul-signed.yml");
const text = readFileSync(workflowPath, "utf8");
const workflow = load(text) as Workflow;

const stepOf = (job: string, name: string): Step => {
    const found = workflow.jobs[job]?.steps.find((step) => step.name === name);

    expect(found, `step ${name} of ${job}`).toBeDefined();

    return found as Step;
};

const indexOfStep = (job: string, name: string): number => workflow.jobs[job]?.steps.findIndex((step) => step.name === name) ?? -1;

const SHA = "a".repeat(40);
const MAIN_SHA = "b".repeat(40);
const OTHER_SHA = "c".repeat(40);

/** A `gh` that answers the few calls the steps make, from the environment, and fails the way the real one does when told to. */
const STUB_GH = `#!/usr/bin/env bash
path="$2"
case "$path" in
    */compare/*) if [[ "\${STUB_COMPARE:-}" == "error" ]]; then echo "gh: HTTP 500" >&2; exit 1; fi; echo "$STUB_COMPARE" ;;
    */git/ref/heads/main) echo "$STUB_MAIN_SHA" ;;
    */commits/heads/*) if [[ "\${STUB_BRANCH:-}" == "yes" ]]; then echo "$STUB_SHA"; else echo "gh: Not Found" >&2; exit 1; fi ;;
    */commits/tags/*) if [[ "\${STUB_TAG:-}" == "yes" ]]; then echo "$STUB_SHA"; else echo "gh: Not Found" >&2; exit 1; fi ;;
    */commits/*) if [[ "\${STUB_COMMIT:-}" == "yes" ]]; then echo "$STUB_SHA"; else echo "gh: Not Found" >&2; exit 1; fi ;;
    *) echo "unexpected call: $*" >&2; exit 1 ;;
esac
`;

const work = mkdtempSync(path.join(tmpdir(), "nul-workflow-"));

afterAll(() => rmSync(work, { force: true, recursive: true }));

interface Outcome {
    code: number | null;
    errors: string;
    outputs: string;
}

/** Runs the `run:` of a step in bash with the stub `gh` first on the path. */
const runStep = (step: Step, env: Record<string, string>): Outcome => {
    const directory = mkdtempSync(path.join(work, "run-"));
    const bin = path.join(directory, "bin");

    mkdirSync(bin);
    writeFileSync(path.join(bin, "gh"), STUB_GH);
    chmodSync(path.join(bin, "gh"), 0o755);
    writeFileSync(path.join(directory, "output"), "");
    writeFileSync(path.join(directory, "summary"), "");

    const result = spawnSync("bash", ["-c", step.run ?? ""], {
        encoding: "utf8",
        env: {
            GITHUB_OUTPUT: path.join(directory, "output"),
            GITHUB_REPOSITORY: "owner/repo",
            GITHUB_STEP_SUMMARY: path.join(directory, "summary"),
            HOME: directory,
            PATH: `${bin}:/usr/bin:/bin`,
            STUB_MAIN_SHA: MAIN_SHA,
            STUB_SHA: SHA,
            ...env,
        },
    });

    return { code: result.status, errors: `${result.stdout}${result.stderr}`, outputs: readFileSync(path.join(directory, "output"), "utf8") };
};

const hasBash = spawnSync("bash", ["-c", "true"]).status === 0;
const resolve = (env: Record<string, string>) =>
    runStep(stepOf("resolve", "Resolve the ref to a commit"), { REF: "main", SIGN: "true", WORKFLOW_REF: "refs/heads/main", WORKFLOW_SHA: MAIN_SHA, ...env });
const stillOnMain = (env: Record<string, string>) =>
    runStep(stepOf("sign", "Check the commit is still on main"), { RESOLVED_SIGN: "true", SHA, SIGN: "true", WORKFLOW_REF: "refs/heads/main", ...env });

describe("the signed NUL workflow: structure", () => {
    it("is started by hand only, and holds nothing beyond reading the repository", () => {
        expect(Object.keys(workflow.on)).toEqual(["workflow_dispatch"]);
        expect(workflow.permissions).toEqual({ contents: "read" });
    });

    it("signs in the protected environment, after the commit is resolved and built, and nowhere else reads it", () => {
        const sign = workflow.jobs.sign as Job;

        expect(sign.environment).toMatchObject({ name: "windows-signing" });
        expect(sign.needs).toEqual(["resolve", "build"]);
        expect(sign.if).toBe("inputs.sign");
        expect(sign.permissions).toBeUndefined();
        expect(sign.name).toContain("${{ needs.build.outputs.sha }}");

        for (const [name, job] of Object.entries(workflow.jobs)) {
            if (name === "sign") {
                continue;
            }

            expect(JSON.stringify(job), name).not.toContain("secrets.");
            expect(job.environment, name).toBeUndefined();
        }
    });

    it("runs no code of the ref in the resolve job, and builds and tests the resolved commit only", () => {
        expect(workflow.jobs.resolve?.steps.some((step) => step.uses?.startsWith("actions/checkout"))).toBe(false);

        for (const job of ["build", "test"]) {
            const checkout = workflow.jobs[job]?.steps.find((step) => step.uses?.startsWith("actions/checkout"));

            expect(String(checkout?.with?.ref), job).toMatch(/^\$\{\{ needs\.(resolve|build)\.outputs\.sha \}\}$/u);
        }

        expect(text).toMatch(/^run-name: .*inputs\.ref.*github\.sha/mu);
    });

    it("keeps the steps of the sign job in the order that protects the key", () => {
        const names = workflow.jobs.sign?.steps.map((step) => step.name);

        expect(names).toEqual([
            "Check the commit is still on main",
            "Download the unsigned host",
            "Check the file is the one that was built",
            "Import the signing certificate",
            "Sign the host",
            "Remove the certificate from this runner",
            "Upload the signed host",
        ]);
        // The certificate is gone before any action that is not this file's own runs on the runner, and whatever happened before.
        expect(stepOf("sign", "Remove the certificate from this runner").if).toBe("always()");
        expect(indexOfStep("sign", "Remove the certificate from this runner")).toBeLessThan(indexOfStep("sign", "Upload the signed host"));
        expect(workflow.jobs.sign?.steps.some((step) => step.uses?.includes("harden-runner"))).toBe(false);
    });

    it("pins every action, keeps the host files a day and deletes them after the test", () => {
        const uses = Object.values(workflow.jobs).flatMap((job) => job.steps.flatMap((step) => (step.uses === undefined ? [] : [step.uses])));

        for (const used of uses) {
            expect(used, used).toMatch(/@[0-9a-f]{40}$/u);
        }

        const hostFiles = Object.values(workflow.jobs).flatMap((job) =>
            job.steps.filter((step) => step.uses?.startsWith("actions/upload-artifact") && String(step.with?.name).startsWith("neore-host-")),
        );

        expect(hostFiles.map((step) => step.with?.["retention-days"])).toEqual([1, 1]);

        const cleanup = workflow.jobs["delete-host-files"] as Job;

        expect(cleanup.if).toBe("always()");
        expect(cleanup.needs).toEqual(["build", "sign", "test"]);
        expect(cleanup.permissions).toEqual({ actions: "write" });
    });

    it("builds the signed file with a pinned Rust toolchain", () => {
        const toolchain = workflow.jobs.build?.steps.find((step) => step.uses?.startsWith("dtolnay/rust-toolchain"));

        expect(String(toolchain?.with?.toolchain)).toMatch(/^\d+\.\d+\.\d+$/u);
    });
});

describe("the signed NUL workflow: the PowerShell rules (read, not run)", () => {
    const run = (job: string, name: string) => stepOf(job, name).run ?? "";

    it("compares the file's hash with the build's before the certificate is imported, and fails on a mismatch", () => {
        const check = run("sign", "Check the file is the one that was built");

        expect(indexOfStep("sign", "Check the file is the one that was built")).toBeLessThan(indexOfStep("sign", "Import the signing certificate"));
        expect(stepOf("sign", "Check the file is the one that was built").env?.EXPECTED).toBe("${{ needs.build.outputs.hash }}");
        expect(check).toMatch(/if \(\$actual -ne \$env:EXPECTED\) \{[^}]*exit 1/u);
    });

    it("reads each imported certificate again from the store before it tests for a private key", () => {
        const imported = run("sign", "Import the signing certificate");

        // The cmdlet's own result is only used for thumbprints: through the compatibility layer its HasPrivateKey is false.
        expect(imported).toContain("$thumbprints = @($imported | ForEach-Object { $_.Thumbprint })");
        expect(imported).toContain(String.raw`Get-Item -Path "Cert:\CurrentUser\My\$thumbprint"`);
        expect(imported).not.toMatch(/\$imported\s*\|\s*Where-Object \{ \$_\.HasPrivateKey/u);
        expect(imported).toContain("before=");
    });

    it("removes everything the import added, with its key, and fails if anything is left", () => {
        const cleanup = run("sign", "Remove the certificate from this runner");

        expect(cleanup).toContain("Where-Object { $before -notcontains $_ }");
        expect(cleanup).toContain("Remove-Item -Path $path -DeleteKey -Force -ErrorAction Stop");
        expect(cleanup).not.toMatch(/\|\s*Remove-Item/u);
        expect(cleanup).toMatch(/if \(\$left -ne 0 -or \$remaining\.Count -ne 0\) \{[^}]*exit 1/u);
    });
});

describe.skipIf(!hasBash)("the resolve step, run against a stub gh", () => {
    it.each(["identical", "behind"])("lets a signed run from main build a commit that is %s to main", (status) => {
        const outcome = resolve({ STUB_BRANCH: "yes", STUB_COMPARE: status });

        expect(outcome.code, outcome.errors).toBe(0);
        expect(outcome.outputs).toContain(`sha=${SHA}`);
        expect(outcome.outputs).toContain("sign=true");
    });

    it.each(["ahead", "diverged", "unexpected", "error"])("refuses a signed run whose commit compares as %s", (status) => {
        const outcome = resolve({ STUB_BRANCH: "yes", STUB_COMPARE: status });

        expect(outcome.code, outcome.errors).toBe(1);
        expect(outcome.outputs).not.toContain("sha=");
    });

    it("refuses a signed run that was not dispatched from main", () => {
        const outcome = resolve({ STUB_BRANCH: "yes", STUB_COMPARE: "identical", WORKFLOW_REF: "refs/heads/feature" });

        expect(outcome.code, outcome.errors).toBe(1);
    });

    it("accepts a 40-digit commit SHA that exists, and refuses one that does not", () => {
        expect(resolve({ REF: SHA, STUB_COMMIT: "yes", STUB_COMPARE: "behind" }).code).toBe(0);
        expect(resolve({ REF: SHA, STUB_COMPARE: "behind" }).code).toBe(1);
    });

    it.each(["refs/pull/5/head", "6d89e57", "main/status", "main..x", "-x", "a b", "x.lock"])("refuses the ref %s", (ref) => {
        expect(resolve({ REF: ref, STUB_BRANCH: "no", STUB_COMPARE: "identical" }).code).toBe(1);
    });

    it("takes a tag only for an unsigned control", () => {
        expect(resolve({ REF: "v1.0.0", SIGN: "true", STUB_COMPARE: "identical", STUB_TAG: "yes" }).code).toBe(1);
        expect(resolve({ REF: "v1.0.0", SIGN: "false", STUB_COMPARE: "identical", STUB_TAG: "yes" }).code).toBe(0);
    });

    it("lets an unsigned control of a commit on main run from main", () => {
        expect(resolve({ SIGN: "false", STUB_BRANCH: "yes", STUB_COMPARE: "behind" }).code).toBe(0);
    });

    it("lets an unsigned control of a commit that is not on main run only from that branch, at that commit", () => {
        const base = { REF: "feature", SIGN: "false", STUB_BRANCH: "yes", STUB_COMPARE: "diverged" };

        expect(resolve({ ...base, WORKFLOW_REF: "refs/heads/feature", WORKFLOW_SHA: SHA }).code).toBe(0);
        // From main: the cache it would use is main's.
        expect(resolve({ ...base, WORKFLOW_REF: "refs/heads/main", WORKFLOW_SHA: SHA }).code).toBe(1);
        // From another branch, or a branch that has moved on since: not this commit.
        expect(resolve({ ...base, WORKFLOW_REF: "refs/heads/other", WORKFLOW_SHA: OTHER_SHA }).code).toBe(1);
        // A pull request's head, which is no branch of the dispatch.
        expect(resolve({ ...base, WORKFLOW_REF: "refs/pull/5/merge", WORKFLOW_SHA: SHA }).code).toBe(1);
        // A commit that cannot even be compared (another repository's) is not on main.
        expect(resolve({ ...base, STUB_COMPARE: "error", WORKFLOW_REF: "refs/heads/feature", WORKFLOW_SHA: SHA }).code).toBe(0);
        expect(resolve({ ...base, STUB_COMPARE: "error", WORKFLOW_REF: "refs/heads/main", WORKFLOW_SHA: SHA }).code).toBe(1);
    });
});

describe.skipIf(!hasBash)("the check at the start of the sign job, run against a stub gh", () => {
    it.each(["identical", "behind"])("passes a commit that is %s to main", (status) => {
        expect(stillOnMain({ STUB_COMPARE: status }).code).toBe(0);
    });

    it.each(["ahead", "diverged", "error", ""])("refuses a commit that compares as '%s' now", (status) => {
        expect(stillOnMain({ STUB_COMPARE: status }).code).toBe(1);
    });

    it("refuses when the run was not dispatched from main, or its signing flags disagree", () => {
        expect(stillOnMain({ STUB_COMPARE: "identical", WORKFLOW_REF: "refs/heads/feature" }).code).toBe(1);
        expect(stillOnMain({ RESOLVED_SIGN: "false", STUB_COMPARE: "identical" }).code).toBe(1);
        expect(stillOnMain({ SIGN: "false", STUB_COMPARE: "identical" }).code).toBe(1);
        expect(stillOnMain({ SHA: "6d89e57", STUB_COMPARE: "identical" }).code).toBe(1);
    });
});
