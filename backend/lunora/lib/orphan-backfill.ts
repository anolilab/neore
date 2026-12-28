/**
 * The backfill of rows that outlived their parent on a user's shard (`docs/agents/orphan-sweeps.md`): the runs of a task deleted before its delete
 * took them, the rows of a workflow, and what a coding agent, a browser, a sandbox or a knowledge link left in a chat deleted before the chat's own
 * delete took them. It counts, and deletes only while `ORPHAN_ROWS_SWEEP_DELETE` is `true` or `1`.
 *
 * - **One walk of the census.** `dispatchOrphanBackfill` (root, every ten minutes) sends the shards of `shardActivity`, dormant ones too, a few
 *   at a time (`SHARDS_PER_RUN`), to {@link sweepOrphansOfShard}, and keeps its place and the totals in one claim row per stage.
 * - **A pass on one shard** walks the kinds below a page at a time, each page scheduled by the run before it, and reports what it found to the root
 *   (`reportShardPass`). A deleting pass repeats until one finds nothing and skips nothing; only then does the shard get its `done` marker, which a
 *   pass that skipped a row for an unreadable parent never writes. The root logs the totals of a round once every shard has reported.
 * - A row is an orphan when its parent is absent from the primary (the rows below name a parent on the same shard, or a `.global()` one that is
 *   asked from the primary), more than a day old, and the parent is asked about again right before its cascade runs. An unreadable parent keeps
 *   the row and counts as skipped. A shard with an erasure or a merge in flight is skipped whole: a copied row can keep its old creation time and
 *   arrive before its parent.
 * - `skillInvocations` is not here: its `threadId` may name another person's chat, whose row is on the owner's shard, so a local miss proves nothing.
 * - `workflowVersions` and `workflowPresence` of a collaborator can be written on their shard for a project another shard deletes, and nothing in
 *   that delete reaches them, so those two kinds are periodic: a shard with a `done` marker still walks them in every later round (weekly).
 *
 * Names here are distinct on purpose: the account-erasure guard follows calls by name (`gdpr/erasure-coverage.guard.test.ts`).
 */
import { v } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import type { MutationCtx } from "../_generated/server";
import { internalMutation } from "../_generated/server";
import { recordSessionGone } from "../acp/lib/session-over";
import { deleteAcpRowsOfThread } from "../acp/lib/thread-rows";
import { recordWorktreesGone } from "../acp/lib/worktree-gone";
import { deleteBrowserSessionsOfThread } from "../browser/gdpr";
import { deleteCodingAgentRunsOfTask, deleteCodingAgentRunsOfThread } from "../coding-agents/gdpr";
import { orphanRowsSweepDeletes } from "../env";
import { deleteKnowledgeLinksOfThread } from "../knowledge/gdpr";
import { deleteSandboxSessionsOfThread } from "../sandbox/gdpr";
import { deleteRowsOfTask } from "../tasks/gdpr";
import { eraseWorkflowRowsOfProject } from "../workflow/gdpr";
import { MERGE_MARKER_MAX_AGE_MS } from "./account-moves";
import { claimOnce, claimRow, putClaimResult } from "./claim-once";
import { enqueueJob } from "./job-queue";
import { logger } from "./logger";
import type { OrphanCounts } from "./orphan-sweep";
import { addCounts, emptyCounts, logCounts, oldEnough, parentState, vOrphanCounts, withOrphan } from "./orphan-sweep";
import { currentUserShard, ROOT_SHARD_KEY } from "./shard-context";
import { runAfterOnShard } from "./shard-scheduler";
import { MAX_LENGTH } from "./validators";

const backfillLogger = logger.scope("orphan-backfill");

type Stage = "count" | "delete";

const vStage = v.union(v.literal("count"), v.literal("delete"));

/** Shards one dispatcher run sends. */
export const SHARDS_PER_RUN = 10;

/** Parents whose cascade one deleting page runs: each cascade is a page of its own already. */
const PARENTS_PER_PAGE = 2;

/** Passes a deleting shard makes at most before it reports that it is not done. */
const MAX_PASSES = 10;

