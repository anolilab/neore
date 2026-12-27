/* eslint-disable no-template-curly-in-string -- the text of workflow expressions (`${{ ... }}`, `${var}`) is what these tests look for */

/**
 * The rules of `.github/workflows/windows-nul-signed.yml` that keep a signing certificate safe, read from its text: nothing here can
 * run the workflow (it needs a Windows runner and a protected environment), so a change that drops one of them fails here instead.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const workflowPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../../.github/workflows/windows-nul-signed.yml");
const workflow = readFileSync(workflowPath, "utf8");
const NEXT_JOB = /^ {4}[a-z][a-z-]*:$/mu;
const INPUT_REF_CHECKOUT = /ref: "\$\{\{ inputs\.ref \}\}"/u;
const RUN_NAME = /^run-name: .*inputs\.ref.*github\.sha/mu;
const COMPARE_STATUS = /"\$status" != "identical" && "\$status" != "behind"/u;
const PIPED_REMOVE = /\|\s*Remove-Item -DeleteKey/u;
const RETENTION = /name: "neore-host-(?:signed|unsigned)"[\s\S]{0,120}?retention-days: (\d+)/gu;
const PINNED_TOOLCHAIN = /toolchain: "\d+\.\d+\.\d+"/u;

/** The text of one job: from its key under `jobs:` to the next job's. */
const jobOf = (name: string): string => {
    const start = workflow.search(new RegExp(`^ {4}${name}:$`, "mu"));

    expect(start, `job ${name}`).toBeGreaterThan(-1);

    const rest = workflow.slice(start + 1);
    const next = rest.search(NEXT_JOB);

    return next === -1 ? rest : rest.slice(0, next);
};

const stepOf = (job: string, name: string): number => {
    const at = job.indexOf(`- name: "${name}"`);

    expect(at, `step ${name}`).toBeGreaterThan(-1);

    return at;
};

describe("the signed NUL workflow", () => {
    it("resolves the ref to one commit in a job that runs no code of it, and a signed run must be on main", () => {
        const resolve = jobOf("resolve");

        expect(resolve).not.toContain("actions/checkout");
        expect(resolve).toContain("compare/${main_sha}...${sha}");
        expect(resolve).toContain('"$WORKFLOW_REF" != "refs/heads/main"');
        expect(resolve).toMatch(COMPARE_STATUS);
        // The commit shown to the reviewer is the whole one.
        expect(jobOf("sign")).toContain("name: \"Sign the host (Authenticode) ${{ needs.build.outputs.sha }}\"");
    });

    it("builds and tests the resolved commit, never the ref again", () => {
        expect(workflow).not.toMatch(INPUT_REF_CHECKOUT);
        expect(jobOf("build")).toContain('ref: "${{ needs.resolve.outputs.sha }}"');
        expect(jobOf("test")).toContain('ref: "${{ needs.build.outputs.sha }}"');
        expect(workflow).toMatch(RUN_NAME);
    });

    it("compares the file's hash with the build's before the certificate is imported", () => {
        const sign = jobOf("sign");

        expect(jobOf("build")).toContain("hash=$hash");
        expect(sign).toContain("needs.build.outputs.hash");
        expect(stepOf(sign, "Check the file is the one that was built")).toBeLessThan(stepOf(sign, "Import the signing certificate"));
        expect(sign).toContain("if ($actual -ne $env:EXPECTED)");
    });

    it("removes every imported certificate with its key and fails when one is left", () => {
        const sign = jobOf("sign");

        expect(sign).toContain("thumbprints=");
        expect(sign).toContain("keyed=");
        expect(sign).toContain("Remove-Item -Path $path -DeleteKey -Force -ErrorAction Stop");
        // A piped Remove-Item takes its parameters from the file system, which has no -DeleteKey.
        expect(sign).not.toMatch(PIPED_REMOVE);
        // A key that could not be deleted fails the job even if the store no longer lists the certificate.
        expect(sign).toContain("if ($hasKey) { $left += 1 }");
        expect(sign).toContain("if ($left -ne 0)");
    });

    it("keeps the host files a day, deletes them after the test, and runs no third-party agent beside the key", () => {
        const retention = Array.from(workflow.matchAll(RETENTION), (match) => match[1]);

        expect(retention).toEqual(["1", "1"]);
        expect(jobOf("sign")).not.toContain("harden-runner");
        expect(jobOf("delete-host-files")).toContain('actions: "write"');
        expect(jobOf("delete-host-files")).toContain('needs: ["build", "sign", "test"]');
    });

    it("builds the signed file with a pinned Rust toolchain", () => {
        expect(jobOf("build")).toMatch(PINNED_TOOLCHAIN);
        expect(jobOf("build")).not.toContain('toolchain: "stable"');
    });
});
