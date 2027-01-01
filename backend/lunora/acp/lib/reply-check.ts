/**
 * Whether a check (test, typecheck, lint, build) ran after the last file change of a coding agent's turn, and how it ended. Worked out when the turn ends,
 * since the tool calls are live only (`activity.ts`), and kept on the reply at `providerMetadata.neore.hostCheck`. It says only what the turn's events show:
 * "passed" needs an exit code of 0 that is the check's own, and a check whose result cannot be told is "unknown", never passed and never absent.
 * The reasoning, and what is not seen: `docs/agents/backend-acp.md`, "Checks under a reply".
 *
 * A command is the agent's and the repository's text. A label is rebuilt from the fixed words below (and a script name of the same narrow shape), so
 * no argument, path or value of a command is ever stored.
 */
import type { Doc } from "../../_generated/dataModel";

type ChunkEvent = NonNullable<Doc<"persistentChunks">["event"]>;

export type CheckResult = "failed" | "none" | "passed" | "unknown";

export interface HostCheck {
    /** The checks with this result, as short commands; empty for `none`. */
    labels: string[];
    result: CheckResult;
}

/** One tool call of a turn: where it was first and last reported, and the exit of the terminal it ran in, if one has ended. */
export interface CheckCall {
    exit?: Extract<ChunkEvent, { kind: "tool_output" }>["exit"];
    first: number;
    last: number;
    status: string;
    title: string;
    toolKind: string;
}

export type CheckCalls = Map<string, CheckCall>;

/** An agent may wrap the command of a call's title in backticks. */
export const BACKTICKED = /^`([\s\S]*)`$/;
/** A leading `cd dir &&` changes where the command runs, not which command the exit code is of. */
export const LEADING_CD = /^cd\s+[^\s;&|]+\s*&&\s*/;
/** The `&` of a redirection (`2>&1`, `&>log`) starts no second command. */
export const REDIRECTION_AMPERSAND = />&|&>/g;

/** The desktop cuts a tool call's title here, so a title this long may have lost the part that says what else it ran. */
export const TITLE_CUT_AT = 500;

const MAX_LABELS = 3;
const MAX_LABEL_CHARACTERS = 80;

const WRITE_KINDS = new Set(["delete", "edit", "move"]);
/** A call that ended this way changed nothing (`apps/desktop/src/acp/changes.ts` counts it the same). */
const WROTE_NOTHING = new Set(["cancelled", "declined", "failed"]);