/**
 * How long a round waits before the next. A counting round has no marker, so each one walks every kind and the counts of one day can be set
 * against the next: daily for the first rounds, weekly after (which still shows a leak that starts later). A deleting round that skipped or left
 * something starts again a day later; a clean one waits a week, and walks only the periodic kinds.
 */
const DAY_ROUND_MS = 24 * 3_600_000;
const WEEK_ROUND_MS = 7 * 24 * 3_600_000;
const DAILY_COUNTING_ROUNDS = 3;

/** A round whose shards have not all reported after this is logged as waiting, and goes on. */
const REPORT_WAIT_MS = 24 * 3_600_000;

const TEN_YEARS_MS = 10 * 365 * 24 * 3_600_000;

const STATE_SCOPE = "orphan-backfill-state";
const MARKER_SCOPE = "orphan-backfill-marker";
const REPORT_SCOPE = "orphan-backfill-report";

interface Row {
    createdAt: number;
    id: string;
    parent: string | undefined;
}

interface Kind {
    /** The name the counts carry. */
    name: string;
    /** Rows one page reads: no more than the cascade's own page for the same rows, which its module sized for what a transaction may read. */
    pageRows: number;
    /** The parent of a row of the table, or `undefined` for a row this kind does not take. */
    parentOf: (row: Record<string, unknown>) => string | undefined;
    /** Walked again in every later round, whatever the shard's marker says. */
    periodic?: boolean;
    /** Which of the parents exist: throws when they cannot be read. */
    present: (ctx: MutationCtx, ids: ReadonlyArray<string>) => Promise<ReadonlySet<string>>;
    /** Deletes one page of what hangs on an absent parent, through the parent's own cascade. `true` when nothing is left. */
    remove: (ctx: MutationCtx, parent: string) => Promise<boolean>;
    table: string;
}

const idText = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

const presentOnShard = (table: "tasks" | "threads") => async (ctx: MutationCtx, ids: ReadonlyArray<string>) => {
    const rows = await Promise.all(
        ids.map(async (id) => (table === "tasks" ? await ctx.db.get("tasks", id as Id<"tasks">) : await ctx.db.get("threads", id as Id<"threads">))),
    );

    return new Set(ids.filter((_id, index) => rows[index] !== null));
};

const presentProjects = async (ctx: MutationCtx, ids: ReadonlyArray<string>): Promise<ReadonlySet<string>> => {
    const { page } = await ctx.db.projects.findMany({
        consistency: "primary",
        limit: ids.length,
        where: { _id: { in: ids.map((id) => ctx.db.asId("projects", id)) } },
    });

    return new Set(page.map((row) => row._id as string));
};

/** A coding agent's sessions of a deleted chat: the computer is told the sessions and worktrees are gone first, as the chat's own delete does. */
const removeAcpOfThread = async (ctx: MutationCtx, threadId: string): Promise<boolean> => {
    const { page } = await ctx.db.acpSessions.findMany({ limit: 1, where: { threadId: threadId as Id<"threads"> } });
    const [first] = page;

    if (first !== undefined && first.userId !== undefined) {
        const thread = { _id: threadId as Id<"threads">, deletedAt: ctx.now, runner: "host" as const, userId: first.userId };

        await recordWorktreesGone(ctx, thread);
        await recordSessionGone(ctx, thread);
    }

    return await deleteAcpRowsOfThread(ctx, threadId as Id<"threads">);
};

