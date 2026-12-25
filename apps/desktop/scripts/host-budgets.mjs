// Measures a built `neore-host` (the release binary the desktop bundle ships, `--features agent`) and compares three numbers with
// the budgets in `host-budgets.json`. It builds nothing: `scripts/host-bundle.mjs build` (or the CI job's own `cargo build`) does.
//
//   node scripts/host-budgets.mjs check <rust-target> <binary> [--size-only] [--runs 15] [--idle-ms 400] [--budgets <file>]
//
// The three numbers:
//   sizeBytes      the file's size.
//   initializeMs   from spawning `neore-host agent` to its reply to the ACP `initialize` request (stdio, protocol 1; no model
//                  call, no network, no key). The median of `--runs` runs after one warm-up run, on a monotonic clock.
//   idleRssBytes   the resident memory of that process after it answered and sat idle for `--idle-ms`, the median of the same runs.
//                  Linux reads `VmRSS` from /proc, macOS asks `ps -o rss=`, Windows asks PowerShell for the working set.
//
// A number with no budget for its target (a missing target, or an entry without `budget`) is only reported, never a pass or a
// failure. `--size-only` measures the file alone, for a binary this machine cannot run (a cross build). The module has no side
// effects when imported: the tests use `parseBudgets`, `median`, `parseRssOutput` and `compare`.

import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const METRICS = ["sizeBytes", "initializeMs", "idleRssBytes"];

const UNITS = { idleRssBytes: "bytes", initializeMs: "ms", sizeBytes: "bytes" };

const DEFAULT_BUDGETS = fileURLToPath(new URL("host-budgets.json", import.meta.url));

/** The `budget` of one metric entry, or `undefined` when it has none (report only). Throws on a budget that is not a positive number. */
const budgetOf = (target, metric, entry) => {
    if (entry === undefined || entry.budget === undefined) {
        return undefined;
    }

    if (typeof entry.budget !== "number" || !Number.isFinite(entry.budget) || entry.budget <= 0) {
        throw new Error(`budgets: ${target}.${metric}.budget must be a positive number`);
    }

    return entry.budget;
};

/**
 * Parses the budgets file's text into `{ [target]: { [metric]: budget } }`, with only the metrics that have one. An unknown metric
 * name is an error, so a typo cannot turn a budget into "report only" unseen.
 */
export const parseBudgets = (text) => {
    const parsed = JSON.parse(text);

    if (parsed === null || typeof parsed !== "object" || parsed.targets === null || typeof parsed.targets !== "object") {
        throw new Error('budgets: expected an object with a "targets" object');
    }

    const result = {};

    for (const [target, metrics] of Object.entries(parsed.targets)) {
        result[target] = {};

        for (const [metric, entry] of Object.entries(metrics)) {
            if (metric === "note") {
                continue;
            }

            if (!METRICS.includes(metric)) {
                throw new Error(`budgets: ${target} has an unknown metric ${metric} (${METRICS.join(", ")})`);
            }

            const budget = budgetOf(target, metric, entry);

            if (budget !== undefined) {
                result[target][metric] = budget;
            }
        }
    }

    return result;
};

/** The median of a non-empty list of numbers (the mean of the middle two for an even count). */
export const median = (values) => {
    if (values.length === 0) {
        throw new Error("median of no values");
    }

    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);

    return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};

/** `VmRSS:   12345 kB` in a /proc/<pid>/status text, in bytes. */
export const parseProcStatusRss = (text) => {
    const match = /^VmRSS:\s+(\d+)\s*kB\s*$/mu.exec(text);

    if (!match) {
        throw new Error("no VmRSS line in the process status");
    }

    return Number(match[1]) * 1024;
};

/** The output of `ps -o rss= -p <pid>` (kilobytes, one number), in bytes. */
export const parsePsRss = (text) => {
    const match = /^\s*(\d+)\s*$/u.exec(text);

    if (!match) {
        throw new Error(`unexpected ps output: ${JSON.stringify(text.trim().slice(0, 40))}`);
    }

    return Number(match[1]) * 1024;
};

/** The output of PowerShell's `(Get-Process -Id <pid>).WorkingSet64` (bytes, one number). */
export const parseWorkingSet = (text) => {
    const match = /^\s*(\d+)\s*$/u.exec(text);

    if (!match) {
        throw new Error(`unexpected working-set output: ${JSON.stringify(text.trim().slice(0, 40))}`);
    }

    return Number(match[1]);
};

/**
 * How long one memory reading may take. A cold PowerShell on an arm64 Windows runner can take many seconds or never answer, and
 * the readings together have to stay inside the CI step's 5 minutes.
 */
const RESIDENT_TIMEOUT_MS = 10_000;