/** A command handed whole to a shell (`bash -lc "pnpm test"`) is judged as itself. */
const SHELL_WRAPPER = /^(?:\S*\/)?(?:ba|z)?sh\s+-l?c\s+(["'])([\s\S]*)\1$/;
/** The word that ends the heredoc a line opens. */
const HEREDOC_OPENING = /<<-?[ \t]*["']?(\w+)/;
/** A subshell's brackets are not part of its words. */
const BRACKETS = /[()]/g;
const WORD_BREAK = /\s+/;
const PERL_IN_PLACE = /^-\w*i/;
/** What runs a program of the project by name. */
const EXECUTES = new Set(["dlx", "exec", "x"]);
/** Words of two that stand before the command they run. */
const TWO_WORD_WRAPPERS = new Set(["poetry run", "uv run"]);
/** A quoted argument, which may hold what reads as a command (`git commit -m "fix; pnpm test"`). */
const QUOTED = /"(?:[^"\\]|\\.)*"|'[^']*'/g;
const OPERATOR = /(&&|\|\||[\n\r;|&])/;
const ASSIGNMENT = /^[a-z_]\w*=/i;
const PATH_SEPARATOR = /[\\/]/;
const SCRIPT_NAME = /^(?:test|tests|lint|typecheck|type-check|check-types|tsc|build|check)(?::[\w-]+){0,3}$/;
const FORMAT_SCRIPT = /^(?:format|fmt)(?::[\w-]+){0,3}$/;

/** Flags with which a check tool prints or lists instead of checking, or never ends. */
const CHECKS_NOTHING = new Set([
    "--collect-only",
    "--dry-run",
    "--help",
    "--init",
    "--list",
    "--list-tests",
    "--listFiles",
    "--listFilesOnly",
    "--listTests",
    "--no-run",
    "--print-config",
    "--showConfig",
    "--version",
    "--watch",
    "--watchAll",
    "-h",
]);

/** Programs that run the command given to them, with the exit code of that command. */
const RUNNERS = new Set(["bunx", "npx", "pnpx", "time"]);
const PACKAGE_MANAGERS = new Set(["bun", "npm", "pnpm", "yarn"]);
/** Flags of a package manager whose value is the next word. */
const MANAGER_VALUE_FLAGS = new Set(["--cwd", "--dir", "--filter", "--prefix", "--workspace", "-C", "-F"]);
/** Task runners whose words name targets. */
const TASK_RUNNERS = new Set(["nx", "turbo", "vis"]);
const MAKE_LIKE = new Set(["just", "make"]);

/** Tools that are a check when run, whatever their arguments. */
const ALWAYS_CHECKS = new Set(["eslint", "jest", "mocha", "mypy", "oxlint", "phpunit", "pyright", "pytest", "rspec", "stylelint", "tsc", "vitest", "vue-tsc"]);

/** Tools that are a check only with one of these first arguments. */
const SUBCOMMAND_CHECKS: Record<string, ReadonlySet<string>> = {
    biome: new Set(["check", "ci", "lint"]),
    cargo: new Set(["build", "check", "clippy", "nextest", "test"]),
    cypress: new Set(["run"]),
    deno: new Set(["check", "lint", "test"]),
    dotnet: new Set(["build", "test"]),
    flutter: new Set(["analyze", "build", "test"]),
    go: new Set(["build", "test", "vet"]),
    "golangci-lint": new Set(["run"]),
    gradle: new Set(["build", "check", "lint", "test"]),
    gradlew: new Set(["build", "check", "lint", "test"]),
    mix: new Set(["test"]),
    mvn: new Set(["compile", "package", "test", "verify"]),
    mvnw: new Set(["compile", "package", "test", "verify"]),
    next: new Set(["build"]),
    playwright: new Set(["test"]),
    ruff: new Set(["check"]),
    swift: new Set(["build", "test"]),
    vite: new Set(["build"]),
};

/** Tools that check formatting with `--check` and rewrite files otherwise. */
const FORMATTERS = new Set(["oxfmt", "prettier"]);

interface Segment {
    check?: string;
    /** The segment rewrites files in place. */
    writes: boolean;
}

const READS_ONLY: Segment = { writes: false };

const argumentsOf = (words: string[]): string[] => words.filter((word) => !word.startsWith("-"));

const rewrites = (words: string[]): boolean => words.some((word) => word === "--fix" || word === "--write");

/** A run of a tool: what it checks and whether it rewrites files. */
const toolSegment = (words: string[]): Segment => {
    const [program = "", ...rest] = words;
    const name = program.split(PATH_SEPARATOR).at(-1) ?? "";
    const [subcommand = ""] = argumentsOf(rest);
    const checksNothing = rest.some((word) => CHECKS_NOTHING.has(word));

    if (
        (name === "sed" && rest.some((word) => word.startsWith("-i") || word.startsWith("--in-place"))) ||
        (name === "perl" && rest.some((word) => PERL_IN_PLACE.test(word)))
    ) {
        return { writes: true };
    }

    if (FORMATTERS.has(name)) {
        return rest.includes("--check") ? { check: `${name} --check`, writes: false } : { writes: rest.includes("--write") || name === "oxfmt" };
    }

    if ((name === "cargo" && subcommand === "fmt") || (name === "ruff" && subcommand === "format")) {
        return rest.includes("--check") ? { check: `${name} ${subcommand} --check`, writes: false } : { writes: true };
    }

    const writes = rewrites(rest);

    if (checksNothing) {
        return { writes };
    }

    if (ALWAYS_CHECKS.has(name)) {
        // `tsc -v` prints its version; `pytest -v` is a verbose run.
        return (name === "tsc" || name === "vitest") && (rest.includes("-v") || subcommand === "watch") ? { writes } : { check: name, writes };
    }

    if (SUBCOMMAND_CHECKS[name]?.has(subcommand)) {
        return { check: `${name} ${subcommand}`, writes };
    }

    if (MAKE_LIKE.has(name) && SCRIPT_NAME.test(subcommand)) {
        return { check: `${name} ${subcommand}`, writes };
    }

    return { writes };
};

/** `vis run test`, `turbo build`, `nx run app:lint`. */
const taskSegment = (runner: string, rest: string[]): Segment => {
    const words = argumentsOf(rest);
    const named = (words[0] === "run" ? words[1] : words[0]) ?? "";
    // `lint:types` is a script's name, `app:lint` a project's target.
    const target = SCRIPT_NAME.test(named) ? named : (named.split(":").at(-1) ?? "");

    return SCRIPT_NAME.test(target) && rest.every((word) => !CHECKS_NOTHING.has(word)) ? { check: `${runner} ${target}`, writes: rewrites(rest) } : READS_ONLY;
};

/** `pnpm --filter x run test`, `npm test`, `yarn vitest`, `pnpm exec tsc`. */
const managerSegment = (manager: string, rest: string[]): Segment => {
    let at = 0;

    while (rest[at]?.startsWith("-")) {
        at += MANAGER_VALUE_FLAGS.has(rest[at] as string) ? 2 : 1;
    }

    const command = rest[at] ?? "";

    if (EXECUTES.has(command)) {
        return toolSegment(rest.slice(at + 1));
    }

    const named = command === "run" || command === "run-script";
    const [script = "", ...options] = rest.slice(named ? at + 1 : at);

    if (TASK_RUNNERS.has(script)) {
        return taskSegment(script, options);
    }

    const writes = script.endsWith(":fix") || FORMAT_SCRIPT.test(script) || rewrites(options);

    if (script === "t" && manager === "npm") {
        return { check: "npm test", writes };
    }

    if (SCRIPT_NAME.test(script) && script.length <= MAX_LABEL_CHARACTERS / 2 && !script.includes(":watch")) {
        return options.some((word) => CHECKS_NOTHING.has(word)) ? { writes } : { check: `${manager} ${script}`, writes };
    }

    // A program of the project, run by name.
    const tool = toolSegment([script, ...options]);

    return { ...tool, writes: tool.writes || writes };
};

const segmentOf = (text: string): Segment => {
    const words = text.trim().split(WORD_BREAK);

    while (words.length > 0) {
        const [word = "", next = ""] = words;

        if (ASSIGNMENT.test(word) || RUNNERS.has(word) || word === "env") {
            words.shift();
        } else if (word === "timeout" || TWO_WORD_WRAPPERS.has(`${word} ${next}`)) {
            words.splice(0, 2);
        } else {
            break;
        }
    }

    const [program = "", ...rest] = words;
    const name = program.split(PATH_SEPARATOR).at(-1) ?? "";

    if (PACKAGE_MANAGERS.has(name)) {
        return managerSegment(name, rest);
    }

    if (TASK_RUNNERS.has(name)) {
        return taskSegment(name, rest);
    }

    if ((name === "python" || name === "python3") && rest[0] === "-m") {
        return toolSegment(rest.slice(1));
    }

    return toolSegment(words);
};

interface Command {
    checks: string[];
    /** No rewrite of files follows its last check. */
    checksAreLast: boolean;
    /** The exit code is of every check in it: one command, or commands joined by `&&` alone. */
    exitIsOfChecks: "all" | "no" | "some";
    writes: boolean;
}

/** A heredoc's body is a file's text, not commands. */
const withoutHeredocs = (command: string): string => {
    const kept: string[] = [];
    let closing: string | undefined;

    for (const line of command.split("\n")) {
        if (closing === undefined) {
            kept.push(line);
            closing = HEREDOC_OPENING.exec(line)?.[1];
        } else if (line.trim() === closing) {
            closing = undefined;
        }
    }

    return kept.join("\n");
};

const commandOf = (title: string): Command => {
    const command = title.trim().replace(BACKTICKED, "$1").replace(SHELL_WRAPPER, "$2");
    const text = withoutHeredocs(command)
        .replaceAll(QUOTED, '""')
        .replaceAll(BRACKETS, " ")
        .replaceAll(REDIRECTION_AMPERSAND, ">")
        .trim()
        .replace(LEADING_CD, "");
    const pieces = text.split(OPERATOR);
    const segments = pieces.filter((_, index) => index % 2 === 0).filter((piece) => piece.trim() !== "");
    const joinedByAnd = pieces.filter((_, index) => index % 2 === 1).every((operator) => operator === "&&");
    const judged = segments.map((segment) => segmentOf(segment));
    const checks = judged.flatMap(({ check }) => (check === undefined ? [] : [check]));
    const lastCheck = judged.findLastIndex(({ check }) => check !== undefined);
    // A non-zero exit of `a && b` is one of theirs: the checks failed only if no other command could have.
    const others = segments.filter((segment, index) => judged[index]?.check === undefined && !segment.trim().startsWith("cd "));
    let exitIsOfChecks: Command["exitIsOfChecks"] = "no";

    if (joinedByAnd && title.length < TITLE_CUT_AT) {
        exitIsOfChecks = others.length === 0 ? "all" : "some";
    }

    return {
        checks,
        checksAreLast: judged.every(({ writes }, index) => !writes || index <= lastCheck),
        exitIsOfChecks,
        writes: judged.some(({ writes }) => writes),
    };
};

/** How a check's call ended. Without an exit code nothing says it passed; the agent reporting the call as failed is taken at its word. */
const resultOf = ({ exit, status }: CheckCall, { exitIsOfChecks }: Command): CheckResult => {
    if (exitIsOfChecks === "no") {
        return "unknown";
    }

    if (exit?.code === 0) {
        return status === "failed" ? "unknown" : "passed";
    }

    const failed = exit === undefined ? status === "failed" : exit.code !== undefined;

    // `pnpm lint && pnpm test` that failed does not say which: its one label names both.
    return failed && exitIsOfChecks === "all" ? "failed" : "unknown";
};

/** Notes what one stored event says of a call; events arrive in `seq` order. A sub-agent's calls are kept apart by the call that spawned it. */
export const noteCheckCall = (calls: CheckCalls, seq: number, event: ChunkEvent | undefined): void => {
    if (event?.kind === "tool_output") {
        const call = calls.get(event.id);

        if (call) {
            // The exit is the terminal's own: a later output without one is of a command that has not ended.
            call.exit = event.exit;
        }

        return;
    }

    if (event?.kind !== "tool" && event?.kind !== "child_tool") {
        return;
    }

    const key = event.kind === "tool" ? event.id : `${event.spawnId}\n${event.id}`;
    const known = calls.get(key);

    calls.set(key, { ...known, first: known?.first ?? seq, last: seq, status: event.status, title: event.title, toolKind: event.toolKind });
};

const labelOf = ({ checks, exitIsOfChecks }: Command): string => {
    const label = checks.join(exitIsOfChecks === "no" ? ", " : " && ");

    return label.length > MAX_LABEL_CHARACTERS ? `${label.slice(0, MAX_LABEL_CHARACTERS - 1)}…` : label;
};

/**
 * The check line of a turn that changed files, or `undefined` when no edit of the agent's is among the calls: then nothing says where the last change
 * stands. The worst result of the checks that began after it wins (failed, then unknown, then passed); a command run again is judged by its last run.
 */
export const hostCheckOf = (calls: CheckCalls | undefined): HostCheck | undefined => {
    const all = [...(calls?.values() ?? [])].map((call) => {
        const ranCommand = call.toolKind === "execute" || call.exit !== undefined;

        return { call, command: ranCommand && call.status !== "declined" ? commandOf(call.title) : undefined };
    });
    const edits = all.filter(({ call }) => WRITE_KINDS.has(call.toolKind) && !WROTE_NOTHING.has(call.status));

    if (edits.length === 0) {
        return undefined;
    }

    // A command that rewrites files is a change too, whether or not it succeeded.
    const changes = [...edits, ...all.filter(({ command }) => command?.writes === true)];
    const runs = new Map<string, { label: string; result: CheckResult }>();

    for (const { call, command } of all) {
        if (command === undefined || command.checks.length === 0) {
            continue;
        }

        const changedAt = Math.max(-1, ...changes.filter((change) => change.call !== call).map((change) => change.call.last));

        if (call.last <= changedAt || !command.checksAreLast) {
            continue;
        }

        // One that began before the change ended may not have seen it.
        runs.set(call.title, { label: labelOf(command), result: call.first > changedAt ? resultOf(call, command) : "unknown" });
    }

    const found = [...runs.values()];
    const result = (["failed", "unknown", "passed"] as const).find((candidate) => found.some((run) => run.result === candidate)) ?? "none";
    const labels = [...new Set(found.filter((run) => run.result === result).map((run) => run.label))];

    return { labels: labels.slice(0, MAX_LABELS), result };
};

const RESULTS = new Set<unknown>(["failed", "none", "passed", "unknown"]);

/** The check line a reply row carries, or undefined. The column is opaque JSON, so the shape is checked on the way out too. */
export const readHostCheck = (providerMetadata: unknown): HostCheck | undefined => {
    const stored = (providerMetadata as { neore?: { hostCheck?: Partial<HostCheck> } } | null | undefined)?.neore?.hostCheck;

    if (!stored || !RESULTS.has(stored.result) || !Array.isArray(stored.labels) || stored.labels.some((label) => typeof label !== "string")) {
        return undefined;
    }

    return { labels: stored.labels.slice(0, MAX_LABELS).map((label) => label.slice(0, MAX_LABEL_CHARACTERS)), result: stored.result as CheckResult };
};

/** `providerMetadata` without the check line: for the parts of a message and for a reader the agent's commands are not for. */
export const withoutHostCheck = <T>(providerMetadata: T): T => {
    const neore = (providerMetadata as { neore?: Record<string, unknown> } | null | undefined)?.neore;

    if (typeof neore !== "object" || neore === null || !("hostCheck" in neore)) {
        return providerMetadata;
    }

    const rest = Object.fromEntries(Object.entries(neore).filter(([key]) => key !== "hostCheck"));

    return { ...providerMetadata, neore: rest };
};