const KINDS: ReadonlyArray<Kind> = [
    {
        name: "taskRuns",
        pageRows: 20,
        parentOf: (row) => idText(row["taskId"]),
        present: presentOnShard("tasks"),
        remove: async (ctx, parent) => await deleteRowsOfTask(ctx, parent as Id<"tasks">),
        table: "taskRuns",
    },
    {
        name: "codingAgentRunsOfTasks",
        pageRows: 20,
        parentOf: (row) => idText(row["taskId"]),
        present: presentOnShard("tasks"),
        remove: async (ctx, parent) => await deleteCodingAgentRunsOfTask(ctx, parent as Id<"tasks">),
        table: "codingAgentRuns",
    },
    {
        name: "codingAgentRunsOfChats",
        pageRows: 20,
        parentOf: (row) => (idText(row["taskId"]) === undefined ? idText(row["threadId"]) : undefined),
        present: presentOnShard("threads"),
        remove: async (ctx, parent) => await deleteCodingAgentRunsOfThread(ctx, parent as Id<"threads">),
        table: "codingAgentRuns",
    },
    ...(["workflowExecutions", "workflowVersions", "workflowPresence"] as const).map((table): Kind => {
        return {
            name: table,
            pageRows: table === "workflowPresence" ? 50 : 5,
            ...(table !== "workflowExecutions" && { periodic: true }),
            parentOf: (row) => idText(row["projectId"]),
            present: presentProjects,
            remove: async (ctx, parent) => (await eraseWorkflowRowsOfProject(ctx, parent as Id<"projects">)) === "done",
            table,
        };
    }),
    {
        name: "acpSessions",
        pageRows: 20,
        parentOf: (row) => idText(row["threadId"]),
        present: presentOnShard("threads"),
        remove: removeAcpOfThread,
        table: "acpSessions",
    },
    {
        name: "acpHandoffWork",
        pageRows: 20,
        parentOf: (row) => idText(row["threadId"]),
        present: presentOnShard("threads"),
        remove: removeAcpOfThread,
        table: "acpHandoffWork",
    },
    {
        name: "browserSessions",
        pageRows: 25,
        parentOf: (row) => idText(row["threadId"]),
        present: presentOnShard("threads"),
        remove: async (ctx, parent) => await deleteBrowserSessionsOfThread(ctx, parent as Id<"threads">),
        table: "browserSessions",
    },
    {
        name: "sandboxSessions",
        pageRows: 25,
        parentOf: (row) => idText(row["threadId"]),
        present: presentOnShard("threads"),
        remove: async (ctx, parent) => await deleteSandboxSessionsOfThread(ctx, parent as Id<"threads">),
        table: "sandboxSessions",
    },
    {
        name: "knowledgeCollectionLinks",
        pageRows: 50,
        parentOf: (row) => idText(row["threadId"]),
        present: presentOnShard("threads"),
        remove: async (ctx, parent) => await deleteKnowledgeLinksOfThread(ctx, parent as Id<"threads">),
        table: "knowledgeCollectionLinks",
    },
];

/** The kind names, for the docs and the tests. */
export const ORPHAN_KIND_NAMES: ReadonlyArray<string> = KINDS.map((kind) => kind.name);

/** The tables of a shard are read whole by a raw cursor, as the guest merge does: an index would name a parent, and a row with none is not an orphan. */
type RawPager = {
    query: (table: string) => {
        paginate: (options: {
            cursor: string | null;
            numItems: number;
        }) => Promise<{ continueCursor: string; isDone: boolean; page: Record<string, unknown>[] }>;
    };
};

const readOrphanPage = async (ctx: MutationCtx, kind: Kind, cursor: string | null): Promise<{ cursor: string | null; rows: Row[] }> => {
    const page = await (ctx.db as unknown as RawPager).query(kind.table).paginate({ cursor, numItems: kind.pageRows });
    const rows = page.page.flatMap((row) => {
        const parent = kind.parentOf(row);

        return parent === undefined ? [] : [{ createdAt: row["_creationTime"] as number, id: row["_id"] as string, parent }];
    });

    return { cursor: page.isDone ? null : page.continueCursor, rows };
};

const kindsOf = (periodicOnly: boolean): ReadonlyArray<Kind> => (periodicOnly ? KINDS.filter((kind) => kind.periodic === true) : KINDS);

const orphanReadFailed = (what: string) => (error: unknown) => {
    backfillLogger.error(`Reading ${what} during the orphan backfill failed; the rows are kept`, { error });
};

const vCountsByKind = v.record(v.string(), vOrphanCounts);

