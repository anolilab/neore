/**
 * Saving a workflow's graph from several tabs (`saveWorkflowPatch`, and the whole-graph `updateWorkflowContent` of tabs opened before it),
 * against the real schema: `projects` is a `.global()` table, so the merge is a read, then a write guarded on the revision that was read.
 */
import { DatabaseSync } from "node:sqlite";

import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { measureDb, warmGlobalDb } from "../../test/db-cost";
import { registeredApi, registerModule } from "../../test/registered-api";

import { getProject, listPinnedProjects, listProjects } from "../agent/projects";
import type { WorkflowNode, WorkflowPatch, WorkflowPatchResult } from "../agent/validators";
import schema from "../schema";
import { createWorkflow, getWorkflow, listStartableWorkflows, listWorkflows, saveWorkflowPatch, updateWorkflowContent } from "./functions";
import { browseGallery, readPublicWorkflow } from "./gallery";
import { restoreVersion, saveVersion } from "./presence";
import { MAX_PATCH_ITEMS, MAX_PATCH_LAG, mergePatch } from "./graph-patch";
import { MAX_COUNTED_FILES } from "./images";
import { MAX_SAVE_ROUNDS } from "./write-graph";

const { hooks, sessionFrom } = vi.hoisted(() => {
    return {
        hooks: {
            beforeWrite: undefined as ((db: any, project: { _id: string }) => Promise<void>) | undefined,
            onRefcount: undefined as ((previous: string[], next: string[]) => Promise<void>) | undefined,
        },
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, userId: context.auth.userId } : null,
    };
});

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/api", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

beforeAll(async () => {
    registerModule(registry, "agent_projects", await import("../agent/projects"));
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});
vi.mock("../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
});
vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../lib/rate-limiter")>()), rateLimitGuard: async () => undefined };
});
vi.mock("../lib/audit-triggers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/audit-triggers")>()),
        auditTriggersFor: () => {
            return {};
        },
    };
});
vi.mock("../agent/files", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../agent/files")>();

    return {
        ...actual,
        changeRefcount: async (...args: Parameters<typeof actual.changeRefcount>) => {
            await hooks.onRefcount?.(args[1], args[2]);

            return await actual.changeRefcount(...args);
        },
    };
});
// A hook between the merge's read and its guarded write: what another save does in that gap.
vi.mock("../agent/table-writes", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../agent/table-writes")>();

    return {
        ...actual,
        patchProjectGraphIf: async (...args: Parameters<typeof actual.patchProjectGraphIf>) => {
            await hooks.beforeWrite?.(args[0], args[1]);

            return await actual.patchProjectGraphIf(...args);
        },
    };
});

const step = (id: string, label = id, extra: Partial<WorkflowNode> = {}): WorkflowNode => {
    return { data: { label }, id, position: { x: 10, y: 20 }, type: "text", ...extra };
};

const graph = () => {
    return {
        edges: [
            { id: "ab", source: "a", target: "b" },
            { id: "bc", source: "b", target: "c" },
        ],
        nodes: [step("a"), step("b"), step("c")],
    };
};

const rawPrepare = DatabaseSync.prototype.prepare;
/** The read a conditional patch of a file makes before it writes. */
const FILE_PATCH_READ = /__lunora_patch_if_match__.*FROM "chatFiles"/u;
const GUARDED_UPDATE = /^UPDATE "projects" SET .*"_version" = COALESCE/u;

/**
 * Runs `rival`, a raw statement, between the read and the write that `patchIf` makes of a `projects` row: a commit inside it, where a hook before
 * the call cannot reach. The write names the version it read, so it then matches nothing.
 */
const inGapOfPatchIf = async <R>(
    rival: (database: DatabaseSync) => void,
    run: () => Promise<R>,
    { match = GUARDED_UPDATE, repeat = false }: { match?: RegExp; repeat?: boolean } = {},
): Promise<R> => {
    let fired = false;
    const spy = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(function prepareWithRival(this: DatabaseSync, sql: string) {
        const statement = rawPrepare.call(this, sql);

        if (match.test(sql)) {
            for (const method of ["all", "get", "run"] as const) {
                const original = statement[method].bind(statement);

                statement[method] = ((...parameters: never[]) => {
                    if (!fired || repeat) {
                        fired = true;
                        rival(this);
                    }

                    return original(...parameters);
                }) as never;
            }
        }

        return statement;
    });

    try {
        return await run();
    } finally {
        spy.mockRestore();
    }
};

const labelOf = (node: { data?: unknown } | undefined) => (node?.data as { label?: string } | undefined)?.label;
const NOT_A_PROJECT = /.$/u;

