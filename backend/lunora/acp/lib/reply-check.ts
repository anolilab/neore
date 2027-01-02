/**
 * Whether a check (test, typecheck, lint, build) ran after the last file change of a coding agent's turn, and how it ended. Worked out when the turn ends,
 * since the tool calls are live only (`activity.ts`), and kept on the reply at `providerMetadata.neore.hostCheck`. It says only what the turn's events show:
 * "passed" needs one recognised check with recognised arguments, its own exit code of 0, and nothing after the last edit that is not such a check or a
 * known read-only command. A check whose result cannot be told is "unknown", never passed and never absent.
 * The reasoning, and what is not seen: `docs/agents/backend-acp.md`, "Checks under a reply".
 *
 * A command is the agent's and the repository's text. A label is built from the fixed words of `check-command.ts` alone, so no argument, path or value
 * of a command is ever stored.
 */
import type { Doc } from "../../_generated/dataModel";
import { type Check, type CommandKind, commandKind } from "./check-command";
import { commandOf, TITLE_CUT_AT } from "./command-title";
import { type CheckResult, type HostCheck, MAX_LABEL_CHARACTERS, MAX_LABELS } from "./reply-check-read";
import { readShellLine } from "./shell-line";

type ChunkEvent = NonNullable<Doc<"persistentChunks">["event"]>;

/** One tool call of a turn: where it was first and last reported, and the exit of the terminal it ran in, if one has ended. */
export interface CheckCall {
    exit?: Extract<ChunkEvent, { kind: "tool_output" }>["exit"];
    /** The computer's word that the terminal ran what the title says. */
    exitOfTitle?: boolean;
    first: number;
    last: number;
    /** A call of one of the agent's own sub-agents, not of the turn itself. */
    ofSubAgent?: true;
    status: string;
    title: string;
    toolKind: string;
}

export type CheckCalls = Map<string, CheckCall>;

const WRITE_KINDS = new Set(["delete", "edit", "move"]);
/** A call that ended this way changed nothing (`apps/desktop/src/acp/changes.ts` counts it the same). */
const WROTE_NOTHING = new Set(["cancelled", "declined", "failed"]);
const UNFINISHED = new Set(["in_progress", "pending"]);
/** Kinds of call, beside a command, that change no file. */
const READING_KINDS = new Set(["fetch", "read", "search", "switch_mode", "think"]);
/** An exit of these, or above, is of the shell or a limit (timed out, not found, not run, killed), not of the check. */
const FIRST_SHELL_EXIT = 126;
const TIMED_OUT_EXIT = 124;

const SHELLS = new Set(["bash", "sh", "zsh"]);

interface Line {
    checks: Check[];
    /** The exit code is of every check in it: recognised checks and read-only commands, joined by `&&` alone. */
    exitIsOfChecks: boolean;
    /** Nothing in it may have changed a file. */
    harmless: boolean;
    /** Beside the checks it only moves between folders, so a failed exit is one of theirs. */
    onlyChecks: boolean;
}

/** The script a line hands to a shell (`bash -lc "pnpm test"`), when that is all it does. */
const handedToShell = ([program = "", flag, script, ...more]: string[]): string | undefined =>
    SHELLS.has(program.slice(program.lastIndexOf("/") + 1)) && (flag === "-c" || flag === "-lc") && more.length === 0 ? script : undefined;

/** A command handed to a shell beside others: its checks are named, and nothing is said of how they ended. */
const kindOf = (words: string[]): CommandKind => {
    const script = handedToShell(words);

    return script === undefined
        ? commandKind(words)
        : { checks: readShellLine(script).commands.flatMap((command) => commandKind(command).checks), harmless: false, movesOnly: false };
};

const lineOf = (command: string, isWhole: boolean): Line => {
    const { commands, opaque, operators } = readShellLine(command);
    const script = !opaque && commands.length === 1 ? handedToShell(commands[0] as string[]) : undefined;

    if (script !== undefined) {
        return lineOf(script, isWhole);
    }

    const judged = commands.map((words) => kindOf(words));
    const harmless = isWhole && !opaque && !operators.includes("&") && judged.every((kind) => kind.harmless);

    return {
        checks: judged.flatMap((kind) => kind.checks),
        exitIsOfChecks: harmless && operators.every((operator) => operator === "&&"),
        harmless,
        onlyChecks: judged.every((kind) => kind.checks.length > 0 || kind.movesOnly),
    };
};

