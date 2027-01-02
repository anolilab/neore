/**
 * A graph with groups comes back from a save as it went in: a member's `parentId`, and the group's size, survive the
 * save, the version history, a copy out of the gallery and a run's snapshot (which leaves groups out, as it always did).
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";

import type { WorkflowNode } from "../agent/validators";
import schema from "../schema";
import { schemaWithShardedTables } from "../lib/test-schema";
import { completeFork } from "./fork";
import { createWorkflow, getWorkflow, updateWorkflowContent } from "./functions";
import { readPublicWorkflow } from "./gallery";
import { runGraphOf } from "./graph";
import { withoutRevs } from "./graph-patch";
import { restoreVersion, saveVersion } from "./presence";

const { sessionFrom } = vi.hoisted(() => {
    return {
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

vi.mock("../lib/audit-triggers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/audit-triggers")>()),
        auditTriggersFor: () => {
            return {};
        },
    };
});

const step = (id: string, extra: Record<string, unknown> = {}) => {
    return { data: { label: id }, id, position: { x: 10, y: 20 }, type: "text", ...extra };
};

/** What the editor writes for a group of two steps that was resized: `getContent()` of the store. */
const groupedGraph = () => {
    return {
        edges: [{ id: "e1", source: "a", target: "b" }],
        nodes: [
            step("g", { height: 350, position: { x: -40, y: -40 }, style: { height: 180, width: 760 }, type: "group", width: 500 }),
            step("a", { parentId: "g" }),
            step("b", { parentId: "g", position: { x: 440, y: 40 } }),
        ],
    };
};