/** One page of one kind. Returns the counts it adds. */
const sweepOnePage = async (
    ctx: MutationCtx,
    kind: Kind,
    cursor: string | null,
    deleting: boolean,
    isBusy: () => Promise<boolean>,
): Promise<{ added: OrphanCounts; busy?: true; cursor: string | null }> => {
    const { cursor: next, rows } = await readOrphanPage(ctx, kind, cursor);
    let added: OrphanCounts = { ...emptyCounts(), examined: rows.length };
    const parents = [...new Set(rows.flatMap((row) => (row.parent === undefined ? [] : [row.parent])))];
    let present: ReadonlySet<string> | undefined;

    try {
        present = parents.length === 0 ? new Set() : await kind.present(ctx, parents);
    } catch (error) {
        orphanReadFailed(`the parents of ${kind.name}`)(error);
        added = { ...added, skipped: rows.length };

        return { added, cursor: next };
    }

    const gone = new Set<string>();

    for (const row of rows) {
        if (row.parent === undefined || present.has(row.parent) || !oldEnough(row.createdAt, ctx.now)) {
            continue;
        }

        added = withOrphan(added, row.createdAt);
        gone.add(row.parent);
    }

    if (!deleting) {
        return { added, cursor: next };
    }

    // An erasure or a merge that began since the pass started: nothing is deleted, and the pass says the shard is busy.
    if (gone.size > 0 && (await isBusy())) {
        return { added, busy: true, cursor: next };
    }

    for (const parent of [...gone].slice(0, PARENTS_PER_PAGE)) {
        // Asked again by itself, right before: a parent that appeared since the page was read keeps what hangs on it.
        const again = await parentState(parent, async (ids) => await kind.present(ctx, ids), orphanReadFailed(`a parent of ${kind.name}`));

        if (again === "unreadable") {
            added = { ...added, skipped: added.skipped + 1 };
        } else if (again === "absent") {
            await kind.remove(ctx, parent);
        }
    }

    return { added, cursor: next };
};

interface PassState {
    /** The counts of the first pass of this stage, per kind: what the shard had. */
    first?: Record<string, OrphanCounts>;
    kind: number;
    onlyPeriodic: boolean;
    pass: number;
    round: number;
    stage: Stage;
    /** The counts of the pass under way, per kind. */
    tally: Record<string, OrphanCounts>;
}

const totalOfTally = (tally: Record<string, OrphanCounts>): OrphanCounts => {
    let total = emptyCounts();

    for (const counts of Object.values(tally)) {
        total = addCounts(total, counts);
    }

    return total;
};

const reportPassEnd = async (state: PassState, shard: string, outcome: { done: boolean; stopped?: boolean }): Promise<void> => {
    await enqueueJob(
        internal.lib.orphan_backfill.reportShardPass,
        {
            counts: state.first ?? state.tally,
            done: outcome.done,
            passes: state.pass + 1,
            round: state.round,
            shard,
            stage: state.stage,
            ...(outcome.stopped === true && { stopped: true }),
        },
        { shardKey: ROOT_SHARD_KEY },
    );
};

/**
 * One page of a pass over one shard, the next page scheduled by this run. The deleting switch is read here, at every page: off, a deleting pass
 * stops and says so.
 */