describe("saving a graph from several tabs", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        hooks.beforeWrite = undefined;
        hooks.onRefcount = undefined;
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    const seed = async (fields: Record<string, unknown> = {}, userId = "owner") =>
        (await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("projects", { createdAt: 1, projectType: "workflow", title: "W", userId, workflowContent: graph(), ...fields }),
        )) as string;

    const as = (userId = "owner") => harness.withIdentity({ userId });

    const save = async (projectId: string, baseRevision: number, changes: WorkflowPatch, userId = "owner") =>
        (await as(userId).mutation(saveWorkflowPatch as never, { baseRevision, changes, projectId } as never)) as WorkflowPatchResult;

    const row = async (projectId: string) =>
        (await harness.run(async (ctx: any) => await ctx.db.projects.findFirst({ consistency: "primary", where: { _id: projectId } }))) as {
            updatedAt?: number;
            workflowContent: { edges: { id: string }[]; nodes: WorkflowNode[] };
            workflowCountedFiles?: string[];
            workflowRevision?: number;
        };

    const nodesOf = async (projectId: string) => {
        const { workflowContent } = await row(projectId);

        return workflowContent.nodes;
    };

    const titleOf = async (projectId: string) => {
        const project = (await harness.run(async (ctx: any) => await ctx.db.projects.findFirst({ where: { _id: projectId } }))) as { title: string };

        return project.title;
    };

    const revisionOf = async (projectId: string) => {
        const { workflowRevision } = await row(projectId);

        return workflowRevision;
    };

    const labelsOf = (nodes: WorkflowNode[]) => nodes.map((node) => labelOf(node));

    /**
     * What another save does in the gap between this one's read and its write: its own guarded write lands first. The harness runs
     * one mutation at a time, so the other save cannot be a second call; it is its write, made here with the merge it would have made.
     */
    const land = async (db: any, projectId: string, patch: WorkflowPatch) => {
        const project = await db.projects.findFirst({ consistency: "primary", where: { _id: projectId } });
        const revision = (project.workflowRevision ?? 0) + 1;

        await db.patch("projects", projectId, {
            workflowContent: mergePatch(project.workflowContent, patch, revision).content,
            workflowRevision: revision,
        });
    };

    it("keeps the work of two tabs that change different steps", async () => {
        const projectId = await seed();
        const first = await save(projectId, 0, { putNodes: [step("a", "from tab one", { rev: 0 })] });
        const second = await save(projectId, 0, { putNodes: [step("b", "from tab two", { rev: 0 })] });

        expect([first, second]).toEqual([
            { droppedEdges: [], keptEdges: [], refused: [], revision: 1, status: "merged" },
            { droppedEdges: [], keptEdges: [], refused: [], revision: 2, status: "merged" },
        ]);

        const stored = await row(projectId);

        expect(stored.workflowRevision).toBe(2);
        expect(stored.workflowContent.nodes.map((node) => [node.id, labelOf(node), node.rev])).toEqual([
            ["a", "from tab one", 1],
            ["b", "from tab two", 2],
            ["c", "c", undefined],
        ]);
    });

    it("refuses the later change to one step, names it with the step as it stands, and keeps the rest", async () => {
        const projectId = await seed();

        await save(projectId, 0, { putNodes: [step("a", "from tab one", { rev: 0 })] });

        const second = await save(projectId, 0, { putNodes: [step("a", "from tab two", { rev: 0 }), step("c", "also from tab two", { rev: 0 })] });

        expect(second.refused).toHaveLength(1);
        expect(second.refused[0]).toMatchObject({ id: "a", reason: "changed" });
        expect(labelOf(second.refused[0]?.current ?? undefined)).toBe("from tab one");
        expect(second.revision).toBe(2);
        expect(labelsOf(await nodesOf(projectId))).toEqual(["from tab one", "b", "also from tab two"]);
    });

    it("changes nothing when the same save arrives twice", async () => {
        const projectId = await seed();
        const changes = { putNodes: [step("a", "once", { rev: 0 })], removeNodes: [{ id: "c", rev: 0 }] };
        const first = await save(projectId, 0, changes);
        const before = await row(projectId);
        const { cost, result } = await measureDb(async () => await save(projectId, 0, changes));

        expect(result).toEqual({ ...first, droppedEdges: [], keptEdges: [] });
        expect(await row(projectId)).toEqual(before);
        // The read, and no write.
        expect(cost.global).toBe(1);
    });

    it("tells a client that is far behind to load the graph, and takes nothing", async () => {
        const projectId = await seed({ workflowRevision: MAX_PATCH_LAG + 50 });
        const untouched = await row(projectId);

        for (const baseRevision of [49, MAX_PATCH_LAG + 51]) {
            expect(await save(projectId, baseRevision, { putNodes: [step("a", "late", { rev: 0 })] })).toEqual({
                droppedEdges: [],
                keptEdges: [],
                refused: [],
                revision: MAX_PATCH_LAG + 50,
                status: "behind",
            });
        }

        expect(await row(projectId)).toEqual(untouched);
        const inReach = await save(projectId, 50, { putNodes: [step("a", "in reach", { rev: 0 })] });

        expect(inReach.status).toBe("merged");
    });

    it("refuses a change to a step another tab removed, and a removal of one another tab changed", async () => {
        const projectId = await seed();

        await save(projectId, 0, { putNodes: [step("b", "edited", { rev: 0 })], removeNodes: [{ id: "a", rev: 0 }] });

        const late = await save(projectId, 0, { putNodes: [step("a", "edit of a removed step", { rev: 0 })], removeNodes: [{ id: "b", rev: 0 }] });

        expect(late.refused.map(({ current, id, reason }) => [id, reason, labelOf(current ?? undefined)])).toEqual([
            ["a", "removed", undefined],
            ["b", "changed", "edited"],
        ]);
    });

    it("drops a wire to a step that is gone, and puts a group before its members", async () => {
        const projectId = await seed();
        const result = await save(projectId, 0, {
            putEdges: [{ id: "cx", source: "c", target: "x" }],
            putNodes: [step("m", "member", { parentId: "g" }), step("g", "group", { type: "group" })],
        });

        expect(result.droppedEdges).toEqual(["cx"]);

        const { workflowContent } = await row(projectId);

        expect(workflowContent.nodes.map((node) => node.id)).toEqual(["a", "b", "c", "g", "m"]);
        expect(workflowContent.edges.map((edge) => edge.id)).toEqual(["ab", "bc"]);
    });

    it("refuses a graph past the size of a document", async () => {
        const projectId = await seed();

        await expect(save(projectId, 0, { putNodes: [step("big", "x".repeat(2_100_000))] })).rejects.toMatchObject({ code: "PAYLOAD_TOO_LARGE" });
        expect(await nodesOf(projectId)).toHaveLength(3);
    });

    it("saves only the owner's own workflow", async () => {
        const projectId = await seed();
        const chat = await harness.run(async (ctx: any) => await ctx.db.insert("projects", { createdAt: 1, title: "C", userId: "owner" }));
        const changes = { putNodes: [step("a", "not yours", { rev: 0 })] };

        // Another person's row is hidden from them by row-level security, as it is for every read of it.
        await expect(save(projectId, 0, changes, "stranger")).rejects.toMatchObject({ code: "NOT_FOUND" });
        await expect(save(chat as string, 0, changes)).rejects.toMatchObject({ code: "BAD_REQUEST" });
        await expect(save(projectId.replace(NOT_A_PROJECT, "z"), 0, changes)).rejects.toMatchObject({ code: "NOT_FOUND" });
        expect(await revisionOf(projectId)).toBeUndefined();
    });

    describe("next to the whole-graph save of a tab opened before patches", () => {
        it("raises the revision, and stamps only the steps whose content it changed", async () => {
            const projectId = await seed();
            const whole = { ...graph(), nodes: [step("a", "a", { position: { x: 99, y: 99 } }), step("b", "changed by the old tab"), step("c")] };

            await as().mutation(updateWorkflowContent as never, { projectId, workflowContent: whole } as never);

            const stored = await row(projectId);

            expect(stored.workflowRevision).toBe(1);
            expect(stored.workflowContent.nodes.map((node) => [node.id, node.rev])).toEqual([
                ["a", undefined],
                ["b", 1],
                ["c", undefined],
            ]);

            // A new tab that started before it: the step the old tab left alone is still merged, the one it changed is refused.
            const late = await save(projectId, 0, { putNodes: [step("a", "from a new tab", { rev: 0 }), step("b", "from a new tab", { rev: 0 })] });

            expect(late.refused.map(({ id }) => id)).toEqual(["b"]);
            expect(late.revision).toBe(2);
        });

        it("still replaces the graph, as it always did, and raises the revision so a new tab can see it", async () => {
            const projectId = await seed();

            await save(projectId, 0, { putNodes: [step("a", "from a new tab", { rev: 0 })] });
            await as().mutation(updateWorkflowContent as never, { projectId, workflowContent: graph() } as never);

            const stored = await row(projectId);

            expect(stored.workflowContent.nodes.map((node) => labelOf(node))).toEqual(["a", "b", "c"]);
            expect(stored.workflowRevision).toBe(2);
        });

        it("writes nothing when the graph is what is stored, and keeps the revision when only the view moved", async () => {
            const projectId = await seed({ workflowContent: { ...graph(), viewport: { x: 0, y: 0, zoom: 1 } } });
            const viewport = { x: 40, y: 0, zoom: 1 };
            const same = await measureDb(
                async () =>
                    await as().mutation(
                        updateWorkflowContent as never,
                        { projectId, workflowContent: { ...graph(), viewport: { x: 0, y: 0, zoom: 1 } } } as never,
                    ),
            );

            expect(same.cost.global).toBe(1);

            await as().mutation(updateWorkflowContent as never, { projectId, workflowContent: { ...graph(), viewport } } as never);

            expect(await row(projectId)).toMatchObject({ workflowContent: { viewport } });
            expect((await revisionOf(projectId)) ?? 0).toBe(0);
        });
    });

    describe("two saves at the same time", () => {
        it("reads and merges again when another save landed between the read and the write, and both survive", async () => {
            const projectId = await seed();

            hooks.beforeWrite = async (db) => {
                hooks.beforeWrite = undefined;
                await land(db, projectId, { putNodes: [step("rival", "rival")] });
            };

            const result = await save(projectId, 0, { putNodes: [step("a", "mine", { rev: 0 })] });
            const stored = await row(projectId);

            expect(result).toMatchObject({ refused: [], revision: 2, status: "merged" });
            expect(stored.workflowRevision).toBe(2);
            expect(stored.workflowContent.nodes.map((node) => [node.id, labelOf(node), node.rev])).toEqual([
                ["a", "mine", 2],
                ["b", "b", undefined],
                ["c", "c", undefined],
                ["rival", "rival", 1],
            ]);
        });

        it("refuses the step that another save changed in that gap", async () => {
            const projectId = await seed();

            hooks.beforeWrite = async (db) => {
                hooks.beforeWrite = undefined;
                await land(db, projectId, { putNodes: [step("a", "the rival's", { rev: 0 })] });
            };

            const result = await save(projectId, 0, { putNodes: [step("a", "mine", { rev: 0 }), step("b", "mine too", { rev: 0 })] });

            expect(result.refused.map(({ id, reason }) => [id, reason])).toEqual([["a", "changed"]]);
            expect(labelsOf(await nodesOf(projectId))).toEqual(["the rival's", "mine too", "c"]);
        });

        // The harness runs one mutation at a time: these start together, and merge one after the other.
        it("keeps the work of saves started together", async () => {
            const projectId = await seed();
            const saves = ["a", "b", "c"].map(async (id) => await save(projectId, 0, { putNodes: [step(id, `tab ${id}`, { rev: 0 })] }));
            const results = await Promise.all(saves);

            expect(results.map((result) => result.status)).toEqual(["merged", "merged", "merged"]);
            expect(results.map((result) => result.revision).toSorted((a, b) => a - b)).toEqual([1, 2, 3]);
            expect(labelsOf(await nodesOf(projectId))).toEqual(["tab a", "tab b", "tab c"]);
        });

        it("gives up with a conflict after the rounds it is allowed, within the statements a request may use", async () => {
            const projectId = await seed();
            let writes = 0;

            hooks.beforeWrite = async (db) => {
                writes += 1;
                await land(db, projectId, { putNodes: [step(`rival${String(writes)}`, "rival")] });
            };
            await warmGlobalDb(harness);

            const { cost } = await measureDb(async () => {
                await expect(save(projectId, 0, { putNodes: [step("a", "never lands", { rev: 0 })] })).rejects.toMatchObject({ code: "CONFLICT" });
            });

            expect(writes).toBe(MAX_SAVE_ROUNDS);
            expect(cost.global).toBeLessThanOrEqual(25);
            expect(labelsOf(await nodesOf(projectId))).toEqual(["a", "b", "c", "rival", "rival", "rival"]);
        });
    });

    describe("what a save costs", () => {
        const large = (edit = false) => {
            const nodes = Array.from({ length: 60 }, (_, index) => step(`n${String(index)}`, `step ${String(index)} ${"x".repeat(400)}`));

            return {
                edges: nodes.slice(1).map((node, index) => {
                    return { id: `e${String(index)}`, source: `n${String(index)}`, target: node.id };
                }),
                nodes: edit ? nodes.map((node) => (node.id === "n1" ? step("n1", "changed") : node)) : nodes,
            };
        };

        // Before: the whole-graph save was 5 statements and 5 rows on `projects`, and sent the whole graph (31,756 bytes here).
        it("reads and writes the row once for a patch, which sends only the step", async () => {
            const projectId = await seed({ workflowContent: large() });

            await warmGlobalDb(harness);

            const patch = { putNodes: [step("n1", "changed", { rev: 0 })] };
            const { cost } = await measureDb(async () => await save(projectId, 0, patch));

            expect(cost.byTable).toEqual({ projects: 3 });
            expect(cost.rowsRead).toBeLessThanOrEqual(3);
            expect(JSON.stringify({ baseRevision: 0, changes: patch, projectId }).length).toBeLessThan(500);
        });

        it("costs the whole-graph save of a tab opened before patches no more than that", async () => {
            const projectId = await seed({ workflowContent: large() });

            await warmGlobalDb(harness);

            const args = { projectId, workflowContent: large(true) };
            const { cost } = await measureDb(async () => await as().mutation(updateWorkflowContent as never, args as never));

            expect(cost.byTable).toEqual({ projects: 3 });
            expect(JSON.stringify(args).length).toBeGreaterThan(30_000);
        });
    });

    describe("what else reads the row", () => {
        it("lists and reads a project whose graph was saved as a patch", async () => {
            const projectId = await seed();

            await save(projectId, 0, { putNodes: [step("a", "patched", { rev: 0 })] });

            const read = (await as().query(getProject as never, { projectId } as never)) as { workflowRevision?: number };
            const listed = (await as().query(listProjects as never, { paginationOpts: { cursor: null, numItems: 10 }, userId: "owner" } as never)) as {
                page: { workflowRevision?: number }[];
            };

            expect(read.workflowRevision).toBe(1);
            expect(listed.page.map((project) => project.workflowRevision)).toEqual([1]);
        });

        it("starts a graph made from another with no revs, so a copy is not refused for the original's", async () => {
            const made = (await as().mutation(
                createWorkflow as never,
                {
                    title: "Copy",
                    workflowContent: { edges: [], nodes: [step("a", "a", { rev: 7 })] },
                } as never,
            )) as string;

            const [copied] = await nodesOf(made);
            const edit = await save(made, 0, { putNodes: [step("a", "edited", { rev: 0 })] });

            expect(copied?.rev).toBeUndefined();
            expect(edit.refused).toEqual([]);
        });
    });

    describe("a commit inside the guarded write", () => {
        it("takes the save on the next round when another save moved the revision there", async () => {
            const projectId = await seed();
            const result = await inGapOfPatchIf(
                (database) => {
                    const { workflowContent } = rawPrepare.call(database, 'SELECT "workflowContent" FROM "projects" WHERE "id" = ?').get(projectId) as {
                        workflowContent: string;
                    };
                    const merged = mergePatch(JSON.parse(workflowContent), { putNodes: [step("rival", "rival")] }, 1).content;

                    rawPrepare
                        .call(
                            database,
                            'UPDATE "projects" SET "workflowContent" = ?, "workflowRevision" = 1, "_version" = COALESCE("_version", 0) + 1 WHERE "id" = ?',
                        )
                        .run(JSON.stringify(merged), projectId);
                },
                async () => await save(projectId, 0, { putNodes: [step("a", "mine", { rev: 0 })] }),
            );

            expect(result).toMatchObject({ refused: [], revision: 2, status: "merged" });
            const nodes = await nodesOf(projectId);

            expect(nodes.map((node) => [node.id, labelOf(node), node.rev])).toEqual([
                ["a", "mine", 2],
                ["b", "b", undefined],
                ["c", "c", undefined],
                ["rival", "rival", 1],
            ]);
        });

        it("takes the save on the next round when the row changed there in a column that is not the graph", async () => {
            const projectId = await seed();
            const result = await inGapOfPatchIf(
                (database) => {
                    rawPrepare
                        .call(database, 'UPDATE "projects" SET "title" = ?, "_version" = COALESCE("_version", 0) + 1 WHERE "id" = ?')
                        .run("Renamed", projectId);
                },
                async () => await save(projectId, 0, { putNodes: [step("a", "mine", { rev: 0 })] }),
            );

            expect(result).toMatchObject({ refused: [], revision: 1, status: "merged" });
            expect(labelsOf(await nodesOf(projectId))).toEqual(["mine", "b", "c"]);
            expect(await titleOf(projectId)).toBe("Renamed");
        });
    });

    describe("what comes back", () => {
        it("names a step once however often the save names it", async () => {
            const projectId = await seed();

            await save(projectId, 0, { putNodes: [step("a", "other", { rev: 0 }), step("b", "other", { rev: 0 })] });

            const late = await save(projectId, 0, {
                putNodes: Array.from({ length: 20 }, (_, index) => step("a", `mine ${String(index)}`, { rev: 0 })),
                removeNodes: Array.from({ length: 20 }, () => {
                    return { id: "b", rev: 0 };
                }),
            });

            expect(late.refused.map(({ id }) => id)).toEqual(["a", "b"]);
        });

        it("refuses a save that names more steps than a person changes at once", async () => {
            const projectId = await seed();
            const many = Array.from({ length: MAX_PATCH_ITEMS + 1 }, (_, index) => {
                return { id: `x${String(index)}` };
            });

            await expect(save(projectId, 0, { removeNodes: many })).rejects.toThrow("args.changes");
        });

        it("answers a refused step as it is stored when its picture cannot be signed, and keeps the save", async () => {
            const projectId = await seed();
            const fileId = await harness.run(async (ctx: any) => {
                const id = await ctx.db.insert("chatFiles", {
                    hash: "img1",
                    lastTouchedAt: 0,
                    mediaType: "image/png",
                    refcount: 1,
                    storageId: "agent-files/img1",
                });

                await ctx.db.insert("chatFileAccess", { createdAt: 0, fileId: id, userId: "owner" });

                return id as string;
            });
            const picture = (label: string) => step("a", label, { data: { imageFileId: fileId, label }, rev: 0 });

            await warmGlobalDb(harness);

            const first = await measureDb(async () => await save(projectId, 0, { putNodes: [picture("first")] }));
            const late = await save(projectId, 0, { putNodes: [picture("second")] });
            const [refusal] = late.refused;

            expect(first.result.refused).toEqual([]);
            expect(refusal).toMatchObject({ id: "a", reason: "changed" });
            // The harness has no storage to sign with: the step comes back as stored, with its file.
            expect((refusal?.current?.data as { imageFileId?: string }).imageFileId).toBe(fileId);
            expect(labelsOf(await nodesOf(projectId))).toEqual(["first", "b", "c"]);
            // A step that brings a picture adds the reads of its file grants and the count of its files: 10 statements against the 3 of a text step, far under 25.
            expect(first.cost.global).toBeLessThanOrEqual(10);
        });

        it("refuses a step put into a group that is gone, and stores nothing of it", async () => {
            const projectId = await seed();
            const result = await save(projectId, 0, { putNodes: [step("m", "member", { parentId: "nothing" })] });

            expect(result.refused.map(({ id, reason }) => [id, reason])).toEqual([["m", "group"]]);
            expect(result.revision).toBe(0);
            expect(await nodesOf(projectId)).toHaveLength(3);
        });
    });

    describe("a version of the graph", () => {
        it("keeps no rev, so a graph restored from it starts from none", async () => {
            const projectId = await seed();
            const { versionId } = (await as().mutation(
                saveVersion as never,
                {
                    content: { edges: [], nodes: [step("a", "a", { rev: 4 })] },
                    projectId,
                } as never,
            )) as { versionId: string };
            const restored = (await as().query(restoreVersion as never, { versionId } as never)) as { nodes: WorkflowNode[] };

            expect(restored.nodes.map((node) => node.rev)).toEqual([undefined]);
        });
    });

    describe("what a save may claim", () => {
        it("refuses a step whose rev is newer than the revision the save started from", async () => {
            const projectId = await seed();

            await save(projectId, 0, { putNodes: [step("a", "other", { rev: 0 })] });

            await expect(save(projectId, 0, { putNodes: [step("a", "skips the check", { rev: 999_999 })] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
            await expect(save(projectId, 0, { removeNodes: [{ id: "a", rev: 1 }] })).rejects.toMatchObject({ code: "BAD_REQUEST" });
            expect(labelsOf(await nodesOf(projectId))).toEqual(["other", "b", "c"]);
            const current = await save(projectId, 1, { putNodes: [step("a", "from the current rev", { rev: 1 })] });

            expect(current.refused).toEqual([]);
        });

        it("refuses a project id that is longer than an id can be, before any read", async () => {
            const saved = save("x".repeat(10_000), 0, { putNodes: [step("a", "a")] });

            await expect(saved).rejects.toThrow("args.projectId");
        });

        it("takes a move made under the parent the step has, and a wire with no handle", async () => {
            const projectId = await seed({ workflowContent: { ...graph(), nodes: [step("g", "g", { type: "group" }), step("a", "a", { parentId: "g" })] } });
            const result = await save(projectId, 0, {
                moveNodes: [{ id: "a", parentId: "g", position: { x: 70, y: 80 } }],
                putEdges: [{ id: "ax", source: "a", sourceHandle: null, target: "g", targetHandle: null }],
            });
            const { workflowContent } = await row(projectId);

            expect(result.refused).toEqual([]);
            expect(workflowContent.nodes.find((node) => node.id === "a")?.position).toEqual({ x: 70, y: 80 });
            expect(workflowContent.edges.find((edge) => edge.id === "ax")).toEqual({ id: "ax", source: "a", target: "g" });
        });

        it("saves a whole graph whose wires carry a null handle, as the editor writes them", async () => {
            const projectId = await seed();
            const whole = { edges: [{ id: "ab", source: "a", sourceHandle: null, target: "b", targetHandle: null }], nodes: graph().nodes };

            await as().mutation(updateWorkflowContent as never, { projectId, workflowContent: whole } as never);

            const { workflowContent } = await row(projectId);

            expect(workflowContent.edges).toEqual([{ id: "ab", source: "a", target: "b" }]);
        });
    });

    describe("what a tab already open reads back", () => {
        const sent = () => {
            return { edges: [{ id: "ab", source: "a", target: "b" }], nodes: [step("a", "a"), step("b", "b")], viewport: { x: 0, y: 0, zoom: 1 } };
        };
        const read = async (projectId: string, args: Record<string, unknown> = {}) =>
            (await as().query(getWorkflow as never, { projectId, ...args } as never)) as { workflowContent: unknown; workflowRevision?: number };

        it("is what it sent, whole and in its order, after a save of each kind", async () => {
            const projectId = await seed({ workflowContent: undefined });

            await as().mutation(updateWorkflowContent as never, { projectId, workflowContent: sent() } as never);
            const first = await read(projectId);

            expect(first.workflowContent).toEqual(sent());
            expect(JSON.stringify(first.workflowContent)).toBe(JSON.stringify(sent()));

            await save(projectId, 1, { putNodes: [step("b", "edited", { rev: 1 })] });

            const { workflowContent, workflowRevision } = await read(projectId);

            expect(JSON.stringify(workflowContent)).toBe(JSON.stringify({ ...sent(), nodes: [step("a", "a"), step("b", "edited")] }));
            expect(workflowRevision).toBeUndefined();
        });

        it("reads back a wire with the handles the editor gives it exactly as sent, and one with a null handle without it", async () => {
            const projectId = await seed({ workflowContent: undefined });
            const whole = {
                edges: [
                    { id: "ab", source: "a", sourceHandle: "output-0", target: "b", targetHandle: "input-0" },
                    { id: "ba", source: "b", sourceHandle: null, target: "a", targetHandle: null },
                ],
                nodes: [step("a", "a"), step("b", "b")],
            };

            await as().mutation(updateWorkflowContent as never, { projectId, workflowContent: whole } as never);

            const { workflowContent } = await read(projectId);

            expect((workflowContent as { edges: unknown[] }).edges).toEqual([whole.edges[0], { id: "ba", source: "b", target: "a" }]);
        });

        it("carries the revisions for a caller that asks for them", async () => {
            const projectId = await seed();

            await save(projectId, 0, { putNodes: [step("a", "edited", { rev: 0 })] });

            const asked = await read(projectId, { withRevisions: true });

            expect(asked.workflowRevision).toBe(1);
            expect((asked.workflowContent as { nodes: WorkflowNode[] }).nodes.map((node) => node.rev)).toEqual([1, undefined, undefined]);
        });

        it("shows a public workflow with no revs", async () => {
            const projectId = await seed();

            await save(projectId, 0, { putNodes: [step("a", "edited", { rev: 0 })] });
            await harness.run(async (ctx: any) => await ctx.db.patch("projects", projectId, { isPublic: true, publicAccessToken: "token" }));

            const shown = (await harness.run(async (ctx: any) => await ctx.runQuery(readPublicWorkflow, { publicAccessToken: "token" }))) as {
                workflowContent: { nodes: WorkflowNode[] };
            };

            expect(shown.workflowContent.nodes.map((node) => node.rev)).toEqual([undefined, undefined, undefined]);
        });
    });

    describe("the files a graph names", () => {
        const seedPicture = async () =>
            (await harness.run(async (ctx: any) => {
                const id = await ctx.db.insert("chatFiles", {
                    hash: "img1",
                    lastTouchedAt: 0,
                    mediaType: "image/png",
                    refcount: 0,
                    storageId: "agent-files/img1",
                });

                await ctx.db.insert("chatFileAccess", { createdAt: 0, fileId: id, userId: "owner" });

                return id as string;
            })) as string;
        const refcountOf = async (fileId: string) =>
            ((await harness.run(async (ctx: any) => await ctx.db.chatFiles.findFirst({ where: { _id: fileId } }))) as { refcount: number }).refcount;
        const seedPictures = async (prefix: string, count: number) =>
            (await harness.run(async (ctx: any) => {
                const ids: string[] = [];

                for (let index = 0; index < count; index += 1) {
                    const id = await ctx.db.insert("chatFiles", {
                        hash: `${prefix}${String(index)}`,
                        lastTouchedAt: 0,
                        mediaType: "image/png",
                        refcount: 0,
                        storageId: `agent-files/${prefix}${String(index)}`,
                    });

                    await ctx.db.insert("chatFileAccess", { createdAt: 0, fileId: id, userId: "owner" });
                    ids.push(id as string);
                }

                return ids;
            })) as string[];
        const withPictures = (fileIds: string[]) =>
            fileIds.map((fileId, index) =>
                step(`p${String(index)}`, `picture ${String(index)}`, { data: { imageFileId: fileId, label: `picture ${String(index)}` } }),
            );

        const picture = (fileId: string, rev = 0) => step("a", "picture", { data: { imageFileId: fileId, label: "picture" }, rev });

        it("counts a picture before the graph that names it is written", async () => {
            const projectId = await seed();
            const fileId = await seedPicture();
            let atWrite: number | undefined;

            hooks.beforeWrite = async (db) => {
                atWrite = ((await db.chatFiles.findFirst({ where: { _id: fileId } })) as { refcount: number }).refcount;
            };
            await save(projectId, 0, { putNodes: [picture(fileId)] });

            expect([atWrite, await refcountOf(fileId)]).toEqual([1, 1]);
        });

        it("writes nothing when counting its pictures fails", async () => {
            const projectId = await seed();
            const fileId = await seedPicture();

            hooks.onRefcount = async (_previous, next) => {
                if (next.length > 0) {
                    throw new Error("counting failed");
                }
            };

            await expect(save(projectId, 0, { putNodes: [picture(fileId)] })).rejects.toThrow("counting failed");
            expect(labelsOf(await nodesOf(projectId))).toEqual(["a", "b", "c"]);
            expect(await revisionOf(projectId)).toBeUndefined();
        });

        it("gives back the count of a round that lost, so it is counted once", async () => {
            const projectId = await seed();
            const fileId = await seedPicture();

            hooks.beforeWrite = async (db) => {
                hooks.beforeWrite = undefined;
                await land(db, projectId, { putNodes: [step("rival", "rival")] });
            };
            await save(projectId, 0, { putNodes: [picture(fileId)] });

            expect(await refcountOf(fileId)).toBe(1);
        });

        it.each([1, 2, MAX_SAVE_ROUNDS])("stays within the statements a request may use when a save with a picture loses %i round(s)", async (lost) => {
            const projectId = await seed();
            const fileId = await seedPicture();
            let writes = 0;

            hooks.beforeWrite = async (db) => {
                writes += 1;

                if (writes <= lost) {
                    await land(db, projectId, { putNodes: [step(`rival${String(writes)}`, "rival")] });
                }
            };
            await warmGlobalDb(harness);

            // What the rivals' own writes cost here is not the save's: measured on a row of its own and taken off.
            const scratchId = await seed();
            const rivalWrite = await measureDb(
                async () => await harness.run(async (ctx: any) => await land(ctx.db, scratchId, { putNodes: [step("scratch", "s")] })),
            );
            const { cost } = await measureDb(async () => {
                const saved = save(projectId, 0, { putNodes: [picture(fileId)] });

                if (lost >= MAX_SAVE_ROUNDS) {
                    await expect(saved).rejects.toMatchObject({ code: "CONFLICT" });
                } else {
                    await saved;
                }
            });

            expect(cost.global - lost * rivalWrite.cost.global).toBeLessThanOrEqual(25);
            expect(await refcountOf(fileId)).toBe(lost >= MAX_SAVE_ROUNDS ? 0 : 1);
            const { workflowCountedFiles } = await row(projectId);

            expect(workflowCountedFiles).toEqual(lost >= MAX_SAVE_ROUNDS ? undefined : [fileId]);
        });

        describe("a save with many pictures", () => {
            it("costs no more than a person's own request may use: ten new pictures", async () => {
                const projectId = await seed();
                const files = await seedPictures("new", 10);

                await warmGlobalDb(harness);

                const { cost } = await measureDb(async () => await save(projectId, 0, { putNodes: withPictures(files) }));

                // 55 before the files were counted on the open database and read a batch at a time; 37 before patches; 50 is what a call may use.
                expect(cost.global).toBeLessThanOrEqual(26);
                expect(new Set(await Promise.all(files.map(async (id) => await refcountOf(id))))).toEqual(new Set([1]));
            });

            it("costs no more than a person's own request may use: ten pictures swapped for ten others", async () => {
                const before = await seedPictures("old", 10);
                const after = await seedPictures("new", 10);
                const projectId = await seed({ workflowContent: { ...graph(), nodes: withPictures(before) }, workflowCountedFiles: before });

                await harness.run(async (ctx: any) => {
                    for (const id of before) {
                        await ctx.db.patch("chatFiles", id, { refcount: 1 });
                    }
                });
                await warmGlobalDb(harness);

                const { cost } = await measureDb(
                    async () =>
                        await save(projectId, 0, {
                            putNodes: withPictures(after).map((node) => {
                                return { ...node, rev: 0 };
                            }),
                        }),
                );

                // 85 before; 50 is what a call may use.
                expect(cost.global).toBeLessThanOrEqual(47);
                expect(new Set(await Promise.all(before.map(async (id) => await refcountOf(id))))).toEqual(new Set([0]));
                expect(new Set(await Promise.all(after.map(async (id) => await refcountOf(id))))).toEqual(new Set([1]));
            });
        });

        describe("a save of a graph with many pictures that are already counted", () => {
            it("reads no grant and no file: only the row", async () => {
                const files = await seedPictures("held", 10);
                const projectId = await seed({ workflowContent: { ...graph(), nodes: [...withPictures(files), step("z", "z")] }, workflowCountedFiles: files });

                await warmGlobalDb(harness);

                const { cost } = await measureDb(async () => await save(projectId, 0, { putNodes: [step("z", "edited", { rev: 0 })] }));

                expect(cost.byTable).toEqual({ projects: 3 });
            });
        });

        describe("two writers of one file's count", () => {
            /** Another writer's change to the count of a file, made between this save's read of it and its write. */
            const others = (fileId: string, delta: number) => (database: DatabaseSync) => {
                rawPrepare
                    .call(database, 'UPDATE "chatFiles" SET "refcount" = "refcount" + ?, "_version" = COALESCE("_version", 0) + 1 WHERE "id" = ?')
                    .run(delta, fileId);
            };
            const setCount = async (fileId: string, refcount: number) => {
                await harness.run(async (ctx: any) => await ctx.db.patch("chatFiles", fileId, { refcount }));
            };

            it("does not lose a count another writer added between the read and the write", async () => {
                const projectId = await seed();
                const fileId = await seedPicture();

                await inGapOfPatchIf(others(fileId, 1), async () => await save(projectId, 0, { putNodes: [picture(fileId)] }), { match: FILE_PATCH_READ });

                expect(await refcountOf(fileId)).toBe(2);
            });

            it("does not lose a release another writer made between the read and the write", async () => {
                const projectId = await seed();
                const fileId = await seedPicture();

                await setCount(fileId, 1);
                await inGapOfPatchIf(others(fileId, -1), async () => await save(projectId, 0, { putNodes: [picture(fileId)] }), { match: FILE_PATCH_READ });

                expect(await refcountOf(fileId)).toBe(1);
            });

            it("does not take a count below what another writer holds when a picture is dropped", async () => {
                const fileId = await seedPicture();
                const projectId = await seed({
                    workflowContent: { ...graph(), nodes: [picture(fileId, 0), step("b"), step("c")] },
                    workflowCountedFiles: [fileId],
                });

                await setCount(fileId, 2);
                await inGapOfPatchIf(others(fileId, 1), async () => await save(projectId, 0, { putNodes: [step("a", "no picture", { rev: 0 })] }), {
                    match: FILE_PATCH_READ,
                });

                expect(await refcountOf(fileId)).toBe(2);
            });

            it("fails a save, and writes nothing, when a count it adds keeps changing under it", async () => {
                const projectId = await seed();
                const fileId = await seedPicture();

                await inGapOfPatchIf(
                    others(fileId, 1),
                    async () => {
                        await expect(save(projectId, 0, { putNodes: [picture(fileId)] })).rejects.toMatchObject({ code: "CONFLICT" });
                    },
                    { match: FILE_PATCH_READ, repeat: true },
                );

                expect(labelsOf(await nodesOf(projectId))).toEqual(["a", "b", "c"]);
                expect(await revisionOf(projectId)).toBeUndefined();
            });

            it("leaves a count too high, never too low, when a release keeps changing under it", async () => {
                const fileId = await seedPicture();
                const projectId = await seed({
                    workflowContent: { ...graph(), nodes: [picture(fileId, 0), step("b"), step("c")] },
                    workflowCountedFiles: [fileId],
                });

                await setCount(fileId, 1);

                const result = await inGapOfPatchIf(
                    others(fileId, 1),
                    async () => await save(projectId, 0, { putNodes: [step("a", "no picture", { rev: 0 })] }),
                    { match: FILE_PATCH_READ, repeat: true },
                );

                expect(result).toMatchObject({ refused: [], revision: 1 });
                expect(await refcountOf(fileId)).toBeGreaterThanOrEqual(2);
            });
        });

        describe("a count made by a save that ends without writing", () => {
            it("is given back when counting fails at the third of five pictures", async () => {
                const projectId = await seed();
                const files = await seedPictures("five", 5);

                await harness.run(async (ctx: any) => await ctx.db.patch("chatFiles", files[2], { discardingAt: 1 }));
                await expect(save(projectId, 0, { putNodes: withPictures(files) })).rejects.toMatchObject({ code: "CONFLICT" });

                expect(await Promise.all(files.map(async (id) => await refcountOf(id)))).toEqual([0, 0, 0, 0, 0]);
                expect(await revisionOf(projectId)).toBeUndefined();
            });

            it("is given back when a later round finds the workflow gone", async () => {
                const projectId = await seed();
                const fileId = await seedPicture();

                hooks.beforeWrite = async (db) => {
                    hooks.beforeWrite = undefined;
                    await db.delete("projects", projectId);
                };

                await expect(save(projectId, 0, { putNodes: [picture(fileId)] })).rejects.toMatchObject({ code: "NOT_FOUND" });
                expect(await refcountOf(fileId)).toBe(0);
            });

            it("is kept when the write of the graph itself throws, as it may have landed", async () => {
                const projectId = await seed();
                const fileId = await seedPicture();

                hooks.beforeWrite = async () => {
                    throw new Error("the answer was lost");
                };

                await expect(save(projectId, 0, { putNodes: [picture(fileId)] })).rejects.toThrow("the answer was lost");
                expect(await refcountOf(fileId)).toBe(1);
            });
        });

        it("leaves a picture counted too long, never too short, when releasing it fails after the write, and the save stands", async () => {
            const fileId = await seedPicture();
            const projectId = await seed({
                workflowContent: { ...graph(), nodes: [picture(fileId, 0), step("b"), step("c")] },
                workflowCountedFiles: [fileId],
            });

            await harness.run(async (ctx: any) => await ctx.db.patch("chatFiles", fileId, { refcount: 1 }));
            hooks.onRefcount = async (previous) => {
                if (previous.length > 0) {
                    throw new Error("release failed");
                }
            };

            const result = await save(projectId, 0, { putNodes: [step("a", "no picture", { rev: 0 })] });

            expect(result).toMatchObject({ refused: [], revision: 1 });
            expect(labelsOf(await nodesOf(projectId))).toEqual(["no picture", "b", "c"]);
            expect(await refcountOf(fileId)).toBe(1);
        });

        describe("what a workflow remembers it counted", () => {
            const listOf = async (projectId: string) => {
                const { workflowCountedFiles } = await row(projectId);

                return workflowCountedFiles;
            };
            const seedFile = async (holders: string[], refcount: number) =>
                (await harness.run(async (ctx: any) => {
                    const id = await ctx.db.insert("chatFiles", {
                        hash: `f${String(Math.random())}`,
                        lastTouchedAt: 0,
                        mediaType: "image/png",
                        refcount,
                        storageId: `agent-files/${String(Math.random())}`,
                    });

                    for (const userId of holders) {
                        await ctx.db.insert("chatFileAccess", { createdAt: 0, fileId: id, userId });
                    }

                    return id as string;
                })) as string;
            const grant = async (fileId: string, userId: string) => {
                await harness.run(async (ctx: any) => await ctx.db.insert("chatFileAccess", { createdAt: 0, fileId, userId }));
            };
            const revoke = async (fileId: string, userId: string) => {
                await harness.run(async (ctx: any) => {
                    const { page } = await ctx.db.chatFileAccess.findMany({ where: { fileId, userId } });

                    for (const access of page as { _id: string }[]) {
                        await ctx.db.delete("chatFileAccess", access._id);
                    }
                });
            };
            const named = (fileId: string) => {
                return { ...graph(), nodes: [picture(fileId, 0), step("b"), step("c")] };
            };
            const dropPicture = { putNodes: [step("a", "no picture", { rev: 0 })] };

            it.each([undefined, []])(
                "never takes a count off a file of another account that the workflow never counted, though its owner was granted it later (list %j)",
                async (list) => {
                    const fileId = await seedFile(["other"], 1);
                    const projectId = await seed({ workflowContent: named(fileId), ...(list && { workflowCountedFiles: list }) });

                    await grant(fileId, "owner");
                    await save(projectId, 0, dropPicture);

                    expect(await refcountOf(fileId)).toBe(1);
                    expect(await listOf(projectId)).toEqual([]);
                },
            );

            it("counts a file named before its owner held a grant on the first save that changes the graph after the grant", async () => {
                const fileId = await seedFile(["other"], 1);
                const projectId = await seed({ workflowContent: named(fileId), workflowCountedFiles: [] });

                await save(projectId, 0, { putNodes: [step("b", "b1", { rev: 0 })] });
                expect([await refcountOf(fileId), await listOf(projectId)]).toEqual([1, []]);

                await grant(fileId, "owner");
                await save(projectId, 1, { putNodes: [step("b", "b2", { rev: 1 })] });
                expect([await refcountOf(fileId), await listOf(projectId)]).toEqual([2, [fileId]]);

                await save(projectId, 2, { putNodes: [step("b", "b3", { rev: 2 })] });
                expect(await refcountOf(fileId)).toBe(2);

                await save(projectId, 3, dropPicture);
                expect([await refcountOf(fileId), await listOf(projectId)]).toEqual([1, []]);
            });

            it("releases a count whose grant went away once the step that names the file is dropped, and not before", async () => {
                const fileId = await seedFile(["owner"], 1);
                const projectId = await seed({ workflowContent: named(fileId), workflowCountedFiles: [fileId] });

                await revoke(fileId, "owner");
                await save(projectId, 0, { putNodes: [step("b", "b1", { rev: 0 })] });
                expect([await refcountOf(fileId), await listOf(projectId)]).toEqual([1, [fileId]]);

                await save(projectId, 1, dropPicture);
                expect([await refcountOf(fileId), await listOf(projectId)]).toEqual([0, []]);
            });

            it("counts what a row from before names on its first changing save, and releases nothing it may never have counted", async () => {
                const fileId = await seedFile(["owner"], 1);
                const other = await seedFile(["owner"], 1);
                const projectId = await seed({
                    workflowContent: { ...graph(), nodes: [picture(fileId, 0), step("b", "b", { data: { imageFileId: other, label: "b" } }), step("c")] },
                });

                // Counted once by the code before the column; the save cannot know, so it counts again (too high, never too low).
                await save(projectId, 0, { putNodes: [step("c", "c1", { rev: 0 })] });
                expect([await refcountOf(fileId), await refcountOf(other), await listOf(projectId)]).toEqual([2, 2, [fileId, other]]);

                await save(projectId, 1, dropPicture);
                expect([await refcountOf(fileId), await listOf(projectId)]).toEqual([1, [other]]);
            });

            it("releases nothing for a row from before when the save drops a step", async () => {
                const fileId = await seedFile(["owner"], 1);
                const projectId = await seed({ workflowContent: named(fileId) });

                await save(projectId, 0, dropPicture);

                expect([await refcountOf(fileId), await listOf(projectId)]).toEqual([1, []]);
            });

            it("keeps its list through an account merge, which moves the grants before the projects, whatever is saved in between", async () => {
                const counted = await seedFile(["guest"], 1);
                const late = await seedFile(["guest"], 0);
                const twoPictures = { ...graph(), nodes: [picture(counted, 0), step("b", "b", { data: { imageFileId: late, label: "b" } }), step("c")] };
                const projectId = await seed({ workflowContent: twoPictures, workflowCountedFiles: [counted] }, "guest");

                // The merge has moved the grants to the account that stays; the project still belongs to the guest.
                await harness.run(async (ctx: any) => {
                    const { page } = await ctx.db.chatFileAccess.findMany({ where: { userId: "guest" } });

                    for (const access of page as { _id: string }[]) {
                        await ctx.db.patch("chatFileAccess", access._id, { userId: "owner" });
                    }
                });

                // A save that drops what was counted releases it from the list, with no grant to read; what was named and never counted is not counted now.
                await save(projectId, 0, dropPicture, "guest");
                expect([await refcountOf(counted), await refcountOf(late), await listOf(projectId)]).toEqual([0, 0, []]);

                await harness.run(async (ctx: any) => await ctx.db.patch("projects", projectId, { userId: "owner" }));
                await save(projectId, 1, { putNodes: [step("c", "c1", { rev: 0 })] });
                expect([await refcountOf(late), await listOf(projectId)]).toEqual([1, [late]]);
            });

            describe("a row from before the list that names many files already counted", () => {
                const seedLegacy = async (count: number) => {
                    const files = await seedPictures("legacy", count);

                    await harness.run(async (ctx: any) => {
                        for (const id of files) {
                            await ctx.db.patch("chatFiles", id, { refcount: 1 });
                        }
                    });

                    return { files, projectId: await seed({ workflowContent: { ...graph(), nodes: [...withPictures(files), step("z", "z")] } }) };
                };
                const countsOf = async (files: string[]) => await Promise.all(files.map(async (id) => await refcountOf(id)));
                const textEdit = (revision: number) => {
                    return { putNodes: [step("z", `z${String(revision)}`, { rev: revision })] };
                };

                it("counts five of them on each save, in the graph's order, and all of them in the end", async () => {
                    const { files, projectId } = await seedLegacy(12);

                    await save(projectId, 0, textEdit(0));
                    expect(await countsOf(files)).toEqual([2, 2, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1]);
                    expect(await listOf(projectId)).toEqual(files.slice(0, 5));

                    await save(projectId, 1, textEdit(1));
                    await save(projectId, 2, textEdit(2));
                    expect(await countsOf(files)).toEqual([2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2]);
                    expect(await listOf(projectId)).toEqual(files);
                });

                it("never releases one it has not counted yet", async () => {
                    const { files, projectId } = await seedLegacy(12);

                    await save(projectId, 0, textEdit(0));
                    await save(projectId, 1, {
                        removeNodes: [
                            { id: "p11", rev: 0 },
                            { id: "p0", rev: 0 },
                        ],
                    });

                    // `p0` was counted by the first save and is released; `p11` never was, so its count stands.
                    expect(await refcountOf(files[11]!)).toBe(1);
                    expect(await refcountOf(files[0]!)).toBe(1);
                });

                it("counts every file a save newly names, besides the five", async () => {
                    const { files, projectId } = await seedLegacy(12);
                    const added = await seedPictures("added", 8);

                    await save(projectId, 0, {
                        putNodes: withPictures(added).map((node) => {
                            return { ...node, id: `n${node.id}` };
                        }),
                    });

                    expect(await countsOf(added)).toEqual([1, 1, 1, 1, 1, 1, 1, 1]);
                    const listed = await listOf(projectId);
                    const counts = await countsOf(files);

                    expect(listed).toHaveLength(13);
                    expect(counts.filter((count) => count === 2)).toHaveLength(5);
                });

                it("stays within the statements a request may use on its first save", async () => {
                    const { projectId } = await seedLegacy(40);

                    await warmGlobalDb(harness);

                    const { cost } = await measureDb(async () => await save(projectId, 0, textEdit(0)));

                    // Counting all forty would take about 86.
                    expect(cost.global).toBe(16);
                });
            });

            it("keeps a file counted while any step still names it", async () => {
                const fileId = await seedFile(["owner"], 1);
                const twice = { ...graph(), nodes: [picture(fileId, 0), step("b", "b", { data: { imageFileId: fileId, label: "b" } }), step("c")] };
                const projectId = await seed({ workflowContent: twice, workflowCountedFiles: [fileId] });

                await save(projectId, 0, dropPicture);
                expect([await refcountOf(fileId), await listOf(projectId)]).toEqual([1, [fileId]]);
            });

            it("writes the list with the graph, and leaves it alone when only the view moved", async () => {
                const projectId = await seed();
                const fileId = await seedFile(["owner"], 0);

                await save(projectId, 0, { putNodes: [picture(fileId)] });
                expect([await revisionOf(projectId), await listOf(projectId)]).toEqual([1, [fileId]]);

                const { workflowContent } = await row(projectId);

                await as().mutation(
                    updateWorkflowContent as never,
                    { projectId, workflowContent: { ...workflowContent, viewport: { x: 5, y: 5, zoom: 2 } } } as never,
                );
                expect([await revisionOf(projectId), await listOf(projectId), await refcountOf(fileId)]).toEqual([1, [fileId], 1]);
            });

            it("writes neither the list nor the graph when the write that carries them throws", async () => {
                const projectId = await seed({ workflowCountedFiles: [] });
                const fileId = await seedFile(["owner"], 0);

                hooks.beforeWrite = async () => {
                    throw new Error("the write failed");
                };
                await expect(save(projectId, 0, { putNodes: [picture(fileId)] })).rejects.toThrow("the write failed");

                expect([await revisionOf(projectId), await listOf(projectId)]).toEqual([undefined, []]);
            });

            it("counts a file once when another save counted it in the round this one lost", async () => {
                const projectId = await seed({ workflowCountedFiles: [] });
                const fileId = await seedFile(["owner"], 0);

                hooks.beforeWrite = async (db) => {
                    hooks.beforeWrite = undefined;

                    const project = await db.projects.findFirst({ consistency: "primary", where: { _id: projectId } });

                    // This save has counted it once already; the other save's own count makes two.
                    await db.patch("chatFiles", fileId, { refcount: 2 });
                    await db.patch("projects", projectId, {
                        workflowContent: mergePatch(project.workflowContent, { putNodes: [picture(fileId)] }, 1).content,
                        workflowCountedFiles: [fileId],
                        workflowRevision: 1,
                    });
                };
                await save(projectId, 0, { putNodes: [picture(fileId)] });

                expect([await refcountOf(fileId), await listOf(projectId)]).toEqual([1, [fileId]]);
            });

            it("releases only once when two saves drop the same step", async () => {
                const fileId = await seedFile(["owner", "other"], 2);
                const projectId = await seed({ workflowContent: named(fileId), workflowCountedFiles: [fileId] });

                hooks.beforeWrite = async (db) => {
                    hooks.beforeWrite = undefined;

                    const project = await db.projects.findFirst({ consistency: "primary", where: { _id: projectId } });

                    await db.patch("projects", projectId, {
                        workflowContent: mergePatch(project.workflowContent, dropPicture, 1).content,
                        workflowCountedFiles: [],
                        workflowRevision: 1,
                    });
                    await db.patch("chatFiles", fileId, { refcount: 1 });
                };
                await save(projectId, 0, dropPicture);

                expect(await refcountOf(fileId)).toBe(1);
            });

            it("refuses a save that would count more files than a workflow may hold, and counts nothing", async () => {
                const files = await seedPictures("many", MAX_COUNTED_FILES + 1);
                const projectId = await seed({ workflowCountedFiles: [] });

                await expect(
                    as().mutation(updateWorkflowContent as never, { projectId, workflowContent: { edges: [], nodes: withPictures(files) } } as never),
                ).rejects.toMatchObject({
                    code: "BAD_REQUEST",
                });
                expect([await refcountOf(files[0]!), await refcountOf(files.at(-1)!), await revisionOf(projectId), await listOf(projectId)]).toEqual([
                    0,
                    0,
                    undefined,
                    [],
                ]);
            });

            it("reads through every list a workflow appears in, and only the owner's own reads carry the list", async () => {
                const fileId = await seedFile(["owner"], 0);
                const projectId = (await as().mutation(
                    createWorkflow as never,
                    { title: "Made", workflowContent: { edges: [], nodes: [picture(fileId)] } } as never,
                )) as string;

                await harness.run(
                    async (ctx: any) =>
                        await ctx.db.patch("projects", projectId, {
                            galleryCategory: "image",
                            galleryPublishedAt: 1,
                            isPublic: true,
                            pinnedAt: 1,
                            publicAccessToken: "token",
                        }),
                );

                const page = { paginationOpts: { cursor: null, numItems: 10 } };
                const listed = (await as().query(listWorkflows as never, page as never)) as { page: { workflowCountedFiles?: string[] }[] };
                const pinned = (await as().query(listPinnedProjects as never, { userId: "owner" } as never)) as { workflowCountedFiles?: string[] }[];
                const startable = await as().query(listStartableWorkflows as never, {} as never);
                const gallery = await as().query(browseGallery as never, {} as never);

                expect(listed.page.map((project) => project.workflowCountedFiles)).toEqual([[fileId]]);
                expect(pinned.map((project) => project.workflowCountedFiles)).toEqual([[fileId]]);
                expect(JSON.stringify(startable)).not.toContain("workflowCountedFiles");
                expect(JSON.stringify(gallery)).not.toContain("workflowCountedFiles");
                expect((gallery as { page: unknown[] }).page).toHaveLength(1);
            });

            it("reads to its owner and shows the list to nobody else", async () => {
                const projectId = await seed({ isPublic: true, publicAccessToken: "token", workflowCountedFiles: ["file"] });

                const read = (await as().query(getProject as never, { projectId } as never)) as { workflowCountedFiles?: string[] };
                const workflow = (await as().query(getWorkflow as never, { projectId } as never)) as { workflowCountedFiles?: string[] };
                const shown = await harness.run(async (ctx: any) => await ctx.runQuery(readPublicWorkflow, { publicAccessToken: "token" }));

                expect(read.workflowCountedFiles).toEqual(["file"]);
                expect(workflow.workflowCountedFiles).toBeUndefined();
                expect(shown).not.toHaveProperty("workflowCountedFiles");
            });
        });
    });
});
