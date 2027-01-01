/**
 * Argument parsing: `node:util`'s `parseArgs` over one option table, then
 * command resolution. Strict — an unknown flag is a usage error (exit 2), not
 * silently ignored, because a mistyped `--no-strem` must not start a blocking
 * run the user thought was streaming.
 */
import { parseArgs } from "node:util";

export const OPTIONS = {
    agent: { type: "string" },
    "agent-path": { type: "string" },
    all: { type: "boolean" },
    "api-key": { type: "string" },
    "api-url": { type: "string" },
    by: { type: "string" },
    "check-chats": { type: "string" },
    "check-model": { type: "boolean" },
    "check-pages": { type: "string" },
    collections: { type: "string" },
    computer: { type: "string" },
    criteria: { type: "string" },
    cron: { type: "string" },
    cursor: { type: "string" },
    days: { type: "string" },
    device: { type: "boolean" },
    effort: { type: "string" },
    files: { type: "string" },
    folder: { type: "string" },
    fresh: { type: "boolean" },
    help: { short: "h", type: "boolean" },
    input: { short: "i", type: "string" },
    instructions: { type: "string" },
    json: { type: "boolean" },
    key: { type: "string" },
    limit: { type: "string" },
    model: { short: "m", type: "string" },
    "no-stream": { type: "boolean" },
    org: { type: "string" },
    plain: { type: "boolean" },
    reasoning: { type: "boolean" },
    "rule-files": { type: "string" },
    skill: { type: "string" },
    skills: { type: "string" },
    thread: { short: "t", type: "string" },
    timezone: { type: "string" },
    title: { type: "string" },
    tools: { type: "string" },
    type: { type: "string" },
    version: { short: "v", type: "boolean" },
    wait: { type: "boolean" },
    "wait-after-run": { type: "string" },
    yes: { short: "y", type: "boolean" },
} as const;

export type Flags = {
    [K in keyof typeof OPTIONS]?: (typeof OPTIONS)[K]["type"] extends "boolean" ? boolean : string;
};

/** Commands with subcommands, and the subcommands each accepts. */
export const GROUPS = {
    computers: ["ls"],
    kb: ["upload", "search", "ls"],
    policy: ["show", "check"],
    skills: ["ls", "run"],
    tasks: ["ls", "create", "run", "status"],
    thread: ["start", "send"],
    threads: ["ls", "show", "rm"],
    workflows: ["ls", "show", "run", "status", "cancel"],
} as const;

export const SINGLE_COMMANDS = ["login", "logout", "chat", "code", "models", "doctor", "help", "usage", "whoami"] as const;

export type CommandName = `${keyof typeof GROUPS} ${string}` | (typeof SINGLE_COMMANDS)[number];

export interface ParsedCommand {
    args: string[];
    command: CommandName;
    flags: Flags;
}

export class UsageError extends Error {
    public constructor(message: string) {
        super(message);
        this.name = "UsageError";
    }
}

const isGroup = (value: string): value is keyof typeof GROUPS => Object.hasOwn(GROUPS, value);

/** The commands `--wait` blocks; every flag is shared, so any other command would silently drop it. */
const WAIT_COMMANDS: ReadonlySet<string> = new Set(["thread send", "thread start", "workflows run"]);

/** The blocking flag of a command that has one instead of `--wait`. */
const WAIT_INSTEAD: Readonly<Record<string, string>> = { chat: "--no-stream", "skills run": "--no-stream", "tasks run": "`neore tasks status <id>`" };

/** The commands `--effort` reaches: the two that send one prompt to a thread. Any other would drop it while a billed run starts. */
const EFFORT_COMMANDS: ReadonlySet<string> = new Set(["thread send", "thread start"]);

const refuseEffortElsewhere = ({ command, flags }: ParsedCommand): void => {
    if (flags.effort !== undefined && !flags.help && !EFFORT_COMMANDS.has(command)) {
        throw new UsageError(`\`${command}\` has no --effort. It is for \`thread start\` and \`thread send\`.`);
    }
};