export const sweepOrphansOfShard = internalMutation
    .input({
        cursor: v.optional(v.string().max(MAX_LENGTH.cursor)),
        first: v.optional(vCountsByKind),
        kind: v.optional(v.number()),
        onlyPeriodic: v.optional(v.boolean()),
        pass: v.optional(v.number()),
        round: v.number(),
        stage: vStage,
        tally: v.optional(vCountsByKind),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const shard = currentUserShard();

        if (shard === undefined) {
            return null;
        }

        const state: PassState = {
            ...(args.first !== undefined && { first: args.first }),
            kind: args.kind ?? 0,
            onlyPeriodic: args.onlyPeriodic ?? (args.stage === "delete" && (await claimRow(ctx, MARKER_SCOPE, args.stage)) !== null),
            pass: args.pass ?? 0,
            round: args.round,
            stage: args.stage,
            tally: args.tally ?? {},
        };
        const schedule = async (next: Partial<PassState> & { cursor?: string }): Promise<void> => {
            await ctx.scheduler.runAfter(0, internal.lib.orphan_backfill.sweepOrphansOfShard, {
                ...(next.cursor !== undefined && { cursor: next.cursor }),
                ...((next.first ?? state.first) !== undefined && { first: next.first ?? state.first }),
                kind: next.kind ?? state.kind,
                onlyPeriodic: state.onlyPeriodic,
                pass: next.pass ?? state.pass,
                round: state.round,
                stage: state.stage,
                tally: next.tally ?? state.tally,
            });
        };

        if (state.stage === "delete" && !orphanRowsSweepDeletes()) {
            await reportPassEnd(state, shard, { done: false, stopped: true });

            return null;
        }

        // A shard with an erasure or a merge in flight is left whole: a copied row can keep its old creation time and arrive before its parent.
        // Asked at the start of a pass, and again before every cascade of a deleting one: a marker can be written while the pass runs.
        const isBusy = async (): Promise<boolean> => {
            const { page: moves } = await ctx.db.accountMoves.findMany({ consistency: "primary", where: { userId: shard } });

            // The rule of `lib/account-moves.ts`: an erasure always fences; a merge or an import only while it is young enough to be alive, so one that was given up does not leave the shard busy for ever.
            return moves.some((move) => move.kind === "erasing" || move.createdAt > ctx.now - MERGE_MARKER_MAX_AGE_MS);
        };
        const stopBusy = async (): Promise<null> => {
            const busy = { ...emptyCounts(), skipped: 1 };

            await reportPassEnd({ ...state, first: { ...(state.first ?? state.tally), shardBusy: busy } }, shard, { done: false });

            return null;
        };

        if (args.kind === undefined && (await isBusy())) {
            return await stopBusy();
        }

        const kinds = kindsOf(state.onlyPeriodic);
        const kind = kinds[state.kind];

        if (kind === undefined) {
            // The end of a pass.
            const total = totalOfTally(state.tally);
            const first = state.first ?? state.tally;

            if (state.stage === "count" || total.skipped > 0 || total.orphans === 0 || state.pass + 1 >= MAX_PASSES) {
                const done = total.skipped === 0 && (state.stage === "count" || total.orphans === 0);

                // A shard is not done while an erasure or a merge is moving rows onto it: they may arrive without their parent.
                if (done && (await isBusy())) {
                    return await stopBusy();
                }

                if (done && state.stage === "delete" && !state.onlyPeriodic) {
                    await putClaimResult(ctx, MARKER_SCOPE, state.stage, { claimedAt: ctx.now, result: "done", ttlMs: TEN_YEARS_MS });
                }

                await reportPassEnd({ ...state, first }, shard, { done });

                return null;
            }

            await schedule({ first, kind: 0, pass: state.pass + 1, tally: {} });

            return null;
        }

        const { added, busy, cursor } = await sweepOnePage(ctx, kind, args.cursor ?? null, state.stage === "delete", isBusy);

        if (busy === true) {
            return await stopBusy();
        }

        const tally = { ...state.tally, [kind.name]: addCounts(state.tally[kind.name] ?? emptyCounts(), added) };

        await schedule(cursor === null ? { kind: state.kind + 1, tally } : { cursor, tally });

        return null;
    });

interface RoundState {
    after?: string;
    censusDone: boolean;
    dispatched: number;
    dispatchedAt: number;
    doneAt?: number;
    nextRoundAt?: number;
    notDone: number;
    reported: number;
    round: number;
    startedAt: number;
    tables: Record<string, OrphanCounts>;
}

const newRound = (round: number, now: number): RoundState => {
    return { censusDone: false, dispatched: 0, dispatchedAt: now, notDone: 0, reported: 0, round, startedAt: now, tables: {} };
};

const readRound = async (ctx: MutationCtx, stage: Stage): Promise<RoundState | undefined> => {
    const row = await claimRow(ctx, STATE_SCOPE, stage);

    return row?.result === undefined ? undefined : (JSON.parse(row.result) as RoundState);
};

const writeRound = async (ctx: MutationCtx, stage: Stage, state: RoundState): Promise<void> => {
    const existing = await claimRow(ctx, STATE_SCOPE, stage);

    await putClaimResult(ctx, STATE_SCOPE, stage, { claimedAt: existing?.claimedAt ?? ctx.now, result: JSON.stringify(state), ttlMs: TEN_YEARS_MS });
};