describe("a group survives a save", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        harness = lunoraTest(schemaWithShardedTables(["projects"]) as never);
    });

    afterEach(() => {
        harness.close();
    });

    const seedWorkflow = async (userId: string, fields: Record<string, unknown> = {}) =>
        (await harness.run(
            async (ctx: any) => await ctx.db.insert("projects", { createdAt: 1, name: "W", projectType: "workflow", title: "W", userId, ...fields }),
        )) as string;

    const owner = () => harness.withIdentity({ userId: "owner" });

    const expected = () => {
        const graph = groupedGraph();

        return {
            ...graph,
            nodes: graph.nodes.map((node) => {
                return { ...node, data: { label: node.id } };
            }),
        };
    };

    it("keeps the members and the size of a group through a save and a read", async () => {
        const projectId = await seedWorkflow("owner");

        await owner().mutation(updateWorkflowContent as never, { projectId, workflowContent: groupedGraph() } as never);

        const read = (await owner().query(getWorkflow as never, { projectId } as never)) as { workflowContent: { nodes: WorkflowNode[] } };

        // The save stamps each step it changed with the revision (`graph-patch.ts`); that is not what this test looks at.
        expect(withoutRevs(read.workflowContent)).toEqual(expected());
    });

    it("keeps them when a workflow is created from a graph", async () => {
        const projectId = (await owner().mutation(createWorkflow as never, { title: "Grouped", workflowContent: groupedGraph() } as never)) as string;
        const read = (await owner().query(getWorkflow as never, { projectId } as never)) as { workflowContent: unknown };

        expect(read.workflowContent).toEqual(expected());
    });

    it("keeps them in a version, and when it is restored", async () => {
        const projectId = await seedWorkflow("owner");
        const { versionId } = (await owner().mutation(saveVersion as never, { content: groupedGraph(), projectId } as never)) as { versionId: string };

        expect(await owner().query(restoreVersion as never, { versionId } as never)).toEqual(expected());
    });

    it("keeps them in a copy out of the gallery", async () => {
        const sourceId = await seedWorkflow("author", { isPublic: true, workflowContent: groupedGraph() });
        const { projectId } = (await harness.run(
            async (ctx: any) => await ctx.runMutation(completeFork, { sourceProjectId: sourceId, userId: "forker", vaultRows: [] }),
        )) as { projectId: string };
        const copy = await harness.run(async (ctx: any) => await ctx.db.get("projects", projectId));

        expect(copy.workflowContent).toEqual(groupedGraph());
    });

    it("shows a public workflow with its groups", async () => {
        await seedWorkflow("author", { isPublic: true, publicAccessToken: "token", workflowContent: groupedGraph() });

        const read = (await harness.run(async (ctx: any) => await ctx.runQuery(readPublicWorkflow, { publicAccessToken: "token" }))) as {
            workflowContent: unknown;
        };

        expect(read.workflowContent).toEqual(groupedGraph());
    });

    it("leaves groups out of the graph a run takes, members and all", () => {
        const { edges, nodes } = runGraphOf(groupedGraph() as never);

        expect(nodes.map((node) => node.id)).toEqual(["a", "b"]);
        expect(nodes.every((node) => !("parentId" in node) && !("style" in node))).toBe(true);
        expect(edges).toHaveLength(1);
    });

    describe("a value that is not a group's", () => {
        const save = async (nodes: unknown[]) => {
            const projectId = await seedWorkflow("owner");

            await owner().mutation(updateWorkflowContent as never, { projectId, workflowContent: { edges: [], nodes } } as never);

            const read = (await owner().query(getWorkflow as never, { projectId } as never)) as { workflowContent: { nodes: Record<string, unknown>[] } };

            return read.workflowContent.nodes;
        };

        it.each([
            ["a parentId past the id length", { parentId: "p".repeat(500) }, "nodes[0].parentId"],
            ["a parentId that is not text", { parentId: 7 }, "nodes[0].parentId"],
            ["a width that is text", { style: { width: "100px" } }, "nodes[0].style.width"],
            ["a width that is not finite", { style: { width: Infinity } }, "nodes[0].style.width"],
            ["a width that is negative", { style: { width: -1 } }, "nodes[0].style.width"],
            ["a width past the limit", { style: { width: 1_000_000 } }, "nodes[0].style.width"],
            ["a height that is not a number", { style: { height: { valueOf: 1 } } }, "nodes[0].style.height"],
            ["a top-level width past the limit", { width: 1e9 }, "nodes[0].width"],
            ["a top-level height that is negative", { height: -5 }, "nodes[0].height"],
        ])("refuses %s", async (_name, extra, path) => {
            await expect(save([step("g", { type: "group", ...extra })])).rejects.toThrow(path);
        });

        it("keeps nothing of a style but its width and height", async () => {
            const [node] = await save([step("g", { style: { background: "url(https://x.example/a)", height: 200, width: 300 }, type: "group" })]);

            expect(node?.style).toEqual({ height: 200, width: 300 });
        });

        it("lets a parent that is named by no node go", async () => {
            const nodes = await save([step("a", { parentId: "nowhere" })]);

            expect(nodes[0]).not.toHaveProperty("parentId");
        });

        it("lets a parent that is the step itself go", async () => {
            const nodes = await save([step("g", { parentId: "g", type: "group" })]);

            expect(nodes[0]).not.toHaveProperty("parentId");
        });

        it("breaks a cycle of parents, and keeps the steps", async () => {
            const nodes = await save([step("g1", { parentId: "g2", type: "group" }), step("g2", { parentId: "g1", type: "group" })]);

            expect(nodes.map((node) => node.id)).toEqual(["g2", "g1"]);
            expect(nodes.map((node) => node.parentId)).toEqual([undefined, "g2"]);
        });

        it("puts a parent before its members", async () => {
            const nodes = await save([step("a", { parentId: "g" }), step("g", { type: "group" }), step("b", { parentId: "g" })]);

            expect(nodes.map((node) => node.id)).toEqual(["g", "a", "b"]);
            expect(nodes.map((node) => node.parentId)).toEqual([undefined, "g", "g"]);
        });
    });
});

describe("the stored columns", () => {
    it("keep a group's fields on the global `projects` table and on a version", async () => {
        const harness = lunoraTest(schema as never);
        const graph = groupedGraph();

        const stored = await harness.run(async (ctx: any) => {
            const projectId = await ctx.db.insert("projects", {
                createdAt: 1,
                name: "W",
                projectType: "workflow",
                title: "W",
                userId: "owner",
                workflowContent: graph,
            });
            const versionId = await ctx.db.insert("workflowVersions", { content: graph, projectId, userId: "owner" });

            const project = await ctx.db.get("projects", projectId);
            const version = await ctx.db.get("workflowVersions", versionId);

            return { project: project.workflowContent, version: version.content };
        });

        harness.close();

        expect(stored).toEqual({ project: graph, version: graph });
    });
});
