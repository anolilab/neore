/**
 * The account export's workflow section: every run with its steps, the saved versions and the shared limits. The workflows themselves are
 * exported with the projects. Stored as one object under the run's own prefix, so no step result or dispatch body carries the history.
 */
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Id } from "../_generated/dataModel";
import type { ActionCtx } from "../_generated/server";
import { internalAction, internalQuery } from "../_generated/server";
import { browserExportUserPrefix } from "../browser/export-pages";
import { withDependency } from "../lib/dependency";
import { MAX_LENGTH } from "../lib/validators";
import { MAX_POOLS } from "./limits";

/** The section's share of the export file. Past it the older runs are left out and the section says so. */
export const WORKFLOWS_EXPORT_BYTES = 8 * 1024 * 1024;
/** What one query hands over: its answer must stay under 1 MiB. */
const ANSWER_MAX_BYTES = 800 * 1024;
/** A step hands on at most 200 KB and keeps 20,000 characters of its prompt, so three stay under 1 MiB. */
const STEPS_PER_QUERY = 3;

const bytesOf = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value) ?? "").byteLength;

/** The parts that fit one answer, in the order given; `omitted` names the ones that do not. */
export const withinAnswer = (parts: Readonly<Record<string, unknown>>): Record<string, unknown> => {
    const kept: Record<string, unknown> = {};
    const omitted: string[] = [];
    let bytes = 0;

    for (const [name, value] of Object.entries(parts)) {
        const size = value === undefined ? 0 : bytesOf(value);

        if (bytes + size > ANSWER_MAX_BYTES) {
            omitted.push(name);
        } else {
            bytes += size;
            kept[name] = value;
        }
    }

    return omitted.length === 0 ? kept : { ...kept, omitted };
};

export const nextRunForExport = internalQuery
    .input({ cursor: v.union(v.string(), v.null()), userId: v.string().max(MAX_LENGTH.id) })
    .query(async ({ args: { cursor, userId }, ctx }) => {
        const { continueCursor, isDone, page } = await ctx.db
            .query("workflowExecutions")
            .withIndex("by_user", (q) => q.eq("userId", userId))
            .order("desc")
            .paginate({ cursor, numItems: 1 });
        const [run] = page;

        if (!run) {
            return { cursor: isDone ? null : continueCursor, executionId: undefined, run: undefined };
        }

        const { _id, completedAt, error, inputs, organizationId, origin, projectId, result, startedAt, status, totalUsage, variables, workflowSnapshot } = run;

        return {
            cursor: isDone ? null : continueCursor,
            executionId: _id,
            run: {
                completedAt,
                error,
                id: _id as string,
                organizationId,
                origin,
                projectId,
                startedAt,
                status,
                totalUsage,
                ...withinAnswer({ graph: workflowSnapshot, inputs, result, variables }),
            },
        };
    });

export const runStepsForExport = internalQuery
    .input({ cursor: v.union(v.string(), v.null()), executionId: v.id("workflowExecutions") })
    .query(async ({ args: { cursor, executionId }, ctx }) => {
        const { continueCursor, isDone, page } = await ctx.db
            .query("nodeExecutions")
            .withIndex("by_execution_and_node", (q) => q.eq("executionId", executionId))
            .paginate({ cursor, numItems: STEPS_PER_QUERY });

        return {
            cursor: isDone ? null : continueCursor,
            steps: page.map(({ completedAt, error, nodeId, nodeType, output, prompt, question, startedAt, status, threadId, usage }) => {
                return { completedAt, error, id: nodeId, output, prompt, question, startedAt, status, threadId, type: nodeType, usage };
            }),
        };
    });

export const nextVersionForExport = internalQuery
    .input({ cursor: v.union(v.string(), v.null()), userId: v.string().max(MAX_LENGTH.id) })
    .query(async ({ args: { cursor, userId }, ctx }) => {
        const { continueCursor, isDone, page } = await ctx.db
            .query("workflowVersions")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .order("desc")
            .paginate({ cursor, numItems: 1 });

        return {
            cursor: isDone ? null : continueCursor,
            versions: page.map((version) => {
                return { createdAt: version._creationTime, label: version.label, projectId: version.projectId, ...withinAnswer({ graph: version.content }) };
            }),
        };
    });

export const poolsForExport = internalQuery.input({ userId: v.string().max(MAX_LENGTH.id) }).query(async ({ args: { userId }, ctx }) => {
    const pools = await ctx.db
        .query("workflowPools")
        .withIndex("by_user_and_name", (q) => q.eq("userId", userId))
        .take(MAX_POOLS);

    return pools.map(({ limit, name }) => {
        return { limit, name };
    });
});

export interface WorkflowsExport {
    limits: unknown[];
    runs: unknown[];
    truncated: boolean;
    versions: unknown[];
}