/** A shard's pass is over: its counts join the round's totals, once however often the message comes. */
export const reportShardPass = internalMutation
    .input({
        counts: vCountsByKind,
        done: v.boolean(),
        passes: v.number(),
        round: v.number(),
        shard: v.string().max(MAX_LENGTH.id),
        stage: vStage,
        stopped: v.optional(v.boolean()),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const state = await readRound(ctx, args.stage);

        if (
            state === undefined ||
            state.round !== args.round ||
            !(await claimOnce(ctx, REPORT_SCOPE, `${args.stage}:${String(args.round)}:${args.shard}`, 7 * 24 * 3_600_000))
        ) {
            return null;
        }

        const tables = { ...state.tables };

        for (const [name, counts] of Object.entries(args.counts)) {
            tables[name] = addCounts(tables[name] ?? emptyCounts(), counts);
        }

        await writeRound(ctx, args.stage, { ...state, notDone: state.notDone + (args.done ? 0 : 1), reported: state.reported + 1, tables });

        return null;
    });

const nextRoundDelay = (stage: Stage, state: RoundState): number => {
    if (state.notDone > 0) {
        return DAY_ROUND_MS;
    }

    return stage === "count" && state.round < DAILY_COUNTING_ROUNDS ? DAY_ROUND_MS : WEEK_ROUND_MS;
};

/** A round whose shards have all reported: the totals of each table as the one line the owner reads, and when the next round starts. */
const closeRound = async (ctx: MutationCtx, stage: Stage, state: RoundState): Promise<RoundState> => {
    for (const [name, counts] of Object.entries(state.tables)) {
        logCounts(backfillLogger, name, counts, ctx.now);
    }

    backfillLogger.info("An orphan backfill round finished", {
        notDone: state.notDone,
        reported: state.reported,
        round: state.round,
        shards: state.dispatched,
        stage,
    });

    return { ...state, doneAt: ctx.now, nextRoundAt: ctx.now + nextRoundDelay(stage, state) };
};

/**
 * Root, every ten minutes: the next few shards of the census go to their pass. The stage is the switch as read now (`delete` while it is on),
 * each stage with its own place and totals, so turning the switch on starts a deleting round after the counting one.
 */
export const dispatchOrphanBackfill = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx }) => {
        const stage: Stage = orphanRowsSweepDeletes() ? "delete" : "count";
        let state = (await readRound(ctx, stage)) ?? newRound(0, ctx.now);

        if (state.doneAt !== undefined) {
            if (ctx.now < (state.nextRoundAt ?? 0)) {
                return null;
            }

            state = newRound(state.round + 1, ctx.now);
        }

        if (state.censusDone) {
            if (state.reported >= state.dispatched) {
                await writeRound(ctx, stage, await closeRound(ctx, stage, state));
            } else if (ctx.now - state.dispatchedAt > REPORT_WAIT_MS) {
                backfillLogger.warn("An orphan backfill round is still waiting for shards that have not reported", {
                    dispatched: state.dispatched,
                    reported: state.reported,
                    round: state.round,
                    stage,
                });
                await writeRound(ctx, stage, await closeRound(ctx, stage, { ...state, notDone: state.notDone + (state.dispatched - state.reported) }));
            }

            return null;
        }

        // By `_id`, which never moves: `lastActiveAt` does, and a person who is active during the round would be sent again and again.
        const { after } = state;
        const { page } = await ctx.db.shardActivity.findMany({
            limit: SHARDS_PER_RUN,
            orderBy: [{ _id: "asc" }],
            where: after === undefined ? {} : { _id: { gt: after as Id<"shardActivity"> } },
        });

        for (const row of page) {
            await runAfterOnShard(ctx.scheduler, 0, internal.lib.orphan_backfill.sweepOrphansOfShard, { round: state.round, stage }, row.shardKey);
        }

        const last = page.at(-1);

        await writeRound(ctx, stage, {
            ...state,
            ...(last !== undefined && { after: last._id as string }),
            censusDone: page.length < SHARDS_PER_RUN,
            dispatched: state.dispatched + page.length,
            dispatchedAt: ctx.now,
        });

        return null;
    });
