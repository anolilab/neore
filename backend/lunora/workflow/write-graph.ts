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
import { patchProjectGraphIf } from "../agent/table-writes";
import type { WorkflowContent, WorkflowPatch, WorkflowPatchResult } from "../agent/validators";
import { throwNotFound } from "../lib/error-helpers";
import { systemDb } from "../lib/rls/scope";
import { ownedStorageRefsInUrlFields } from "../lib/stored-url-fields";
import { assertJsonWithinLimit } from "../lib/validators";
import { MAX_PATCH_LAG, mergePatch, replaceGraph } from "./graph-patch";
import { assertCountedFilesWithinLimit, workflowCountChanges } from "./images";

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
    // The files are counted on the database already open here: the ids come from the grants of the owner, proved above, and a policy around each
    // read and write of a file would cost the save several statements for every picture.
    const counting = { db };
    // Files this save counted and has not given back: a round that loses keeps its count for the next, so a picture is counted once however
    // many rounds it takes, and the reads stay within what a request may use. A file dropped or given back is released after the write;
    // a failure there leaves it counted too long, never one in use uncounted (the unused-file sweep would delete it), and the write stands.
    const held = new Set<Id<"chatFiles">>();
    const release = async (files: Id<"chatFiles">[]): Promise<void> => {
        try {
            await changeRefcount(counting, files, []);
        } catch {
            ctx.log.event("workflow.files_release_failed", { projectId });
        }
    };
    const giveBackHeld = async (keep: ReadonlyArray<Id<"chatFiles">>): Promise<void> => {
        const surplus = [...held].filter((id) => !keep.includes(id));

        held.clear();
        await release(surplus);
    };

    // Set while the write of the graph is being made: what it did is then not known, so what was counted stays.
    let writing = false;

    const saveRounds = async (): Promise<WorkflowPatchResult> => {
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
                await giveBackHeld([]);

                return { droppedEdges: [], keptEdges: [], refused: [], revision: current, status: "behind" };
            }

            const merge = incoming.kind === "patch" ? mergePatch(stored, incoming.patch, current + 1) : replaceGraph(stored, incoming.content, current + 1);
            const viewportChanged = "viewportChanged" in merge && merge.viewportChanged;
            const result: WorkflowPatchResult = {
                droppedEdges: merge.droppedEdges,
                keptEdges: merge.keptEdges,
                refused: merge.refused,
                revision: merge.changed ? current + 1 : current,
                status: "merged",
            };

            if (!merge.changed && !viewportChanged) {
                await giveBackHeld([]);

                return result;
            }

            assertJsonWithinLimit(merge.content, "The workflow");

            // Worked out from the list on the row just read; the guarded write below lands only while that row is still the current one.
            const { added, list, released } = merge.changed
                ? await workflowCountChanges(db, callerId, project.workflowCountedFiles, merge.content, stored)
                : { added: [], list: undefined, released: [] };

            if (list !== undefined) {
                assertCountedFilesWithinLimit(list);
            }

            const fresh = added.filter((id) => !held.has(id));

            await changeRefcount(counting, [], fresh, { onCounted: (id) => held.add(id) });
            writing = true;

            const written = await patchProjectGraphIf(db, project, {
                content: merge.content,
                countedFiles: list,
                revision: result.revision,
                updatedAt: ctx.now,
            });

            writing = false;

            if (written) {
                await release(released);
                await giveBackHeld(added);

                return result;
            }
        }

        throw new LunoraError("CONFLICT", "The workflow changed while it was being saved; try again.");
    };

    try {
        return await saveRounds();
    } catch (error) {
        if (!writing) {
            await giveBackHeld([]);
        }

        throw error;
    }
};