/** `--agent-path` names the program `neore code` starts; any other command would drop it. */
const refuseAgentPathElsewhere = ({ command, flags }: ParsedCommand): void => {
    if (command !== "code" && flags["agent-path"] !== undefined && !flags.help) {
        throw new UsageError(`\`${command}\` has no --agent-path. It is for \`code\`.`);
    }
};

/** `--plain` keeps `neore code` on the line client; any other command would drop it. */
const refusePlainElsewhere = ({ command, flags }: ParsedCommand): void => {
    if (command !== "code" && flags.plain && !flags.help) {
        throw new UsageError(`\`${command}\` has no --plain. It is for \`code\`.`);
    }
};

/** `--fresh` clears an existing thread's context, so only `thread send` takes it. Any other command would drop it while a billed run starts. */
const refuseFreshElsewhere = ({ command, flags }: ParsedCommand): void => {
    if (command !== "thread send" && flags.fresh && !flags.help) {
        throw new UsageError(`\`${command}\` has no --fresh. It is for \`thread send\`.`);
    }
};

/** `--org` picks the organization `policy show` reads; any other command would drop it. */
const refuseOrgElsewhere = ({ command, flags }: ParsedCommand): void => {
    if (command !== "policy show" && flags.org !== undefined && !flags.help) {
        throw new UsageError(`\`${command}\` has no --org. It is for \`policy show\`.`);
    }
};

/** `--timezone` is the zone of a schedule, so it means nothing without `--cron`. Dropping it would create a task the person thinks has one. */
const refuseLoneTimezone = ({ command, flags }: ParsedCommand): void => {
    if (flags.timezone === undefined || flags.help) {
        return;
    }

    if (command !== "tasks create") {
        throw new UsageError(`\`${command}\` has no --timezone. It is for \`tasks create\`.`);
    }

    if (flags.cron === undefined || flags.timezone.trim() === "") {
        throw new UsageError("--timezone takes a zone such as Europe/Berlin, or `follow`, and needs --cron.");
    }
};

const COMPUTER_FLAGS = ["computer", "folder", "agent"] as const;

/** Where a new thread runs, for one on a paired computer: all three, or `undefined` without any. */
export const computerFlags = (flags: Flags): { agent: string; computer: string; folder: string } | undefined => {
    const { agent, computer, folder } = flags;

    if (agent === undefined && computer === undefined && folder === undefined) {
        return undefined;
    }

    if (!agent || !computer || !folder) {
        throw new UsageError("--computer, --folder and --agent go together: `neore computers ls` lists their ids.");
    }

    return { agent, computer, folder };
};

/** They say where a NEW thread runs; any other command would drop them, and a run would start somewhere else. */
const refuseComputerElsewhere = ({ command, flags }: ParsedCommand): void => {
    const used = COMPUTER_FLAGS.find((name) => flags[name] !== undefined);

    if (used !== undefined && command !== "thread start" && !flags.help) {
        throw new UsageError(`\`${command}\` has no --${used}. It is for \`thread start\`.`);
    }
};

const DURATION = /^(\d{1,6})\s*([mhd])?$/iu;
const UNIT_MINUTES: Readonly<Record<string, number>> = { d: 24 * 60, h: 60, m: 1 };

/** `--wait-after-run` in minutes: `90`, `90m`, `2h` or `1d`. `undefined` without the flag; the server checks the range. */
export const waitAfterRunFlag = (flags: Flags): number | undefined => {
    const value = flags["wait-after-run"];

    if (value === undefined) {
        return undefined;
    }

    const [, amount, unit = "m"] = DURATION.exec(value.trim()) ?? [];

    if (amount === undefined) {
        throw new UsageError("--wait-after-run takes a time such as 90m, 2h or 1d.");
    }

    return Number(amount) * (UNIT_MINUTES[unit.toLowerCase()] ?? 1);
};

/** `--wait-after-run` repeats a task without a clock, so it takes no `--cron`. */
const refuseWaitAfterRun = ({ command, flags }: ParsedCommand): void => {
    if (flags["wait-after-run"] === undefined || flags.help) {
        return;
    }

    if (command !== "tasks create") {
        throw new UsageError(`\`${command}\` has no --wait-after-run. It is for \`tasks create\`.`);
    }

    if (flags.cron !== undefined) {
        throw new UsageError("Use --cron or --wait-after-run, not both.");
    }

    waitAfterRunFlag(flags);
};