export const EMPTY_WORKFLOWS_EXPORT: WorkflowsExport = { limits: [], runs: [], truncated: false, versions: [] };

/** An entry's bytes in the file, which is written indented: three levels deeper than the entry alone. */
const bytesInFile = (entry: unknown): number => new TextEncoder().encode(JSON.stringify([[[entry]]], null, 2)).byteLength;

/** The section held to `budget` bytes of the export file: limits, then runs, then versions. What is past it is left out and `truncated` says so. */
export const capWorkflowsToFile = (section: WorkflowsExport, budget: number): WorkflowsExport => {
    let left = budget;
    let { truncated } = section;
    const keep = (entries: unknown[]): unknown[] => {
        const past = entries.findIndex((entry) => {
            left -= bytesInFile(entry);

            return left < 0;
        });

        truncated ||= past !== -1;

        return past === -1 ? entries : entries.slice(0, past);
    };

    return { limits: keep(section.limits), runs: keep(section.runs), truncated, versions: keep(section.versions) };
};

/** Where a run's workflow section is stored: under its browser prefix, deleted with the browser pages. */
export const workflowsExportKey = (prefix: string): string => `${prefix}workflows.json`;

const stepsOfRun = async (ctx: Pick<ActionCtx, "runQuery">, executionId: Id<"workflowExecutions">): Promise<unknown[]> => {
    const steps: unknown[] = [];
    let cursor: string | null = null;

    do {
        const page: { cursor: string | null; steps: unknown[] } = await ctx.runQuery(internal.workflow.export.runStepsForExport, { cursor, executionId });

        steps.push(...page.steps);
        ({ cursor } = page);
    } while (cursor !== null);

    return steps;
};

export const storeWorkflowsExport = internalAction
    .input({ key: v.string(), runKey: v.string().max(MAX_LENGTH.key), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.object({ stored: v.boolean() }))
    .action(async ({ args: { key, runKey, userId }, ctx }) => {
        // Only ever under the user's own export prefix: a key anywhere else would write another account's object.
        if (!key.startsWith(browserExportUserPrefix(userId))) {
            throw new LunoraError("FORBIDDEN", "The workflow runs belong under the user's own export prefix");
        }

        const stopIfRunStopped = async (): Promise<void> => {
            if ((await ctx.runQuery(internal.usage.gdpr.exportRunStopped, { runKey, userId })) !== true) {
                return;
            }

            await withDependency("file storage", () => ctx.storage.delete(key));

            throw new LunoraError("CONFLICT", "The export has stopped: its request ended or the account's deletion is underway");
        };

        await stopIfRunStopped();

        const section: WorkflowsExport = {
            ...EMPTY_WORKFLOWS_EXPORT,
            limits: await ctx.runQuery(internal.workflow.export.poolsForExport, { userId }),
            runs: [],
            versions: [],
        };
        let bytes = 0;

        /** Adds one entry, or marks the section cut when it no longer fits. */
        const add = (entries: unknown[], entry: unknown): boolean => {
            bytes += bytesOf(entry);
            section.truncated = bytes > WORKFLOWS_EXPORT_BYTES;

            if (!section.truncated) {
                entries.push(entry);
            }

            return !section.truncated;
        };

        let cursor: string | null = null;

        while (!section.truncated) {
            const next: { cursor: string | null; executionId?: Id<"workflowExecutions">; run?: object } = await ctx.runQuery(
                internal.workflow.export.nextRunForExport,
                { cursor, userId },
            );

            if (next.run && next.executionId) {
                add(section.runs, { ...next.run, steps: await stepsOfRun(ctx, next.executionId) });
            }

            if (next.cursor === null) {
                break;
            }

            ({ cursor } = next);
        }

        // Saved versions last: each is a graph the person chose to keep, and the current one is exported with its project.
        let versionCursor: string | null = null;

        while (!section.truncated) {
            const next: { cursor: string | null; versions: unknown[] } = await ctx.runQuery(internal.workflow.export.nextVersionForExport, {
                cursor: versionCursor,
                userId,
            });

            for (const version of next.versions) {
                add(section.versions, version);
            }

            if (next.cursor === null) {
                break;
            }

            versionCursor = next.cursor;
        }

        if (section.limits.length === 0 && section.runs.length === 0 && section.versions.length === 0 && !section.truncated) {
            return { stored: false };
        }

        await withDependency("file storage", () =>
            ctx.storage.store(key, new Blob([JSON.stringify(section)], { type: "application/json" }), {
                allowedContentTypes: ["application/json"],
                contentType: "application/json",
                maxSize: WORKFLOWS_EXPORT_BYTES * 2,
            }),
        );
        // A run that stopped while the object was written leaves none behind.
        await stopIfRunStopped();

        return { stored: true };
    });
