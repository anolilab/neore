/**
 * The one way a workflow's graph is saved: a patch from a tab that sends what it changed, or a whole graph from a tab opened before patches.
 * Whatever else names `projects.workflowContent` (a copy, an erasure) is listed in `write-graph.guard.test.ts`.
 *
 * `projects` is `.global()` (D1): there is no transaction from the read to the write. So the write is guarded on the revision that was read
 * (`patchProjectGraphIf`); when another save got there first, the graph is read and merged again, up to {@link MAX_SAVE_ROUNDS} times.
 */
import { LunoraError } from "lunorash/server";

import type { Id } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { changeRefcount } from "../agent/files";
import { workflowImageChanges } from "../agent/projects";
import { patchProjectGraphIf } from "../agent/table-writes";
import type { WorkflowContent, WorkflowPatch, WorkflowPatchResult } from "../agent/validators";
import { throwNotFound } from "../lib/error-helpers";
import { systemDb } from "../lib/rls/scope";
import { ownedStorageRefsInUrlFields } from "../lib/stored-url-fields";
import { assertJsonWithinLimit } from "../lib/validators";
import { MAX_PATCH_LAG, mergePatch, replaceGraph } from "./graph-patch";

/** Reads and writes of one save: the graph is read again only when another save landed between them. */
export const MAX_SAVE_ROUNDS = 3;

/** Whether a step claims to start from a revision later than the save itself does: no tab has seen such a step, and the claim would skip the check. */
const claimsNewerThanBase = ({ putNodes = [], removeNodes = [] }: WorkflowPatch, base: number): boolean =>
    [...putNodes, ...removeNodes].some((step) => step.rev !== undefined && step.rev > base);

const NO_GRAPH: WorkflowContent = { edges: [], nodes: [] };

export type GraphChange = { baseRevision: number; kind: "patch"; patch: WorkflowPatch } | { content: WorkflowContent; kind: "whole" };

/** The change with storage the caller does not own stripped from what it puts, once: it is the same in each round. */
const withOwnedFiles = async (ctx: MutationCtx, callerId: string, change: GraphChange): Promise<GraphChange> => {
    if (change.kind === "whole") {
        return { ...change, content: await ownedStorageRefsInUrlFields(ctx, callerId, change.content) };
    }

    const { putNodes } = change.patch;

    if (putNodes === undefined) {
        return change;
    }

    const owned = await ownedStorageRefsInUrlFields(ctx, callerId, { nodes: putNodes });

    return { ...change, patch: { ...change.patch, putNodes: owned.nodes } };
};

/** Saves `change` into the graph of workflow `projectId` for `callerId`, who must own it. */
export const writeGraph = async (
    ctx: MutationCtx,
    args: { callerId: string; change: GraphChange; projectId: Id<"projects"> },
): Promise<WorkflowPatchResult> => {
    const { callerId, change, projectId } = args;

    if (change.kind === "patch") {
        assertJsonWithinLimit(change.patch, "The changes");

        if (claimsNewerThanBase(change.patch, change.baseRevision)) {
            throw new LunoraError("BAD_REQUEST", "A step starts from a later revision than the save does");
        }
    }

    const incoming = await withOwnedFiles(ctx, callerId, change);
    const db = systemDb(ctx);

    for (let round = 0; round < MAX_SAVE_ROUNDS; round += 1) {
        const project = await db.projects.findFirst({ consistency: "primary", where: { _id: projectId } });

        // Decided here, on the row as it is now: another person's workflow reads the same as none.
        if (!project || project.userId !== callerId) {
            throwNotFound("Workflow");
        }

        if (project.projectType !== "workflow") {
            throw new LunoraError("BAD_REQUEST", "Project is not a workflow");
        }

        const stored = (project.workflowContent ?? NO_GRAPH) as WorkflowContent;
        const current = project.workflowRevision ?? 0;

        if (incoming.kind === "patch" && (incoming.baseRevision > current || current - incoming.baseRevision > MAX_PATCH_LAG)) {
            return { droppedEdges: [], refused: [], revision: current, status: "behind" };
        }

        const merge = incoming.kind === "patch" ? mergePatch(stored, incoming.patch, current + 1) : replaceGraph(stored, incoming.content, current + 1);
        const viewportChanged = "viewportChanged" in merge && merge.viewportChanged;
        const result: WorkflowPatchResult = {
            droppedEdges: merge.droppedEdges,
            refused: merge.refused,
            revision: merge.changed ? current + 1 : current,
            status: "merged",
        };

        if (!merge.changed && !viewportChanged) {
            return result;
        }

        assertJsonWithinLimit(merge.content, "The workflow");

        // A file the graph newly names is counted before the graph is written and one it drops is released after, so a failure in between
        // leaves a file counted too long and never one in use uncounted, which the unused-file sweep would delete.
        const { added, released } = merge.changed ? await workflowImageChanges(ctx, callerId, stored, merge.content) : { added: [], released: [] };

        await changeRefcount(ctx, [], added);

        if (await patchProjectGraphIf(db, project, { content: merge.content, revision: result.revision, updatedAt: ctx.now })) {
            await changeRefcount(ctx, released, []);

            return result;
        }

        // Another save got there first: what this round counted is given back, and the next round counts its own.
        await changeRefcount(ctx, added, []);
    }

    throw new LunoraError("CONFLICT", "The workflow changed while it was being saved; try again.");
};
