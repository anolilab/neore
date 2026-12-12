/**
 * The staging deploy's memory scope check (`deploy.yml`, `scripts/run-memory-scope-check.ts`, `scripts/memory-scope-check.ts`):
 * it runs on staging only, its secrets reach the script only through the step's environment, and the public log carries the
 * check's flags and counts, never the account's address or id.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it, vi } from "vitest";

import type { ScopeCheckResponse } from "../scripts/memory-scope-check";
import { MAX_SCOPE_CHECK_CALLS, runMemoryScopeCheck, SCOPE_CHECK_RETRY_MS, scopeCheckEmail } from "../scripts/memory-scope-check";

const REPO_ROOT = join(import.meta.dirname, "..");
const workflow = readFileSync(join(REPO_ROOT, ".github/workflows/deploy.yml"), "utf8");
const step = workflow.slice(workflow.indexOf('- name: "Check the memory scope filter (staging)"'));
const runner = readFileSync(join(REPO_ROOT, "scripts/run-memory-scope-check.ts"), "utf8");

const EMAIL = "owner@staging.example";
const USER_ID = "the-account-id";
const PASSED = {
    backfilledFound: true,
    counted: true,
    done: true,
    erasing: false,
    filteredHits: 7,
    keyless: 0,
    memoryVectors: 12,
    otherScopeExcluded: true,
    passed: true,
    probeFound: true,
    probeRemoved: true,
};

const answers = (...responses: ScopeCheckResponse[]) => {
    const call = vi.fn(async () => responses.shift() ?? { body: undefined, status: 500 });
    const sleep = vi.fn(async (_milliseconds: number) => undefined);

    return { call, sleep };
};

describe("the staging memory scope check step", () => {
    it("runs on staging only, after a successful smoke test of a real deploy", () => {
        const condition = step.slice(step.indexOf("if:"), step.indexOf("\n", step.indexOf("if:")));

        expect(condition).toContain("!inputs.dry_run");
        expect(condition).toContain("steps.smoke.conclusion == 'success'");
        expect(condition).toContain("needs.resolve-env.outputs.deploy-env == 'staging'");
        expect(condition).toContain("needs.resolve-env.outputs.stage == 'staging'");
    });

    it("passes the token and the address only through the step's environment", () => {
        const expression = (inner: string): string => `"\${{ ${inner} }}"`;
        const run = step.slice(step.indexOf("run:"));

        expect(step).toContain(`LUNORA_ADMIN_TOKEN: ${expression("secrets.LUNORA_ADMIN_TOKEN")}`);
        expect(step).toContain(`MEMORY_SCOPE_CHECK_EMAIL: ${expression("secrets.MEMORY_SCOPE_CHECK_EMAIL")}`);
        expect(step).toContain(`ADMIN_EMAILS: ${expression("secrets.ADMIN")}`);
        expect(run).toContain("scripts/run-memory-scope-check.ts");
        expect(run).not.toContain(`\${{`);
        expect(runner).toContain("process.env.MEMORY_SCOPE_CHECK_EMAIL");
        expect(runner).toContain("::notice::");
    });
});

describe(scopeCheckEmail, () => {
    it("takes the explicit address, else the first admin address, trimmed and lowercased", () => {
        expect(scopeCheckEmail(" Check@Staging.Example ", "admin@x.example")).toBe("check@staging.example");
        expect(scopeCheckEmail(undefined, " , Admin@X.example ,second@x.example")).toBe("admin@x.example");
        expect(scopeCheckEmail("", "admin@x.example")).toBe("admin@x.example");
        expect(scopeCheckEmail(undefined, " , ")).toBeUndefined();
        expect(scopeCheckEmail(undefined, undefined)).toBeUndefined();
    });
});

describe(runMemoryScopeCheck, () => {
    it("is a notice, not a failure, when the account has no memory vectors yet but the probes passed", async () => {
        const { call, sleep } = answers({ body: { ...PASSED, backfilledFound: null, memoryVectors: 0, passed: false }, status: 422 });
        const outcome = await runMemoryScopeCheck({ call, sleep });

        expect(outcome.exitCode).toBe(0);
        expect(outcome.lines.at(-1)).toContain("::notice::The checked account has no memory vectors yet");
    });

    it("still fails with no memory vectors when a probe failed too", async () => {
        const { call, sleep } = answers({
            body: { ...PASSED, backfilledFound: null, memoryVectors: 0, otherScopeExcluded: false, passed: false },
            status: 422,
        });
        const outcome = await runMemoryScopeCheck({ call, sleep });

        expect(outcome.exitCode).toBe(1);
    });

    it("passes on a 200 with passed true, and prints flags and counts only", async () => {
        const { call, sleep } = answers({ body: { ...PASSED, email: EMAIL, userId: USER_ID }, status: 200 });
        const outcome = await runMemoryScopeCheck({ call, sleep });

        expect(outcome.exitCode).toBe(0);
        expect(outcome.lines.join("\n")).toContain("passed=true done=true counted=true probeFound=true");
        expect(outcome.lines.join("\n")).not.toContain(EMAIL);
        expect(outcome.lines.join("\n")).not.toContain(USER_ID);
    });

    it("asks again while the walk is not done, and passes once it is", async () => {
        const { call, sleep } = answers(
            { body: { ...PASSED, done: false, passed: false }, status: 422 },
            { body: { ...PASSED, done: false, passed: false }, status: 422 },
            { body: PASSED, status: 200 },
        );
        const outcome = await runMemoryScopeCheck({ call, sleep });

        expect(outcome.exitCode).toBe(0);
        expect(call).toHaveBeenCalledTimes(3);
        expect(sleep).toHaveBeenCalledWith(SCOPE_CHECK_RETRY_MS);
    });

    it("fails when the walk is still not done after the last call", async () => {
        const { call, sleep } = answers(
            ...Array.from({ length: MAX_SCOPE_CHECK_CALLS }, () => {
                return { body: { ...PASSED, done: false, passed: false }, status: 422 };
            }),
        );
        const outcome = await runMemoryScopeCheck({ call, sleep });

        expect(outcome.exitCode).toBe(1);
        expect(call).toHaveBeenCalledTimes(MAX_SCOPE_CHECK_CALLS);
    });

    it("fails on a check that ran and did not pass, naming the flag", async () => {
        const { call, sleep } = answers({ body: { ...PASSED, otherScopeExcluded: false, passed: false }, status: 422 });
        const outcome = await runMemoryScopeCheck({ call, sleep });

        expect(outcome.exitCode).toBe(1);
        expect(outcome.lines.at(-1)).toContain("otherScopeExcluded=false");
        expect(call).toHaveBeenCalledOnce();
    });

    it("is a notice, not a failure, when the address has no account yet", async () => {
        const { call, sleep } = answers({ body: { code: "USER_NOT_FOUND", error: `No account has ${EMAIL}` }, status: 404 });
        const outcome = await runMemoryScopeCheck({ call, sleep });

        expect(outcome.exitCode).toBe(0);
        expect(outcome.lines.at(-1)).toContain("::notice::The checked address has no account yet");
        expect(outcome.lines.join("\n")).not.toContain(EMAIL);
    });

    it("fails on any other refusal with its status and code only, never its message", async () => {
        const { call, sleep } = answers({ body: { code: "CONFLICT", error: `The account ${EMAIL} is being erased` }, status: 409 });
        const outcome = await runMemoryScopeCheck({ call, sleep });

        expect(outcome.exitCode).toBe(1);
        expect(outcome.lines.at(-1)).toBe("::error::The memory scope check was refused: HTTP 409 CONFLICT");
        expect(outcome.lines.join("\n")).not.toContain(EMAIL);
    });

    it("fails on a 404 that is not the route's own answer, such as the route missing", async () => {
        const { call, sleep } = answers({ body: undefined, status: 404 });
        const outcome = await runMemoryScopeCheck({ call, sleep });

        expect(outcome.exitCode).toBe(1);
        expect(outcome.lines.at(-1)).toBe("::error::The memory scope check was refused: HTTP 404 unknown");
    });

    it("prints no value a field holds unless it is a flag or a count", async () => {
        const { call, sleep } = answers({ body: { ...PASSED, keyless: EMAIL, passed: false }, status: 422 });
        const outcome = await runMemoryScopeCheck({ call, sleep });

        expect(outcome.lines.join("\n")).toContain("keyless=?");
        expect(outcome.lines.join("\n")).not.toContain(EMAIL);
    });
});