/** The limits of a new task. Any other command would drop them, and the person would think a run is held to them. */
const SCOPE_FLAGS = ["collections", "files", "rule-files", "skills", "tools"] as const;

const refuseScopeElsewhere = ({ command, flags }: ParsedCommand): void => {
    const used = SCOPE_FLAGS.find((name) => flags[name] !== undefined);

    if (command !== "tasks create" && used && !flags.help) {
        throw new UsageError(`\`${command}\` has no --${used}. It is for \`tasks create\`.`);
    }
};

const listFlag = (value: string): string[] =>
    value
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean);

/**
 * `--tools`, `--files`, `--collections`, `--rule-files` and `--skills` as the limits of a task; `undefined` without any. An empty list ("")
 * allows none. The three file flags are one limit, so naming one leaves out what the others do not name.
 */
export const scopeFlags = (
    flags: Flags,
): { files?: { collectionIds: string[]; fileIds: string[]; ruleFileIds: string[] }; skillIds?: string[]; tools?: string[] } | undefined => {
    if (SCOPE_FLAGS.every((name) => flags[name] === undefined)) {
        return undefined;
    }

    return {
        ...((flags.files !== undefined || flags.collections !== undefined || flags["rule-files"] !== undefined) && {
            files: {
                collectionIds: listFlag(flags.collections ?? ""),
                fileIds: listFlag(flags.files ?? ""),
                ruleFileIds: listFlag(flags["rule-files"] ?? ""),
            },
        }),
        ...(flags.skills !== undefined && { skillIds: listFlag(flags.skills) }),
        ...(flags.tools !== undefined && { tools: listFlag(flags.tools) }),
    };
};

const CHECK_FLAGS = ["check-chats", "check-model", "check-pages"] as const;

/** A comma starts the next address only before one: an address may hold commas of its own. */
const NEXT_ADDRESS = /,(?=\s*https?:\/\/)/iu;

/** `--check-pages`, `--check-chats` and `--check-model` as what a task checks first; `undefined` without any. */
export const checkFlags = (flags: Flags): { model?: true; sources: ({ kind: "page"; url: string } | { kind: "thread"; threadId: string })[] } | undefined => {
    if (CHECK_FLAGS.every((name) => flags[name] === undefined)) {
        return undefined;
    }

    const pages = (flags["check-pages"] ?? "").split(NEXT_ADDRESS).flatMap((url) => url.trim() || []);

    return {
        ...(flags["check-model"] && { model: true }),
        sources: [
            ...pages.map((url) => {
                return { kind: "page" as const, url };
            }),
            ...listFlag(flags["check-chats"] ?? "").map((threadId) => {
                return { kind: "thread" as const, threadId };
            }),
        ],
    };
};

/** A check looks when the task is due, so the task has to repeat; dropping the flags would create a task the person thinks checks first. */
const refuseLoneCheck = ({ command, flags }: ParsedCommand): void => {
    const used = CHECK_FLAGS.find((name) => flags[name] !== undefined);

    if (!used || flags.help) {
        return;
    }

    if (command !== "tasks create") {
        throw new UsageError(`\`${command}\` has no --${used}. It is for \`tasks create\`.`);
    }

    if (flags.cron === undefined && flags["wait-after-run"] === undefined) {
        throw new UsageError(`--${used} needs --cron or --wait-after-run: only a task that repeats can check first.`);
    }

    if (checkFlags(flags)?.sources.length === 0) {
        throw new UsageError("Name what to check first with --check-pages or --check-chats.");
    }
};

export const parseCommand = (argv: ReadonlyArray<string>): ParsedCommand => {
    const parsed = parseWords(argv);

    refuseOrgElsewhere(parsed);

    refuseComputerElsewhere(parsed);
    refuseEffortElsewhere(parsed);
    refuseAgentPathElsewhere(parsed);
    refuseFreshElsewhere(parsed);
    refusePlainElsewhere(parsed);
    refuseLoneTimezone(parsed);
    refuseWaitAfterRun(parsed);
    refuseLoneCheck(parsed);
    refuseScopeElsewhere(parsed);

    if (parsed.flags.wait && !parsed.flags.help && !WAIT_COMMANDS.has(parsed.command)) {
        const instead = WAIT_INSTEAD[parsed.command];

        throw new UsageError(
            `\`${parsed.command}\` has no --wait${instead ? `: use ${instead}` : ""}. It is for \`thread start\`, \`thread send\` and \`workflows run\`.`,
        );
    }

    return parsed;
};

