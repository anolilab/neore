// Run with `node --test evals/coding/head-to-head/proxy.test.mjs evals/coding/head-to-head/launch.test.mjs`. launch.sh runs with a fake `docker` that records its arguments: no container starts.
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const launcher = fileURLToPath(new URL("launch.sh", import.meta.url));
const REAL_KEY = "canary-real-key-value";

describe("launch.sh", () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), "h2h-launch-test-")));
    const bin = path.join(root, "bin");
    const state = path.join(root, "state");
    const work = path.join(root, "work");
    const task = path.join(work, "neore-eval-ts-01-tag-case-AbC123");
    const argvFile = path.join(root, "argv.txt");

    const launch = (agent, cwd = task, options = []) => {
        rmSync(argvFile, { force: true });

        const result = spawnSync("bash", [launcher, agent, ...options], {
            cwd,
            encoding: "utf8",
            // The real key sits in the launcher's own environment here, as a worst case: it must not reach the container's.
            env: {
                ANTHROPIC_API_KEY: REAL_KEY,
                H2H_PROXY: "http://host.docker.internal:8799",
                H2H_STATE: state,
                H2H_TMPROOT: work,
                H2H_UPSTREAM_KEY: REAL_KEY,
                HOME: root,
                PATH: `${bin}:/usr/bin:/bin`,
            },
        });

        return { ...result, argv: existsSync(argvFile) ? readFileSync(argvFile, "utf8").split("\n").filter(Boolean) : undefined };
    };

    // The value following every occurrence of a flag.
    const values = (argv, flag) => argv.flatMap((arg, at) => (arg === flag ? [argv[at + 1]] : []));

    before(() => {
        mkdirSync(bin, { recursive: true });
        mkdirSync(task, { recursive: true });
        writeFileSync(path.join(bin, "docker"), `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done > "${argvFile}"\n`);
        chmodSync(path.join(bin, "docker"), 0o755);
    });

    after(() => rmSync(root, { force: true, recursive: true }));

    it("mounts the task folder at its own path, and nothing else", () => {
        const { argv, status } = launch("claude");

        assert.equal(status, 0);
        assert.deepEqual(values(argv, "-v"), [`${task}:${task}`]);
        assert.deepEqual(values(argv, "-w"), [task]);
        assert.equal(argv.filter((arg) => arg === "--mount").length, 0);
    });

    it("confines the container: no capabilities, no new privileges, read-only, limits, the host user", () => {
        const { argv } = launch("claude");

        assert.deepEqual(values(argv, "--cap-drop"), ["ALL"]);
        assert.deepEqual(values(argv, "--security-opt"), ["no-new-privileges"]);
        assert.ok(argv.includes("--read-only"));
        assert.deepEqual(values(argv, "--memory"), ["4g"]);
        assert.deepEqual(values(argv, "--cpus"), ["2"]);
        assert.deepEqual(values(argv, "--pids-limit"), ["512"]);
        assert.equal(values(argv, "--user")[0], `${process.getuid()}:${process.getgid()}`);
        assert.equal(argv.includes("--privileged"), false);
        assert.equal(argv.includes("--network"), false, "the default bridge, never the host's network");
    });

    for (const agent of ["claude", "opencode"]) {
        it(`never lets the real key reach the ${agent} container: a placeholder, set by value`, () => {
            const { argv } = launch(agent);
            const env = values(argv, "-e");

            // A bare `-e NAME` would copy the launcher's value into the container.
            assert.ok(
                env.every((entry) => entry.includes("=")),
                `a bare -e: ${env.filter((entry) => !entry.includes("="))}`,
            );
            assert.ok(env.includes("ANTHROPIC_API_KEY=placeholder-not-a-key"));
            assert.equal(
                argv.some((arg) => arg.includes(REAL_KEY)),
                false,
            );
            assert.equal(
                argv.some((arg) => arg.includes("H2H_UPSTREAM_KEY")),
                false,
            );
        });
    }

    it("points Claude Code at the proxy, tagged by agent and working copy, with the model and the switches off", () => {
        const { argv } = launch("claude");
        const env = values(argv, "-e");

        assert.ok(env.includes("ANTHROPIC_BASE_URL=http://host.docker.internal:8799/r/claude__neore-eval-ts-01-tag-case-AbC123"));
        assert.ok(env.includes("ANTHROPIC_MODEL=claude-sonnet-5-6"));

        for (const name of ["DISABLE_TELEMETRY", "DISABLE_AUTOUPDATER", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"]) {
            assert.ok(env.includes(`${name}=1`), name);
        }

        assert.ok(argv.includes("neore-h2h-claude"));
    });

    it("points opencode at the proxy through its config document, with the model, no update and no sharing", () => {
        const { argv } = launch("opencode");
        const config = JSON.parse(
            values(argv, "-e")
                .find((entry) => entry.startsWith("OPENCODE_CONFIG_CONTENT="))
                .slice("OPENCODE_CONFIG_CONTENT=".length),
        );

        assert.equal(config.model, "anthropic/claude-sonnet-5-6");
        assert.equal(config.autoupdate, false);
        assert.equal(config.share, "disabled");
        assert.equal(config.provider.anthropic.options.baseURL, "http://host.docker.internal:8799/r/opencode__neore-eval-ts-01-tag-case-AbC123/v1");
        assert.equal(config.provider.anthropic.options.apiKey, "placeholder-not-a-key");
        assert.ok(argv.includes("neore-h2h-opencode"));
    });

    describe("on the closed task network", () => {
        for (const agent of ["claude", "opencode"]) {
            it(`puts the ${agent} container on that network only, reaching the proxy by its alias`, () => {
                const { argv, status } = launch(agent, task, ["--net", "h2h-task"]);

                assert.equal(status, 0);
                assert.deepEqual(values(argv, "--network"), ["h2h-task"]);
                assert.equal(argv.includes("--add-host"), false, "no route to the host's own address");
                assert.equal(
                    argv.some((arg) => arg.includes("host.docker.internal")),
                    false,
                );
                assert.ok(argv.some((arg) => arg.includes("http://h2h-proxy:8799/r/")));
                assert.deepEqual(values(argv, "-v"), [`${task}:${task}`], "still the one mount");
            });
        }

        it("refuses an option it does not know, and a window that is not a number", () => {
            assert.equal(launch("claude", task, ["--bridge"]).status, 2);
            assert.equal(launch("claude", task, ["--window", "big"]).status, 2);
        });
    });

    describe("a declared window", () => {
        it("sets Claude Code's own two settings, and only when asked", () => {
            const env = values(launch("claude", task, ["--window", "200000"]).argv, "-e");

            assert.ok(env.includes("CLAUDE_CODE_DISABLE_1M_CONTEXT=1"));
            assert.ok(env.includes("CLAUDE_CODE_AUTO_COMPACT_WINDOW=200000"));
            assert.equal(
                values(launch("claude").argv, "-e").some(
                    (entry) => entry.startsWith("CLAUDE_CODE_AUTO_COMPACT_WINDOW") || entry.startsWith("CLAUDE_CODE_DISABLE_1M_CONTEXT"),
                ),
                false,
            );
        });

        it("puts the window in opencode's model limit and turns compaction on, and only when asked", () => {
            const configOf = (options) =>
                JSON.parse(
                    values(launch("opencode", task, options).argv, "-e")
                        .find((entry) => entry.startsWith("OPENCODE_CONFIG_CONTENT="))
                        .slice("OPENCODE_CONFIG_CONTENT=".length),
                );
            const declared = configOf(["--window", "200000"]);
            const plain = configOf([]);

            assert.deepEqual(declared.provider.anthropic.models["claude-sonnet-5-6"].limit, { context: 200000, output: 32000 });
            assert.deepEqual(declared.compaction, { auto: true });
            assert.equal(plain.provider.anthropic.models["claude-sonnet-5-6"].limit, undefined);
            assert.equal(plain.compaction, undefined);
        });
    });

    it("refuses a folder that is not a working copy under the eval's temp root, and starts nothing", () => {
        const stray = path.join(root, "elsewhere");

        mkdirSync(stray, { recursive: true });

        const { argv, status, stderr } = launch("claude", stray);

        assert.equal(status, 2);
        assert.match(stderr, /refusing to mount/u);
        assert.equal(argv, undefined, "docker was not called");
    });
});
