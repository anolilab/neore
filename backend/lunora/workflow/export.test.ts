/** A person's runs, steps, versions and shared limits: what the account export holds of them, how it is bounded, and that erasure leaves none. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { browserExportPrefix } from "../browser/export-pages";
import schema from "../schema";
import {
    capWorkflowsToFile,
    nextRunForExport,
    nextVersionForExport,
    poolsForExport,
    runStepsForExport,
    storeWorkflowsExport,
    withinAnswer,
    WORKFLOWS_EXPORT_BYTES,
    type WorkflowsExport,
    workflowsExportKey,
} from "./export";
import { eraseWorkflowExecutionsForUser, eraseWorkflowPoolsForUser, eraseWorkflowVersionsAndPresenceForUser } from "./gdpr";

const { stopped } = vi.hoisted(() => {
    return { stopped: { on: false } };
});

const queries = { nextRunForExport, nextVersionForExport, poolsForExport, runStepsForExport };

const USER = "user-a";
const PREFIX = browserExportPrefix(USER, "run-1");
const GRAPH = { edges: [], nodes: [{ data: { label: "Draft" }, id: "a", position: { x: 0, y: 0 }, type: "ai" }] };

let harness: ReturnType<typeof lunoraTest>;

const seed = async (userId: string, output: string): Promise<void> => {
    await harness.run(async (ctx: any) => {
        const executionId = await ctx.db.insert("workflowExecutions", {
            deadlineAt: 5,
            inputs: { topic: "tides" },
            origin: "manual",
            projectId: "project-1",
            result: { out: output },
            status: "completed",
            userId,
            workflowSnapshot: GRAPH,
        });

        await ctx.db.insert("nodeExecutions", { executionId, nodeId: "a", nodeType: "ai", output, prompt: "Write", status: "completed", userId });
        await ctx.db.insert("workflowPools", { limit: 2, name: "search", userId });
        await ctx.db.insert("workflowVersions", { content: GRAPH, label: "First", projectId: "project-1", userId });
    });
};

/** Runs the export's action with its queries on the harness, and answers what it stored. */
const exported = async (key = workflowsExportKey(PREFIX)): Promise<WorkflowsExport | undefined> => {
    let stored: Blob | undefined;
    const runQuery = async (reference: { __lunoraRef: string }, args: Record<string, unknown>): Promise<unknown> => {
        const name = reference.__lunoraRef.split(":").at(-1) as keyof typeof queries;

        return "runKey" in args ? stopped.on : await harness.run(async (ctx: any) => await ctx.runQuery(queries[name], args));
    };

    await (storeWorkflowsExport as unknown as { handler: (ctx: unknown, args: unknown) => Promise<unknown> }).handler(
        {
            runQuery,
            storage: {
                delete: async () => {
                    stored = undefined;
                },
                store: async (_key: string, blob: Blob) => {
                    stored = blob;
                },
            },
        },
        { key, runKey: "run-1", userId: USER },
    );

    return stored && (JSON.parse(await stored.text()) as WorkflowsExport);
};

beforeEach(() => {
    stopped.on = false;
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

it("holds the person's own runs with their steps, versions and limits, and nobody else's", async () => {
    await seed(USER, "mine");
    await seed("user-b", "theirs");

    const section = await exported();

    expect(section).toMatchObject({
        limits: [{ limit: 2, name: "search" }],
        runs: [{ graph: GRAPH, inputs: { topic: "tides" }, result: { out: "mine" }, steps: [{ id: "a", output: "mine", prompt: "Write" }] }],
        truncated: false,
        versions: [{ graph: GRAPH, label: "First" }],
    });
    expect(JSON.stringify(section)).not.toContain("theirs");
    expect(JSON.stringify(section)).not.toContain("deadlineAt");
});

it("stores nothing for a person without workflows, under another person's prefix, or once the export has stopped", async () => {
    await expect(exported()).resolves.toBeUndefined();

    await seed(USER, "mine");
    await expect(exported(workflowsExportKey(browserExportPrefix("user-b", "run-1")))).rejects.toThrow("own export prefix");

    stopped.on = true;
    await expect(exported()).rejects.toThrow("has stopped");
});

it("names the parts of a row that do not fit one answer, and keeps the ones after them that do", () => {
    const large = "a".repeat(500 * 1024);

    expect(withinAnswer({ graph: { nodes: [] }, inputs: undefined, result: "done" })).toStrictEqual({
        graph: { nodes: [] },
        inputs: undefined,
        result: "done",
    });
    expect(withinAnswer({ graph: large, inputs: 1, result: large })).toStrictEqual({ graph: large, inputs: 1, omitted: ["result"] });
});

it("is cut to what the file leaves, the oldest entries first, and says so", () => {
    const section = { limits: [{ name: "search" }], runs: [{ id: "new" }, { id: "x".repeat(1000) }], truncated: false, versions: [{ label: "First" }] };

    expect(capWorkflowsToFile(section, WORKFLOWS_EXPORT_BYTES)).toStrictEqual(section);
    expect(capWorkflowsToFile(section, 500)).toStrictEqual({ ...section, runs: [{ id: "new" }], truncated: true, versions: [] });
    expect(capWorkflowsToFile(section, -1)).toStrictEqual({ limits: [], runs: [], truncated: true, versions: [] });
});

it("is gone after the account's erasure, and another person's stays", async () => {
    await seed(USER, "mine");
    await seed("user-b", "theirs");

    const left = async (): Promise<string[][]> =>
        await harness.run(
            async (ctx: any) =>
                await Promise.all(
                    ["workflowExecutions", "nodeExecutions", "workflowPools", "workflowVersions"].map(async (table) => {
                        const rows = await ctx.db.query(table).collect();

                        return rows.map((row: { userId: string }) => row.userId);
                    }),
                ),
        );

    await harness.run(async (ctx: any) => {
        await eraseWorkflowExecutionsForUser(ctx, USER);
        await eraseWorkflowPoolsForUser(ctx, USER);
        await eraseWorkflowVersionsAndPresenceForUser(ctx, USER);
    });

    await expect(left()).resolves.toStrictEqual([["user-b"], ["user-b"], ["user-b"], ["user-b"]]);
});
