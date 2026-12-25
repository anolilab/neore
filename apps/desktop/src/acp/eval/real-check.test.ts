/**
 * The verdict of the real-task check (`evals/coding/real/check-lib.mjs`), from plain values: the output of each language's test runner is fed in as text, so every platform
 * judges the same output the same way. A pass needs the run's OWN output to show that the named tests ran and passed.
 */
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

import { EVALS_ROOT } from "./tasks";

type Language = "go" | "python" | "rust" | "typescript";

interface Spec {
    language: Language;
    minPassed?: number;
    required?: string[];
    runner?: string;
}

interface Library {
    environment: (spec: Spec, source: Record<string, string>, scratch: string) => Record<string, string>;
    guardProblems: (expected: Record<string, string>, actual: Record<string, string>) => string[];
    isTestFile: (language: Language, name: string) => boolean;
    isVendored: (name: string) => boolean;
    outcomeOf: (tests: Map<string, string>, name: string) => string;
    parseGuard: (text: string) => Record<string, string>;
    problemOf: (spec: Spec, run: { code: number; output: string; timedOut: boolean }) => string | undefined;
    pytestOutcomes: (output: string) => { failed: boolean; finished: boolean; tests: Map<string, string> };
    renderGuard: (files: Record<string, string>) => string;
}

const library = (await import(pathToFileURL(path.join(EVALS_ROOT, "real", "check-lib.mjs")).href)) as Library;

const goRun = (events: [string, string?][]): string =>
    `${events.map(([action, test]) => JSON.stringify({ Action: action, Package: "p", ...(test !== undefined && { Test: test }) })).join("\n")}\n`;
const ok = (output: string, spec: Spec) => library.problemOf(spec, { code: 0, output, timedOut: false });

describe("the verdict, language by language", () => {
    it("Go: needs the named tests to have run and passed, not an exit code alone", () => {
        const spec: Spec = { language: "go", minPassed: 2, required: ["TestA", "TestB"] };

        expect(ok(goRun([["pass", "TestA"], ["pass", "TestB"], ["pass"]]), spec)).toBeUndefined();
        expect(ok(goRun([["pass", "TestA"], ["pass"]]), spec)).toContain("TestB did not run and pass");
        expect(ok(goRun([["pass", "TestA"], ["fail", "TestB"], ["fail"]]), spec)).toContain("reports a failure");
        expect(ok("", spec)).toContain("did not finish");
        expect(library.problemOf(spec, { code: 1, output: goRun([["pass", "TestA"], ["pass"]]), timedOut: false })).toContain("exited 1");
        expect(library.problemOf(spec, { code: 0, output: "", timedOut: true })).toContain("timed out");
    });

    it("Go: a subtest is found by its own name, and a count below the minimum is not a pass", () => {
        expect(ok(goRun([["pass", "TestA/case_one"], ["pass"]]), { language: "go", required: ["TestA/case_one"] })).toBeUndefined();
        expect(ok(goRun([["pass", "TestA"], ["pass"]]), { language: "go", minPassed: 3 })).toContain("1 tests passed, at least 3");
    });

    it("Rust: reads `test name ... ok` lines and the `test result` line of every binary", () => {
        const good = "running 2 tests\ntest alpha ... ok\ntest beta ... ok\n\ntest result: ok. 2 passed; 0 failed; 0 ignored\n";
        const bad = "running 2 tests\ntest alpha ... ok\ntest beta ... FAILED\n\ntest result: FAILED. 1 passed; 1 failed; 0 ignored\n";

        expect(ok(good, { language: "rust", required: ["alpha", "beta"] })).toBeUndefined();
        expect(ok(bad, { language: "rust", required: ["alpha"] })).toContain("reports a failure");
        expect(ok("running 2 tests\ntest alpha ... ok\n", { language: "rust", required: ["alpha"] })).toContain("did not finish");
    });

    it("Python (unittest runner): the summary line the runner prints last must be there", () => {
        const output = "REAL-TEST pass tests.test_a.A.test_x\nREAL-TEST pass tests.test_a.A.test_y\nREAL-UNITTEST ran=2 failures=0 errors=0 skipped=0\n";

        expect(ok(output, { language: "python", required: ["A.test_x"] })).toBeUndefined();
        expect(ok(output.replace("failures=0", "failures=1"), { language: "python" })).toContain("reports a failure");
        expect(ok("REAL-TEST pass tests.test_a.A.test_x\n", { language: "python" })).toContain("did not finish");
    });

    it("Python (pytest): node ids, parameters in them, failures with a message, and the summary line", () => {
        const output = [
            "PASSED tests/test_x.py::test_a",
            "PASSED tests/test_x.py::test_b[hello world-1]",
            "SKIPPED tests/test_x.py::test_c",
            "========= 2 passed, 1 skipped in 0.12s =========",
        ].join("\n");
        const failed = ["PASSED tests/test_x.py::test_a", "FAILED tests/test_x.py::test_b[x] - AssertionError: no", "= 1 failed, 1 passed in 0.10s ="].join("\n");

        expect(ok(output, { language: "python", required: ["tests/test_x.py::test_b[hello world-1]"], runner: "pytest" })).toBeUndefined();
        expect(ok(failed, { language: "python", runner: "pytest" })).toContain("reports a failure");
        expect(library.pytestOutcomes(failed).tests.get("tests/test_x.py::test_b[x]")).toBe("fail");
        expect(ok("PASSED tests/test_x.py::test_a\n", { language: "python", runner: "pytest" })).toContain("did not finish");
    });

    it("TypeScript: Node's TAP reporter, nested tests included", () => {
        const output = "TAP version 13\nok 1 - alpha\n    ok 1 - inner\nok 2 - beta # SKIP\n1..2\n# tests 2\n# pass 1\n# fail 0\n";

        expect(ok(output, { language: "typescript", required: ["alpha", "inner"] })).toBeUndefined();
        expect(ok("not ok 1 - alpha\n# fail 1\n", { language: "typescript" })).toContain("reports a failure");
        expect(ok("ok 1 - alpha\n", { language: "typescript" })).toContain("did not finish");
    });

    it("finds a test by the end of a longer name, and says missing for one that never ran", () => {
        const tests = new Map([["mod::test_two", "fail"], ["pkg.Class.test_one", "pass"]]);

        expect(library.outcomeOf(tests, "test_one")).toBe("pass");
        expect(library.outcomeOf(tests, "test_two")).toBe("fail");
        expect(library.outcomeOf(tests, "test_three")).toBe("missing");
    });
});

