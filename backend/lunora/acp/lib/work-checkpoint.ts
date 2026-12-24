/**
 * What a coding agent's last turn left of its work: its latest plan and the last commands it ran in a terminal, kept on
 * the session (`acpSessions.checkpoint`) so a switch can carry it in its handoff (`agent/work-state.ts`). Not a file
 * checkpoint (`checkpoint-rows.ts`).
 *
 * The turn bookkeeping is the field itself: every turn that begins drops it (`createHostStream`) and only that turn's end
 * writes one: the computer's `turn_end`, or a Stop from here while the computer is online (`finish.ts`), taken back if
 * the computer never takes the cancel (`calls.ts`). A turn that never ends that way (the computer crashed or went out of
 * reach, the agent was killed, the turn was reaped or revoked) leaves none, so an earlier turn's state is never carried
 * as current. A restore of the folder's files drops it too, when it is asked for and when it ends (`checkpoints.ts`,
 * `restore-end.ts`): it can undo what the plan says is done.
 *
 * Everything here is text a coding agent wrote: titles and commands go through `redactSecrets` and `holdsBareSecret`, and
 * output is never read.
 */
import type { Doc, Id } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { walkPath } from "../../agent/branch-rows";
import { isContextResetRow } from "../../agent/context-reset-shape";
import {
    cleanTitle,
    MAX_ACTIVE_SHOWN,
    MAX_CHECKS_SHOWN,
    MAX_DONE_SHOWN,
    oneLine,
    WITHHELD_TITLE,
    type WorkCheck,
    type WorkState,
} from "../../agent/work-state";
import { viewText } from "../../chat/lib/sensitive-terms";
import { logger } from "../../lib/logger";
import { patchById } from "../../lib/patch";
import { redactSecrets } from "../../lib/secret-redaction";
import { holdsBareSecret, looksLikePassword } from "./bare-secret";
import { dropWorkCheckpoint } from "./drop-work-checkpoint";
import { newestHostStream } from "./host-streams";
import { hasOpenRestoreApply } from "./open-calls";
import { sessionOfThread } from "./sessions";

type Checkpoint = NonNullable<Doc<"acpSessions">["checkpoint"]>;
type Chunk = Pick<Doc<"persistentChunks">, "event">;
type ChunkEvent = NonNullable<Doc<"persistentChunks">["event"]>;

/** The newest chunks of a turn that are read for its commands. Its plan is read by its `seq` (`hostPlanSeq`), however old. */
const NEWEST_CHUNKS = 200;

/** Rows looked at for the turn's prompt: nothing but its reply and a divider or two can follow the last turn. */
const SCAN_ROWS = 20;

/** The desktop cuts a tool call's title here, so a title this long may have lost the part that says what else it ran. */
const TITLE_CUT_AT = 500;

/** Longest one word of a command's short form may be; a longer one ends it, never cut. */
const WORD_MAX_CHARACTERS = 40;

