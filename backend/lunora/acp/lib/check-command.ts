/**
 * What one command of a line is, for the check line under a reply (`reply-check.ts`). An allowlist both ways: a command is harmless only as a recognised
 * check with arguments that are all recognised, or as a known read-only command. Everything else may have changed files, and a check with an argument
 * that is not recognised may not have run: neither is ever said to have passed.
 *
 * A check's name is built from the words listed here alone, never from the command's own text.
 */

export interface Check {
    /** Every argument is recognised, so the check ran as its name says. */
    clean: boolean;
    name: string;
    /** Arguments choose part of the project. */
    narrowed: boolean;
}

export interface CommandKind {
    checks: Check[];
    /** Neither changes a file nor leaves a check unsure. */
    harmless: boolean;
    /** Only moves to another folder. */
    movesOnly: boolean;
}

interface Args {
    /** Flags with no value that change neither what runs nor whether it runs. */
    flags: ReadonlySet<string>;
    /** Flags with a value that choose part of the project. */
    narrows: ReadonlySet<string>;
    /** Whether other words name files: any word, or only one that reads as a path (`vitest list` is not a file). */
    paths?: "any" | "like";
    /** Flags with a value that choose nothing. */
    values: ReadonlySet<string>;
}

const setOf = (list = ""): ReadonlySet<string> => new Set(list.split(" ").filter(Boolean));

const argsOf = (spec: { flags?: string; narrows?: string; paths?: Args["paths"]; values?: string } = {}): Args => {
    return { flags: setOf(spec.flags), narrows: setOf(spec.narrows), paths: spec.paths, values: setOf(spec.values) };
};