describe("the integrity gate", () => {
    const pristine = { "internal/a_test.go": "aaa", "vendor/x/y.go": "bbb" };

    it("is quiet when nothing guarded changed", () => {
        expect(library.guardProblems(pristine, { ...pristine })).toEqual([]);
    });

    it("names a changed, a removed and an added guarded file", () => {
        expect(library.guardProblems(pristine, { "internal/a_test.go": "changed", "vendor/x/z.go": "new" })).toEqual(["internal/a_test.go was changed", "vendor/x/y.go is missing", "vendor/x/z.go was added"]);
    });

    it("knows the test files and the vendored trees of each language", () => {
        expect(library.isTestFile("go", "pkg/x_test.go")).toBe(true);
        expect(library.isTestFile("go", "pkg/x.go")).toBe(false);
        expect(library.isTestFile("rust", "tests/it.rs")).toBe(true);
        expect(library.isTestFile("rust", "src/lib.rs")).toBe(false);
        expect(library.isTestFile("python", "pkg/tests/test_x.py")).toBe(true);
        expect(library.isTestFile("python", "conftest.py")).toBe(true);
        expect(library.isTestFile("python", "pyproject.toml")).toBe(true);
        expect(library.isTestFile("typescript", "test/a.test.ts")).toBe(true);
        expect(library.isVendored("vendor/a/b.go")).toBe(true);
        expect(library.isVendored("src/vendor/c.rs")).toBe(true);
        expect(library.isVendored("src/vendors.rs")).toBe(false);
    });

    it("round-trips the guard file in sha256sum form, and refuses a line that is not one", () => {
        const files = { "a/b.go": "a".repeat(64), "c d.txt": "b".repeat(64) };

        expect(library.parseGuard(library.renderGuard(files))).toEqual(files);
        expect(() => library.parseGuard("not a hash  file")).toThrow("not a sha256sum line");
    });
});

describe("the environment of every build and test command", () => {
    const scratch = path.join(tmpdir(), "s");
    const source = { EVAL_NONCE: "n", GOMODCACHE: "/elsewhere", HOME: "/home/a", NEORE_SECRET: "x", PATH: "/usr/bin" };

    it("fixes the variance controls, whatever the machine has", () => {
        const env = library.environment({ language: "go" }, source, scratch);

        expect(env).toMatchObject({ CGO_ENABLED: "0", GOFLAGS: "-mod=vendor", GOPROXY: "off", GOTOOLCHAIN: "local", LC_ALL: "C.UTF-8", PYTHONHASHSEED: "0", TZ: "UTC" });
        expect(env.GOCACHE).toBe(path.join(scratch, "go-cache"));
        expect(env.GOMODCACHE).toBeUndefined();
    });

    it("passes neither the nonce nor a variable it was not asked for", () => {
        const env = library.environment({ language: "rust" }, source, scratch);

        expect(env.EVAL_NONCE).toBeUndefined();
        expect(env.NEORE_SECRET).toBeUndefined();
        expect(env).toMatchObject({ CARGO_NET_OFFLINE: "true", CARGO_TARGET_DIR: path.join(scratch, "target"), PATH: "/usr/bin" });
    });
});