const parseWords = (argv: ReadonlyArray<string>): ParsedCommand => {
    let parsed: ReturnType<typeof parseArgs<{ allowPositionals: true; args: string[]; options: typeof OPTIONS; strict: true }>>;

    try {
        parsed = parseArgs({ allowPositionals: true, args: [...argv], options: OPTIONS, strict: true });
    } catch (error) {
        throw new UsageError(error instanceof Error ? error.message : String(error));
    }

    const flags = parsed.values as Flags;
    const [head, ...rest] = parsed.positionals;

    if (!head) {
        return { args: [], command: "help", flags };
    }

    if (isGroup(head)) {
        const [sub, ...args] = rest;

        if (!sub) {
            if (flags.help) {
                return { args: [], command: "help", flags };
            }

            if (!(GROUPS[head] as ReadonlyArray<string>).includes("ls")) {
                throw new UsageError(`Missing subcommand. Try: ${GROUPS[head].map((name) => `${head} ${name}`).join(", ")}.`);
            }

            // `neore threads` alone lists, like `ls`.
            return { args: [], command: `${head} ls`, flags };
        }

        const allowed: ReadonlyArray<string> = GROUPS[head];

        if (!allowed.includes(sub)) {
            throw new UsageError(`Unknown command "${head} ${sub}". Try: ${allowed.map((name) => `${head} ${name}`).join(", ")}.`);
        }

        return { args, command: `${head} ${sub}`, flags };
    }

    if ((SINGLE_COMMANDS as ReadonlyArray<string>).includes(head)) {
        return { args: rest, command: head as (typeof SINGLE_COMMANDS)[number], flags };
    }

    throw new UsageError(`Unknown command "${head}". Run \`neore help\`.`);
};

/** `--limit` as a number in 1..100. */
export const limitFlag = (flags: Flags): number | undefined => {
    if (flags.limit === undefined) {
        return undefined;
    }

    const value = Number(flags.limit);

    if (!Number.isSafeInteger(value) || value < 1 || value > 100) {
        throw new UsageError("--limit must be an integer between 1 and 100.");
    }

    return value;
};

const EFFORT_DIGITS = /^\d{1,3}$/u;

/** `--effort` as an integer in 0..100, the scale of the app's reasoning-effort slider. */
export const effortFlag = (flags: Flags): number | undefined => {
    if (flags.effort === undefined) {
        return undefined;
    }

    // Digits only: `1e2`, ` 5` and `0x10` are numbers to `Number` but not what a person typed as a level.
    const value = Number(flags.effort);

    if (!EFFORT_DIGITS.test(flags.effort) || value > 100) {
        throw new UsageError("--effort must be an integer between 0 and 100.");
    }

    return value;
};

/** `--days` as a number in 1..365. */
export const daysFlag = (flags: Flags): number | undefined => {
    if (flags.days === undefined) {
        return undefined;
    }

    const value = Number(flags.days);

    if (!Number.isSafeInteger(value) || value < 1 || value > 365) {
        throw new UsageError("--days must be an integer between 1 and 365.");
    }

    return value;
};

const USAGE_GROUPINGS = ["day", "model", "project", "skill"] as const;

export const groupingFlag = (flags: Flags): (typeof USAGE_GROUPINGS)[number] | undefined => {
    if (flags.by === undefined) {
        return undefined;
    }

    const grouping = USAGE_GROUPINGS.find((candidate) => candidate === flags.by);

    if (!grouping) {
        throw new UsageError(`--by must be one of ${USAGE_GROUPINGS.join(", ")}.`);
    }

    return grouping;
};

export const requireArgument = (args: ReadonlyArray<string>, name: string): string => {
    const value = args[0];

    if (!value) {
        throw new UsageError(`Missing <${name}>.`);
    }

    return value;
};