/**
 * How a check's call ended. An exit code counts only where the computer says its terminal ran the title; without one nothing says a check passed, and the
 * agent reporting the call as failed is taken at its word.
 */
const resultOf = ({ exit, exitOfTitle, status }: CheckCall, { exitIsOfChecks, onlyChecks }: Line): CheckResult => {
    if (!exitIsOfChecks) {
        return "unknown";
    }

    let failed = status === "failed";

    if (exit !== undefined) {
        const { code } = exit;

        if (!exitOfTitle || code === undefined || code === TIMED_OUT_EXIT || code >= FIRST_SHELL_EXIT) {
            return "unknown";
        }

        if (code === 0) {
            return failed ? "unknown" : "passed";
        }

        failed = true;
    }

    // `pnpm lint && pnpm test` that failed does not say which: its one label names both.
    return failed && onlyChecks ? "failed" : "unknown";
};

/** Notes what one stored event says of a call; events arrive in `seq` order. A sub-agent's calls are kept apart by the call that spawned it. */
export const noteCheckCall = (calls: CheckCalls, seq: number, event: ChunkEvent | undefined): void => {
    if (event?.kind === "tool_output") {
        const call = calls.get(event.id);

        if (call) {
            // The exit is the terminal's own: a later output without one is of a command that has not ended.
            call.exit = event.exit;
            call.exitOfTitle = event.exitOfTitle;
        }

        return;
    }

    if (event?.kind !== "tool" && event?.kind !== "child_tool") {
        return;
    }

    const key = event.kind === "tool" ? event.id : `${event.spawnId}\n${event.id}`;
    const known = calls.get(key);

    // An exit was compared with the title it was reported beside.
    const kept = known?.title === event.title ? known : undefined;

    calls.set(key, {
        ...kept,
        first: known?.first ?? seq,
        last: seq,
        status: event.status,
        title: event.title,
        toolKind: event.toolKind,
        ...(event.kind === "child_tool" && { ofSubAgent: true }),
    });
};

const labelOf = ({ checks, exitIsOfChecks }: Line): string => {
    const label = checks.map(({ name, narrowed }) => (narrowed ? `${name} …` : name)).join(exitIsOfChecks ? " && " : ", ");

    return label.length > MAX_LABEL_CHARACTERS ? `${label.slice(0, MAX_LABEL_CHARACTERS - 1)}…` : label;
};

/**
 * The check line of a turn that changed files, or `undefined` when no edit of the agent's is among the calls: then nothing says where the last change
 * stands. The worst result of the checks that ran after it wins (failed, then unknown, then passed). An edit that never ended is later than everything,
 * and one call after the last edit that may have changed files leaves every result unknown.
 */
export const hostCheckOf = (calls: CheckCalls | undefined): HostCheck | undefined => {
    const all = [...(calls?.values() ?? [])];
    const edits = all.filter((call) => WRITE_KINDS.has(call.toolKind) && !WROTE_NOTHING.has(call.status));

    if (edits.length === 0) {
        return undefined;
    }

    const editedAt = Math.max(...edits.map((call) => (UNFINISHED.has(call.status) ? Infinity : call.last)));
    const later = all
        .filter((call) => call.last > editedAt && call.status !== "declined" && !WRITE_KINDS.has(call.toolKind))
        .map((call) => {
            const ranCommand = call.toolKind === "execute" || call.exit !== undefined;

            return { call, line: ranCommand ? lineOf(commandOf(call.title), call.title.length < TITLE_CUT_AT) : undefined };
        });
    const isUnsure = later.some(({ call, line }) => (line ? !line.harmless : !READING_KINDS.has(call.toolKind)));
    const runs = later.flatMap(({ call, line }) =>
        line === undefined || line.checks.length === 0
            ? []
            : // One that began before the edit ended may not have seen it.
              [{ label: labelOf(line), result: isUnsure || call.first <= editedAt ? ("unknown" as const) : resultOf(call, line) }],
    );
    const result = (["failed", "unknown", "passed"] as const).find((candidate) => runs.some((run) => run.result === candidate)) ?? "none";
    const labels = [...new Set(runs.filter((run) => run.result === result).map((run) => run.label))];

    // repo-rule-disable-next-line slice-splits-surrogate-pair -- an array of labels, not text
    return { labels: labels.slice(0, MAX_LABELS), result };
};
