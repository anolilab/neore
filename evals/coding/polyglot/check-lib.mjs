// The parts of the polyglot check that decide things from plain values, so they can be tested on every platform with output shaped like another platform's
// (`apps/desktop/src/acp/eval/polyglot-check.test.ts`). Nothing here reads the working copy, the task folder or the process's environment on its own.
import path from "node:path";

/** The system variables a test run gets: enough to find its tools, its home and its caches. Never the nonce, never a key. */
export const PASSED_THROUGH = [
    "PATH",
    "HOME",
    "USER",
    "LANG",
    "TMPDIR",
    "CARGO_HOME",
    "RUSTUP_HOME",
    "RUSTUP_TOOLCHAIN",
    "GOPATH",
    "GOCACHE",
    "GOMODCACHE",
    "SystemRoot",
    "USERPROFILE",
    "TEMP",
    "TMP",
];

/**
 * The environment of the test command. On Windows Go finds its build cache through `%LocalAppData%`, which this environment does not carry, so there the
 * cache and the module path are given a place under the temp folder: the cache is one shared folder in it (a cold cache would rebuild the standard library
 * for every exercise), the module path is inside the run's own folder (`scratch`). A cache or path the caller already names is kept.
 */
export const environment = (spec, source, platform, tempRoot, scratch) => {
    const env = {};

    for (const name of PASSED_THROUGH) {
        if (source[name] !== undefined) {
            env[name] = source[name];
        }
    }

    if (spec.language === "rust") {
        env.CARGO_NET_OFFLINE = "true";
    }

    if (spec.language === "go") {
        // An offline run: no proxy, and a go.mod that asks for another toolchain is not fetched.
        env.GOPROXY = "off";
        env.GOTOOLCHAIN = "local";
        env.GOFLAGS = "-mod=readonly";

        if (platform === "win32") {
            env.GOCACHE ??= path.win32.join(tempRoot, "neore-polyglot-go-cache");
            env.GOPATH ??= path.win32.join(scratch, "gopath");
        }
    }

    return env;
};

/**
 * The output of the integration-test binary of `tests/<stem>.rs`: cargo prints `Running tests/<stem>.rs (target/debug/deps/...)`, with backslashes on Windows.
 * Undefined when the run has no such binary.
 */
export const rustSection = (output, stem) =>
    output
        .split(/^\s*Running /mu)
        .slice(1)
        .find((text) => `${text.split("\n", 1)[0].replaceAll("\\", "/")}`.startsWith(`tests/${stem}.rs `));

/** Why the run does not count as a pass, or undefined when its own output shows the hidden tests ran and passed. */
export const problemOf = (spec, result) => {
    if (result.timedOut) {
        return "the tests timed out";
    }

    if (result.code !== 0) {
        return `the test command exited ${String(result.code)}`;
    }

    if (spec.language === "python") {
        const last = [...result.output.matchAll(/^POLYGLOT-UNITTEST ran=(\d+) failures=(\d+) errors=(\d+) skipped=(\d+)$/gmu)].at(-1);

        if (last === undefined) {
            return "the test run did not finish";
        }

        const [ran, failures, errors, skipped] = last.slice(1).map(Number);

        return ran > skipped && failures === 0 && errors === 0
            ? undefined
            : `${String(ran)} tests ran, ${String(skipped)} skipped, ${String(failures)} failed, ${String(errors)} errored`;
    }

    if (spec.language === "go") {
        const ok = /^--- PASS: /mu.test(result.output) && !/^(?:--- FAIL|FAIL)\b/mu.test(result.output) && /^ok\s/mu.test(result.output);

        return ok ? undefined : "the test run did not report passing tests";
    }

    // Rust: each hidden integration-test binary must be in the output and report passed tests and none failed.
    for (const stem of spec.rustTests) {
        const section = rustSection(result.output, stem);

        if (section === undefined || !/^test result: ok\. [1-9][0-9]* passed; 0 failed/mu.test(section)) {
            return `the hidden tests of tests/${stem}.rs did not report passing`;
        }
    }

    return undefined;
};