/** Reads the resident memory of process `pid` in bytes, by the method of `platform` (a `process.platform` value). Throws when that takes longer than `timeoutMs`. */
export const residentBytes = (pid, platform = process.platform, timeoutMs = RESIDENT_TIMEOUT_MS) => {
    if (!Number.isSafeInteger(pid) || pid <= 0) {
        throw new TypeError(`not a process id: ${String(pid)}`);
    }

    if (platform === "linux") {
        return parseProcStatusRss(readFileSync(`/proc/${pid}/status`, "utf8"));
    }

    if (platform === "darwin") {
        return parsePsRss(execFileSync("ps", ["-o", "rss=", "-p", String(pid)], { encoding: "utf8", timeout: timeoutMs }));
    }

    if (platform === "win32") {
        // The pid is an integer checked above, so nothing untrusted reaches the command line.
        return parseWorkingSet(
            execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${pid}).WorkingSet64`], {
                encoding: "utf8",
                killSignal: "SIGKILL",
                timeout: timeoutMs,
            }),
        );
    }

    throw new Error(`no way to read resident memory on ${platform}`);
};

/**
 * Compares one target's measured numbers with its budgets. Each result is `{ metric, value, budget, status }`, where `status`
 * is "ok" (at or under the budget), "over", or "report" (no budget: only reported). Metrics that were not measured are absent.
 */
export const compare = (measured, budgets = {}) =>
    METRICS.filter((metric) => measured[metric] !== undefined).map((metric) => {
        const value = measured[metric];
        const budget = budgets[metric];

        return { budget, metric, status: budget === undefined ? "report" : value > budget ? "over" : "ok", value };
    });

const formatValue = (metric, value) => {
    const rounded = metric === "initializeMs" ? value.toFixed(1) : String(Math.round(value));

    return `${rounded} ${UNITS[metric]}`;
};

/** One line per number: `<target> <metric>: <value> (budget <budget>) ok|OVER|report only`. */
export const formatReport = (target, results) =>
    results
        .map(({ budget, metric, status, value }) => {
            const verdict = status === "report" ? "no budget, report only" : `budget ${formatValue(metric, budget)}, ${status === "ok" ? "ok" : "OVER BUDGET"}`;

            return `${target} ${metric}: ${formatValue(metric, value)} (${verdict})`;
        })
        .join("\n");

const INITIALIZE = { id: 1, jsonrpc: "2.0", method: "initialize", params: { clientCapabilities: {}, protocolVersion: 1 } };

/**
 * What a Windows program needs to start at all, besides PATH and HOME: the names `device_core::shell::WINDOWS_ENV` keeps (paths and
 * names, never a credential). Keep in step with that list.
 */
const WINDOWS_ENV = [
    "SystemRoot",
    "windir",
    "SystemDrive",
    "ComSpec",
    "PATHEXT",
    "USERPROFILE",
    "HOMEDRIVE",
    "HOMEPATH",
    "APPDATA",
    "LOCALAPPDATA",
    "ProgramData",
    "ProgramFiles",
    "ProgramFiles(x86)",
    "ProgramW6432",
    "CommonProgramFiles",
    "CommonProgramFiles(x86)",
    "CommonProgramW6432",
    "NUMBER_OF_PROCESSORS",
    "PROCESSOR_ARCHITECTURE",
    "OS",
    "USERNAME",
    "USERDOMAIN",
    "TEMP",
    "TMP",
    "PSModuleAnalysisCachePath",
];

/** The environment the agent starts with: no keys, and on Windows what a program needs to start. */
const startEnvironment = (sessions) => {
    const names = process.platform === "win32" ? ["PATH", "HOME", ...WINDOWS_ENV] : ["PATH", "HOME"];
    const kept = Object.fromEntries(names.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]));

    // The agent saves its sessions in the person's folder unless told another: a measurement never writes there.
    return { ...kept, NEORE_AGENT_SESSIONS_DIR: sessions };
};

/**
 * One run: spawns `neore-host agent`, sends `initialize`, and returns the milliseconds until its reply and, after `idleMs` of
 * sitting idle, its resident bytes. The clock starts just before the spawn and stops when the reply line arrives.
 */
const runOnce = (binary, idleMs, wantRss) =>
    new Promise((resolve, reject) => {
        // The folder the agent confines itself to, by its real path: the temp folder is behind a symlink on macOS (/var) and may be a short
        // 8.3 name on Windows, and the agent compares real paths.
        const scratch = realpathSync.native(mkdtempSync(path.join(tmpdir(), "neore-host-budget-")));
        const policy = JSON.stringify({ dataDir: null, roots: [scratch] });
        const started = process.hrtime.bigint();
        const child = spawn(binary, ["agent", "--policy", policy], { env: startEnvironment(scratch), stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
        let buffered = "";
        let stderr = "";
        let settled = false;
        let deadline;

        const finish = (error, result) => {
            if (settled) {
                return;
            }

            settled = true;
            clearTimeout(deadline);
            child.kill();
            // The directory may still be in use for a moment on Windows: a leftover temp folder never fails a measurement.
            setTimeout(() => rmSync(scratch, { force: true, recursive: true, maxRetries: 3 }), 200).unref();

            if (error) {
                reject(error);
            } else {
                resolve(result);
            }
        };

        deadline = setTimeout(() => finish(new Error(`no reply to initialize within 20 s${stderr ? `; stderr: ${stderr.slice(0, 200)}` : ""}`)), 20_000);
        child.on("error", (error) => finish(error));
        child.on("exit", (code) =>
            finish(new Error(`the agent exited (${code}) before it answered initialize${stderr ? `; stderr: ${stderr.slice(0, 200)}` : ""}`)),
        );
        child.stderr.on("data", (chunk) => {
            stderr += chunk.toString("utf8");
        });
        child.stdin.on("error", () => {});
        child.stdout.on("data", (chunk) => {
            buffered += chunk.toString("utf8");

            for (let newline = buffered.indexOf("\n"); newline !== -1; newline = buffered.indexOf("\n")) {
                const line = buffered.slice(0, newline);

                buffered = buffered.slice(newline + 1);

                let message;

                try {
                    message = JSON.parse(line);
                } catch {
                    continue;
                }

                if (message.id !== INITIALIZE.id) {
                    continue;
                }

                const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;

                if (message.error !== undefined || message.result?.protocolVersion !== 1) {
                    finish(new Error(`initialize was refused or answered another protocol version: ${line.slice(0, 200)}`));

                    return;
                }

                child.removeAllListeners("exit");

                if (!wantRss) {
                    finish(undefined, { elapsedMs });

                    return;
                }

                setTimeout(() => {
                    try {
                        finish(undefined, { elapsedMs, rssBytes: residentBytes(child.pid) });
                    } catch (error) {
                        finish(error);
                    }
                }, idleMs);
            }
        });
        child.stdin.write(`${JSON.stringify(INITIALIZE)}\n`);
    });

/** Measures `binary`: its size, and (unless `sizeOnly`) the median time to the `initialize` reply and idle memory over `runs` runs after a warm-up. */
export const measure = async (binary, { idleMs = 400, runs = 15, sizeOnly = false } = {}) => {
    const measured = { sizeBytes: statSync(binary).size };

    if (sizeOnly) {
        return measured;
    }

    // The first start pays for a cold file cache and the loader, which no later start does: it is not counted.
    await runOnce(binary, idleMs, false);

    const times = [];
    const memory = [];

    for (let index = 0; index < runs; index += 1) {
        const { elapsedMs, rssBytes } = await runOnce(binary, idleMs, true);

        times.push(elapsedMs);
        memory.push(rssBytes);
    }

    return { ...measured, idleRssBytes: median(memory), initializeMs: median(times) };
};

/** Whether `budgets` (one target's, from `parseBudgets`) holds a budget for a number that needs the binary started. */
export const hasRuntimeBudget = (budgets = {}) => budgets.initializeMs !== undefined || budgets.idleRssBytes !== undefined;

/**
 * Measures `binary`. A failure to start it or to get its `initialize` reply fails the check when the target has a time or memory
 * budget, and is only printed (the size is still measured and checked) when it has none: a platform nobody has run this on yet
 * must not block a build over a number that has no budget to break.
 */
export const measureForBudgets = async (binary, options, budgets, warn = console.warn) => {
    try {
        return await measure(binary, options);
    } catch (error) {
        if (options.sizeOnly || hasRuntimeBudget(budgets)) {
            throw error;
        }

        warn(
            `host-budgets: could not measure the start and the memory (no budget for them, so reported only): ${error instanceof Error ? error.message : String(error)}`,
        );

        return measure(binary, { ...options, sizeOnly: true });
    }
};

const optionValue = (args, name, fallback) => {
    const at = args.indexOf(name);

    return at === -1 ? fallback : args[at + 1];
};

const positiveInteger = (text, name) => {
    const value = Number(text);

    if (!Number.isInteger(value) || value <= 0) {
        throw new Error(`${name} must be a positive integer`);
    }

    return value;
};

const main = async (argv) => {
    const [command, target, binary, ...rest] = argv;

    if (command !== "check" || !target || !binary) {
        throw new Error("usage: host-budgets.mjs check <rust-target> <binary> [--size-only] [--runs N] [--idle-ms N] [--budgets <file>]");
    }

    const budgets = parseBudgets(readFileSync(optionValue(rest, "--budgets", DEFAULT_BUDGETS), "utf8"));
    const measured = await measureForBudgets(
        binary,
        {
            idleMs: positiveInteger(optionValue(rest, "--idle-ms", "400"), "--idle-ms"),
            runs: positiveInteger(optionValue(rest, "--runs", "15"), "--runs"),
            sizeOnly: rest.includes("--size-only"),
        },
        budgets[target],
    );
    const results = compare(measured, budgets[target]);

    console.log(formatReport(target, results));

    if (results.some(({ status }) => status === "over")) {
        throw new Error(`${target} is over budget; if the growth is intended, raise the budget in host-budgets.json and say why in that number's comment`);
    }
};

// Real paths on both sides, so a symlink or a drive-letter case on Windows cannot make this miss (a miss would exit 0 having measured nothing).
if (process.argv[1] !== undefined && realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url))) {
    main(process.argv.slice(2)).catch((error) => {
        console.error(`host-budgets: ${error instanceof Error ? error.message : String(error)}`);
        process.exit(1);
    });
}