const PATH_LIKE = /[./*]/;
const EVERYTHING = setOf(". ./ ./...");
const PLAIN = argsOf({ paths: "any" });
const NOTHING_MORE = argsOf();

/** Tools that are a check whatever subcommand: their arguments are flags and files. */
const TOOLS = new Map<string, Args>([
    ["eslint", argsOf({ flags: "--quiet --cache --no-color --color", paths: "any", values: "--max-warnings --format" })],
    ["jest", argsOf({ flags: "--ci --coverage --silent --no-color --color --bail --runInBand -i --verbose", narrows: "-t --testNamePattern", paths: "any" })],
    ["mocha", argsOf({ flags: "--bail --no-color --color", narrows: "-g --grep", paths: "like" })],
    ["mypy", argsOf({ flags: "--strict --pretty", paths: "any" })],
    ["oxlint", argsOf({ flags: "--quiet --deny-warnings --type-aware", paths: "any" })],
    ["phpunit", argsOf({ narrows: "--filter", paths: "any" })],
    ["pyright", argsOf({ narrows: "-p --project", paths: "any" })],
    ["pytest", argsOf({ flags: "-q -v -vv -x -s --no-header", narrows: "-k -m", paths: "any", values: "--tb --maxfail" })],
    ["rspec", PLAIN],
    ["stylelint", argsOf({ flags: "--quiet", paths: "any", values: "--max-warnings" })],
    ["tsc", argsOf({ flags: "--noEmit --incremental --pretty --strict --skipLibCheck -b --build", narrows: "-p --project", paths: "any" })],
    [
        "vitest",
        argsOf({
            flags: "--run --coverage --bail --silent --no-color --color",
            narrows: "-t --testNamePattern --project",
            paths: "like",
            values: "--reporter",
        }),
    ],
    ["vue-tsc", argsOf({ flags: "--noEmit -b --build", narrows: "-p --project", paths: "any" })],
]);

const CARGO = {
    flags: "--all --workspace --release --all-targets --all-features --locked -q --quiet --lib --bins --nocapture",
    narrows: "-p --package --test --bin",
    values: "--features -D -W",
};
const GO = { flags: "-v -race -cover -short", narrows: "-run", paths: "any" as const, values: "-count -timeout" };

/** Tools that are a check only with one of these first words. */
const SUBCOMMANDS = new Map<string, Map<string, Args>>([
    [
        "biome",
        new Map([
            ["check", PLAIN],
            ["ci", PLAIN],
            ["lint", PLAIN],
        ]),
    ],
    [
        "cargo",
        new Map([
            ["build", argsOf(CARGO)],
            ["check", argsOf(CARGO)],
            ["clippy", argsOf(CARGO)],
            ["test", argsOf({ ...CARGO, paths: "any" })],
        ]),
    ],
    ["cypress", new Map([["run", NOTHING_MORE]])],
    [
        "deno",
        new Map([
            ["check", PLAIN],
            ["lint", PLAIN],
            ["test", PLAIN],
        ]),
    ],
    [
        "dotnet",
        new Map([
            ["build", argsOf({ flags: "--no-restore --nologo", paths: "any" })],
            ["test", argsOf({ flags: "--no-restore --nologo", paths: "any" })],
        ]),
    ],
    [
        "flutter",
        new Map([
            ["analyze", PLAIN],
            ["test", PLAIN],
        ]),
    ],
    [
        "go",
        new Map([
            ["build", argsOf(GO)],
            ["test", argsOf(GO)],
            ["vet", argsOf(GO)],
        ]),
    ],
    ["golangci-lint", new Map([["run", PLAIN]])],
    ["mix", new Map([["test", PLAIN]])],
    ["next", new Map([["build", NOTHING_MORE]])],
    ["playwright", new Map([["test", argsOf({ flags: "--headed --quiet", narrows: "-g --grep --project", paths: "any" })]])],
    ["ruff", new Map([["check", argsOf({ flags: "--quiet --no-fix", paths: "any" })]])],
    [
        "swift",
        new Map([
            ["build", NOTHING_MORE],
            ["test", NOTHING_MORE],
        ]),
    ],
    ["vite", new Map([["build", NOTHING_MORE]])],
]);

/** Formatters check only with `--check`; without it they are a command like any other, which may rewrite files. */
const FORMATTERS = new Map<string, Args>([
    ["cargo fmt", argsOf({ flags: "--check --all" })],
    ["oxfmt", argsOf({ flags: "--check", paths: "any" })],
    ["prettier", argsOf({ flags: "--check -c", paths: "any" })],
    ["ruff format", argsOf({ flags: "--check", paths: "any" })],
]);

/** Build tools, whose other words are targets: those that check, and those that may stand beside them. */
const BUILD_TOOLS = new Map<string, { args: Args; beside: ReadonlySet<string>; targets?: ReadonlySet<string> }>([
    [
        "gradle",
        {
            args: argsOf({ flags: "-q --quiet --no-daemon --stacktrace --info", paths: "any" }),
            beside: setOf("clean"),
            targets: setOf("build check lint test"),
        },
    ],
    ["just", { args: argsOf({ paths: "any" }), beside: setOf() }],
    ["make", { args: argsOf({ flags: "-s --silent", narrows: "-C", paths: "any", values: "-j" }), beside: setOf() }],
    ["mvn", { args: argsOf({ flags: "-q -B --batch-mode", paths: "any" }), beside: setOf("clean"), targets: setOf("compile package test verify") }],
]);

const BUILD_WRAPPERS = new Map([
    ["gradlew", "gradle"],
    ["mvnw", "mvn"],
]);

/** A script of a project that checks, by name; the parts after the name that change nothing about what it does. */
const SCRIPT_NAME = /^(test|tests|lint|typecheck|type-check|check-types|tsc|build|check)((?::[\w-]+)*)$/;
const SCRIPT_PARTS = setOf("all backend ci e2e eslint fast integration oxlint packages type types unit web");
const SCRIPT_ARGS = argsOf({
    flags: "--run --coverage --bail --ci --silent --no-color --color",
    narrows: "-t --testNamePattern -k --project --projects --filter",
    paths: "like",
    values: "--reporter",
});

/** A script's name as a label may hold it, and whether every part of it is one that is known. */
const scriptOf = (name: string): { isKnown: boolean; label: string } | undefined => {
    const [, base, parts = ""] = SCRIPT_NAME.exec(name) ?? [];

    if (base === undefined) {
        return undefined;
    }

    const isKnown = parts
        .split(":")
        .slice(1)
        .every((part) => SCRIPT_PARTS.has(part));

    return { isKnown, label: isKnown ? name : base };
};

const PACKAGE_MANAGERS = setOf("bun npm pnpm yarn");
/** The scripts a manager is known to run without `run`, where it has commands of its own that share a script's name (`yarn check`, `bun build`). */
const BARE_SCRIPTS = new Map([
    ["bun", setOf("check-types lint test tests tsc type-check typecheck")],
    ["yarn", setOf("build check-types lint test tests tsc type-check typecheck")],
]);
/** What a package manager runs a program of the project with. */
const EXECUTES = setOf("dlx exec x");
/** Programs that run the command given to them. */
const RUNNERS = setOf("bunx npx pnpx");
/** Flags of `timeout` that take a value and leave the exit code the command's. */
const TIMEOUT_FLAGS = setOf("-k -s");
const TASK_RUNNERS = setOf("nx turbo vis");
const TASK_ARGS = argsOf({ flags: "--force --no-color", narrows: "--filter --project --projects", paths: "any" });

/** Commands with no way to write a file, whatever their arguments. */
const READ_ONLY = setOf(
    "basename cat cd cmp column cut diff dirname du echo false file grep head jq ls nl printenv printf pwd readlink realpath sleep stat tail test tr true type wc which",
);
const GIT_READS = setOf("blame diff grep log ls-files rev-parse show status");
const GIT_ARGS = argsOf({
    flags: "--stat --cached --staged --name-only --name-status --oneline --short --porcelain --numstat --shortstat -p --graph --all --show-toplevel --abbrev-ref --no-color -i -l -w -s -b --others --exclude-standard",
    paths: "any",
    values: "-n -U --format --pretty --max-count --since --author",
});
const GIT_COUNT_FLAG = /^-U?\d+$/;
const RG_ARGS = argsOf({
    flags: "-n -i -l -c -w -F -S -s -o -v -u --line-number --ignore-case --files --files-with-matches --count --fixed-strings --hidden --no-ignore --json",
    paths: "any",
    values: "-e -g -t -A -B -C -m --glob --type --max-count --sort",
});
const FIND_FLAGS = setOf("-name -iname -path -type -not -maxdepth -mindepth -newer -print -o -prune -size -mtime");
const SED_PRINT = /^\d+(?:,\d+)?p$/;

const ASSIGNMENT = /^([a-z_]\w*)=(.*)$/i;
/** Variables that change how a run looks, not what it does. */
const PLAIN_VARIABLES = setOf("CI FORCE_COLOR LANG LC_ALL NODE_ENV NO_COLOR RUST_BACKTRACE TZ");
const HEAP_SIZE = /^--max-old-space-size=\d+$/;
const DURATION = /^\d+(?:\.\d+)?[smhd]?$/;
const RUNNER_FLAGS = setOf("-y --yes --no-install");

const readArgs = (words: string[], spec: Args): { clean: boolean; narrowed: boolean } => {
    let clean = true;
    let narrowed = false;

    for (let at = 0; at < words.length; at += 1) {
        const word = words[at] as string;

        if (word === "--") {
            continue;
        }

        if (!word.startsWith("-")) {
            const isFile = spec.paths === "any" || (spec.paths === "like" && PATH_LIKE.test(word));

            clean &&= isFile;
            narrowed ||= isFile && !EVERYTHING.has(word);
            continue;
        }

        const equals = word.indexOf("=");
        const flag = equals === -1 ? word : word.slice(0, equals);
        const takesValue = spec.values.has(flag) || spec.narrows.has(flag);

        if (equals === -1 && spec.flags.has(flag)) {
            continue;
        }

        clean &&= takesValue;
        narrowed ||= spec.narrows.has(flag);

        if (takesValue && equals === -1) {
            at += 1;
            clean &&= words[at] !== undefined && !(words[at] as string).startsWith("-");
        }
    }

    return { clean, narrowed };
};

const checkOf = (name: string, words: string[], spec: Args): Check => {
    return { name, ...readArgs(words, spec) };
};

const buildCheck = (tool: string, named: string, words: string[]): Check | undefined => {
    const build = BUILD_TOOLS.get(tool);

    if (!build) {
        return undefined;
    }

    const { args, beside, targets } = build;
    const flags: string[] = [];
    const asked: string[] = [];
    let isKnown = true;

    for (let at = 0; at < words.length; at += 1) {
        const word = words[at] as string;

        if (word.startsWith("-")) {
            // A flag's value is not a target (`make -C build clean`).
            const taken = args.values.has(word) || args.narrows.has(word) ? words.slice(at, at + 2) : [word];

            flags.push(...taken);
            at += taken.length - 1;
            continue;
        }

        const script = targets ? undefined : scriptOf(word);

        if (targets?.has(word)) {
            asked.push(word);
        } else if (script) {
            asked.push(script.label);
            isKnown &&= script.isKnown;
        } else if (!beside.has(word)) {
            isKnown = false;
        }
    }

    const read = readArgs(flags, args);

    return asked.length === 0 ? undefined : { clean: read.clean && isKnown, name: `${named} ${asked.join(" ")}`, narrowed: read.narrowed };
};

/** A run of a tool by its own name. */
const toolCheck = (name: string, words: string[]): Check | undefined => {
    const [first = "", ...rest] = words;
    const formatter = FORMATTERS.has(name) ? name : `${name} ${first}`;
    const format = FORMATTERS.get(formatter);

    if (format) {
        const own = formatter === name ? words : rest;

        return own.includes("--check") || (formatter === "prettier" && own.includes("-c")) ? checkOf(`${formatter} --check`, own, format) : undefined;
    }

    const tool = TOOLS.get(name);

    if (tool) {
        return checkOf(name, name === "vitest" && first === "run" ? rest : words, tool);
    }

    const subcommand = SUBCOMMANDS.get(name)?.get(first);

    return subcommand ? checkOf(`${name} ${first}`, rest, subcommand) : buildCheck(BUILD_WRAPPERS.get(name) ?? name, name, words);
};

/** `vis run test`, `turbo build`, `nx run app:lint`, `nx test app`. */
const taskCheck = (runner: string, words: string[]): Check | undefined => {
    const own = words[0] === "run" ? words.slice(1) : words;
    const at = own.findIndex((word) => !word.startsWith("-"));
    const named = own[at] ?? "";
    // `lint:types` is a script's name, `app:lint` a project's target.
    const target = SCRIPT_NAME.test(named) ? named : named.slice(named.indexOf(":") + 1);
    const script = scriptOf(target);

    if (!script) {
        return undefined;
    }

    const rest = own.filter((_, index) => index !== at);
    const read = readArgs(rest, TASK_ARGS);
    // Only one of the runners takes a project's name after the target.
    const extra = runner !== "nx" && rest.some((word) => !word.startsWith("-"));

    return {
        clean: read.clean && script.isKnown && !extra,
        name: `${runner} ${script.label}`,
        narrowed: read.narrowed || target !== named,
    };
};

/** `pnpm --filter x run test`, `npm test`, `yarn workspace web test`, `pnpm exec tsc`. */
const managerCheck = (manager: string, words: string[]): Check | undefined => {
    // npm's `-w` names a workspace; elsewhere it names the root.
    const narrows = setOf(`--filter -F -C --dir --prefix --cwd --workspace${manager === "npm" ? " -w" : ""}`);
    const flags = setOf(`-r --recursive -s --silent --stream --workspace-root${manager === "npm" ? "" : " -w"}`);
    let at = 0;
    let clean = true;
    let narrowed = false;

    while (words[at]?.startsWith("-") || (manager === "yarn" && words[at] === "workspace")) {
        const word = words[at] as string;
        const flag = word.split("=", 1)[0] as string;

        if (word === "workspace") {
            narrowed = true;
            at += 2;
        } else if (narrows.has(flag)) {
            narrowed = true;
            at += flag === word ? 2 : 1;
        } else {
            clean &&= flags.has(word);
            at += 1;
        }
    }

    const command = words[at] ?? "";

    if (EXECUTES.has(command)) {
        const tool = toolCheck(words[at + 1] ?? "", words.slice(at + 2));

        return tool && { ...tool, clean: tool.clean && clean, narrowed: tool.narrowed || narrowed };
    }

    const isRun = command === "run" || command === "run-script";
    const [asked = "", ...rest] = words.slice(isRun ? at + 1 : at);
    const name = manager === "npm" && asked === "t" ? "test" : asked;

    // npm runs nothing else by its bare name.
    if (manager === "npm" && !isRun && name !== "test") {
        return undefined;
    }

    if (TASK_RUNNERS.has(name)) {
        const task = taskCheck(name, rest);

        return task && { ...task, clean: task.clean && clean, narrowed: task.narrowed || narrowed };
    }

    const script = scriptOf(name);

    if (!script) {
        // A program of the project, run by name.
        const tool = toolCheck(name, rest);

        return tool && { ...tool, clean: tool.clean && clean, narrowed: tool.narrowed || narrowed };
    }

    if (!isRun && BARE_SCRIPTS.get(manager)?.has(name.split(":", 1)[0] as string) === false) {
        return undefined;
    }

    const read = readArgs(rest, SCRIPT_ARGS);

    return {
        clean: clean && read.clean && script.isKnown,
        name: `${manager} ${script.label}`,
        narrowed: narrowed || read.narrowed || !script.isKnown,
    };
};

const isReadOnly = (name: string, words: string[]): boolean => {
    if (READ_ONLY.has(name)) {
        return true;
    }

    if (name === "rg") {
        return readArgs(words, RG_ARGS).clean;
    }

    if (name === "find") {
        return words.every((word) => !word.startsWith("-") || FIND_FLAGS.has(word));
    }

    if (name === "sed") {
        return words[0] === "-n" && SED_PRINT.test(words[1] ?? "") && words.slice(2).every((word) => !word.startsWith("-"));
    }

    if (name !== "git") {
        return false;
    }

    let at = 0;

    while (words[at] === "-C" || words[at] === "--no-pager") {
        at += words[at] === "-C" ? 2 : 1;
    }

    const [subcommand = "", ...rest] = words.slice(at);

    if (subcommand === "branch") {
        return rest.length === 1 && rest[0] === "--show-current";
    }

    return (
        GIT_READS.has(subcommand) &&
        readArgs(
            rest.filter((word) => !GIT_COUNT_FLAG.test(word)),
            GIT_ARGS,
        ).clean
    );
};

/** What stands before a command and runs it: variables, `env`, `time`, `timeout`, a package runner. `clean` is false where one of them is not known. */
const unwrap = (command: string[]): { clean: boolean; words: string[] } => {
    const words = [...command];
    let clean = true;

    while (words.length > 0) {
        const [word = "", next = ""] = words;
        const assignment = ASSIGNMENT.exec(word);

        if (assignment) {
            const [, name = "", value = ""] = assignment;

            clean &&= PLAIN_VARIABLES.has(name) || (name === "NODE_OPTIONS" && HEAP_SIZE.test(value));
            words.shift();
        } else if (word === "env" || word === "time") {
            words.shift();
        } else if (word === "timeout") {
            words.shift();

            while (words[0]?.startsWith("-")) {
                const takesValue = TIMEOUT_FLAGS.has(words[0]);

                clean &&= takesValue;
                words.splice(0, takesValue ? 2 : 1);
            }

            clean &&= DURATION.test(words.shift() ?? "");
        } else if (RUNNERS.has(word)) {
            words.shift();

            while (words[0]?.startsWith("-")) {
                clean &&= RUNNER_FLAGS.has(words.shift() as string);
            }
        } else if ((word === "uv" || word === "poetry") && next === "run") {
            words.splice(0, 2);
        } else {
            break;
        }
    }

    return { clean, words };
};

const OTHER: CommandKind = { checks: [], harmless: false, movesOnly: false };

export const commandKind = (command: string[]): CommandKind => {
    const { clean, words } = unwrap(command);
    const [program = "", ...rest] = words;
    const name = program.slice(program.lastIndexOf("/") + 1);
    // A program named by its path may be anything, but for those a project keeps where they are looked for.
    const isNamed = name === program || program.includes("node_modules/.bin/") || BUILD_WRAPPERS.has(name);

    if (!isNamed) {
        return OTHER;
    }

    if (isReadOnly(name, rest)) {
        return { checks: [], harmless: clean, movesOnly: name === "cd" };
    }

    let check: Check | undefined;

    if (PACKAGE_MANAGERS.has(name)) {
        check = managerCheck(name, rest);
    } else if (TASK_RUNNERS.has(name)) {
        check = taskCheck(name, rest);
    } else if ((name === "python" || name === "python3") && rest[0] === "-m") {
        check = toolCheck(rest[1] ?? "", rest.slice(2));
    } else {
        check = toolCheck(name, rest);
    }

    if (!check) {
        return OTHER;
    }

    const judged = { ...check, clean: check.clean && clean };

    return { checks: [judged], harmless: judged.clean, movesOnly: false };
};