const BACKTICKED = /^`([\s\S]*)`$/;
// A leading `cd dir &&` changes where the command runs, not which command the exit code is of.
const LEADING_CD = /^cd\s+[^\s;&|]+\s*&&\s*/;
// The `&` of a redirection (`2>&1`, `&>log`) starts no second command.
const REDIRECTION_AMPERSAND = />&|&>/g;
const SEVERAL_COMMANDS = /[\n\r;|&]/;
const ASSIGNMENT = /^[a-z_]\w*=/i;
// An assignment, a redirection, a substitution or anything quoted.
const SHELL_SYNTAX = /[="'`$<>(){}\\]/;
const PATH_SEPARATOR = /[\\/]/;
/** Commands that sign in: only there is a plain argument that reads as a password taken for one. */
const SIGNS_IN = /^(?:auth|login|passwd|sshpass|unlock)$/i;

/** A flag or shell syntax: the short form stops before it. */
const stopsTheForm = (word: string): boolean => word.startsWith("-") || word.startsWith("+") || SHELL_SYNTAX.test(word);

/** The command a tool call's title holds, without the backticks an agent may wrap it in. */
const commandOf = (title: string): string => viewText(title).trim().replace(BACKTICKED, "$1").trim();

/**
 * A command's short form: the executable's name and at most two words after it, up to the first flag. `undefined` when
 * the exit code could not be said to be that command's (a pipeline, a chain, a title that was cut), and the withheld line
 * when the whole command holds something that looks like a secret.
 */
export const checkLabelOf = (title: string): string | undefined => {
    if (title.length >= TITLE_CUT_AT) {
        return undefined;
    }

    const command = commandOf(title);

    // Before anything is cut: a secret cut short can stop matching.
    if (redactSecrets(command) !== command || holdsBareSecret(command)) {
        return WITHHELD_TITLE;
    }

    const single = command.replace(LEADING_CD, "").replaceAll(REDIRECTION_AMPERSAND, ">");

    if (SEVERAL_COMMANDS.test(single)) {
        return undefined;
    }

    const words = oneLine(single).split(" ");

    while (ASSIGNMENT.test(words[0] ?? "")) {
        words.shift();
    }

    const [first = "", ...rest] = words;
    const form = [first.split(PATH_SEPARATOR).at(-1) ?? ""];

    for (const word of rest) {
        if (form.length > 2 || stopsTheForm(word) || word.length > WORD_MAX_CHARACTERS) {
            break;
        }

        form.push(word);
    }

    const [executable = "", ...shown] = form;

    if (executable === "" || stopsTheForm(executable) || executable.length > WORD_MAX_CHARACTERS) {
        return undefined;
    }

    // A password given as a plain argument (`vault login hunter2`) has no flag or name to show it.
    return form.some((word) => SIGNS_IN.test(word)) && shown.some((word) => looksLikePassword(word)) ? WITHHELD_TITLE : form.join(" ");
};

const STATUS_OF_PLAN = { completed: "done", in_progress: "in_progress", pending: "open" } as const;

/** The plan in the closed shape, cut to what a handoff can show (in the plan's order) with the rest counted. */
const tasksOfPlan = (plan: Extract<ChunkEvent, { kind: "plan" }>["entries"]): Pick<Checkpoint, "entries" | "omitted"> => {
    const tasks: Checkpoint["entries"] = plan.flatMap(({ content, status }) => {
        // Judged whole, before the cut `cleanTitle` makes.
        const title = holdsBareSecret(oneLine(viewText(content))) ? WITHHELD_TITLE : cleanTitle(content);

        return title === undefined ? [] : [{ status: STATUS_OF_PLAN[status], title }];
    });
    const done = tasks.filter((task) => task.status === "done");
    const unfinished = [...tasks.filter((task) => task.status === "in_progress"), ...tasks.filter((task) => task.status === "open")];
    const kept = new Set([...done.slice(-MAX_DONE_SHOWN), ...unfinished.slice(0, MAX_ACTIVE_SHOWN)]);
    const omitted = { done: Math.max(0, done.length - MAX_DONE_SHOWN), open: Math.max(0, unfinished.length - MAX_ACTIVE_SHOWN) };

    return {
        entries: tasks.filter((task) => kept.has(task)),
        ...((omitted.done > 0 || omitted.open > 0) && { omitted }),
    };
};

/**
 * The newest plan and the newest terminal commands of a turn's chunks (newest first), or `undefined` when they hold
 * neither. A command's newest report decides it: one run again and not finished, or ended by a signal, hides the older
 * exit code of the same command.
 */
export const checkpointStateOf = (newestFirst: ReadonlyArray<Chunk>): Pick<Checkpoint, "entries" | "lastChecks" | "omitted"> | undefined => {
    let plan: Extract<ChunkEvent, { kind: "plan" }>["entries"] | undefined;
    // Keyed by call, in the order of each call's newest report.
    const calls = new Map<string, { output?: Extract<ChunkEvent, { kind: "tool_output" }>; tool?: Extract<ChunkEvent, { kind: "tool" }> }>();
    const callOf = (id: string) => {
        const call = calls.get(id) ?? {};

        calls.set(id, call);

        return call;
    };

    for (const { event } of newestFirst) {
        switch (event?.kind) {
            case "plan": {
                plan ??= event.entries;
                break;
            }
            case "tool": {
                callOf(event.id).tool ??= event;
                break;
            }
            case "tool_output": {
                callOf(event.id).output ??= event;
                break;
            }
            default: {
                break;
            }
        }
    }

    const lastChecks: WorkCheck[] = [];
    const seen = new Set<string>();

    for (const { output, tool } of calls.values()) {
        if (lastChecks.length === MAX_CHECKS_SHOWN) {
            break;
        }

        // A call that ran no command has no check.
        if (tool === undefined || (output?.exit === undefined && tool.toolKind !== "execute")) {
            continue;
        }

        // By the whole command, not its short form: two commands that shorten alike are not one.
        const command = commandOf(tool.title);
        const label = checkLabelOf(tool.title);

        if (label === undefined || seen.has(command)) {
            continue;
        }

        seen.add(command);

        if (output?.exit?.code !== undefined) {
            lastChecks.push({ exit: output.exit.code, label });
        }
    }

    const tasks = tasksOfPlan(plan ?? []);

    return tasks.entries.length === 0 && lastChecks.length === 0 ? undefined : { ...tasks, lastChecks };
};

/**
 * Writes the checkpoint of a turn that just ended. Nothing to write leaves the session without one, as the turn's start
 * left it. A turn that ended as `interrupted` was lost by the computer, so what it posted may stop short of what the
 * agent did: none. Nor while another turn is live on the thread.
 */
const writeWorkCheckpoint = async (
    ctx: MutationCtx,
    args: {
        /** The slot of the turn's newest plan, when it posted one. */
        planSeq: number | undefined;
        reason: "cancelled" | "failed" | "finished" | "interrupted" | "stopped";
        session: Doc<"acpSessions">;
        stream: Doc<"persistentStreams">;
        thread: Doc<"threads">;
    },
    now: number,
): Promise<void> => {
    const { planSeq, reason, session, stream, thread } = args;

    if (reason === "interrupted" || (await newestHostStream(ctx, thread._id, ["pending", "streaming"])) !== undefined) {
        return;
    }

    const { page } = await ctx.db.persistentChunks.findMany({ limit: NEWEST_CHUNKS, orderBy: [{ seq: "desc" }], where: { streamId: stream._id } });
    // A plan older than the page goes after it: the chunks stay newest first.
    const plan =
        planSeq === undefined || page.some((chunk) => chunk.seq === planSeq)
            ? null
            : await ctx.db.persistentChunks.findFirst({ where: { seq: planSeq, streamId: stream._id } });
    const state = checkpointStateOf(plan ? [...page, plan] : page);

    if (state) {
        await patchById(ctx.db, "acpSessions", session._id, {
            checkpoint: { ...state, capturedAt: now, promptMessageId: stream.messageId, summaryEpoch: thread.summaryEpoch ?? 0 },
        });
    }
};

/**
 * A Stop whose cancel the computer never took: its agent may have worked on unseen, so what the Stop kept of that turn
 * goes. A cancel that names no turn (a clone's or a commit's) finds no stream.
 */
export const dropUnstoppedWork = async (ctx: MutationCtx, turnId: string): Promise<void> => {
    const stream = await ctx.db.persistentStreams.findFirst({ where: { hostTurnId: turnId } });

    if (!stream) {
        return;
    }

    const session = await sessionOfThread(ctx, stream.threadId as Id<"threads">);

    if (session?.checkpoint?.promptMessageId === stream.messageId) {
        await dropWorkCheckpoint(ctx, session);
    }
};

/** What a later switch would carry is worth less than the reply and the turn's end: a failure here costs only the former. */
export const recordWorkCheckpoint = async (ctx: MutationCtx, args: Parameters<typeof writeWorkCheckpoint>[1], now: number): Promise<void> => {
    try {
        await writeWorkCheckpoint(ctx, args, now);
    } catch (error) {
        logger.warn("acp: the turn's work checkpoint was not kept", {
            error: error instanceof Error ? error.message : String(error),
            sessionId: args.session._id,
            threadId: args.thread._id,
        });
    }
};

/**
 * The work state a switch from `session` carries, or `undefined` when the checkpoint does not describe the path ending at
 * `leaf` (a branch without its turn, a `/clear` after it, a reply edited in place since) or the files it speaks of may have
 * changed back: a restore (not a dry run) is open, or one ended that the agent has not been told of.
 */
export const workStateOfSession = async (
    ctx: Pick<MutationCtx, "db">,
    thread: Doc<"threads">,
    session: Doc<"acpSessions">,
    leaf: Doc<"messages">,
): Promise<WorkState | undefined> => {
    const { checkpoint } = session;

    if (!checkpoint || session.restoreNoticePending === true || checkpoint.summaryEpoch !== (thread.summaryEpoch ?? 0)) {
        return undefined;
    }

    // A turn typed on the computer is not held back by an open restore, so it can have written the state after the restore was asked for.
    if (await hasOpenRestoreApply(ctx, session.deviceId, thread._id, Date.now())) {
        return undefined;
    }

    const { rows } = await walkPath(ctx, thread._id, leaf, { limit: SCAN_ROWS });

    for (const row of rows) {
        if (isContextResetRow(row)) {
            return undefined;
        }

        if ((row._id as string) === checkpoint.promptMessageId) {
            const { capturedAt, entries, lastChecks, omitted } = checkpoint;

            return { capturedAt, entries, lastChecks, ...(omitted && { omitted }) };
        }
    }

    return undefined;
};

/**
 * A switch that stays in the thread: the state moves from the session it leaves to the one it opened, which holds it until
 * a turn of its own begins. So a switch on from an agent that never ran still carries it.
 */
export const moveWorkCheckpoint = async (
    ctx: MutationCtx,
    args: { from: Doc<"acpSessions"> | undefined; leaf: Doc<"messages">; thread: Doc<"threads"> },
): Promise<void> => {
    const { from, leaf, thread } = args;

    if (from?.checkpoint === undefined) {
        return;
    }

    const next = await sessionOfThread(ctx, thread._id);

    if (next && next._id !== from._id && (await workStateOfSession(ctx, thread, from, leaf))) {
        await patchById(ctx.db, "acpSessions", next._id, { checkpoint: from.checkpoint });
    }

    await dropWorkCheckpoint(ctx, from);
};
