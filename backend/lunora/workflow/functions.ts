import { LunoraError, v } from "lunorash/server";

import { ownedStorageRefsInUrlFields, signOwnedUrlFieldsForDisplay } from "../lib/stored-url-fields";
import { bytesOf, stepsOf } from "./engine";
import { MAX_ANSWER_LENGTH, MAX_CHOICE_LENGTH } from "./wait-shape";
import { inputSchemaOf, resultNamesOf, type RunGraph, runGraphOf } from "./graph";
import { isRevision, withoutRevs } from "./graph-patch";
import { signWorkflowImages } from "./images";
import { launchRun, repeatRun } from "./launch";
import { resolveRunAccount } from "./run-setup";
import { writeGraph } from "./write-graph";
import { api } from "../_generated/api";
import { internal } from "../_generated/internal";
import type { Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { vWorkflowContent, vWorkflowPatch, vWorkflowPatchResult } from "../agent/validators";
import { callerSessionNotOwn } from "../auth/lib/caller-session";
import { assertOwnOrganizationId } from "../auth/lib/organization-helpers";
import { paginatedDocsOf } from "../lib/output-validators";
import { authAction, authMutation, authQuery, rateLimit } from "../lib/crpc";
import { throwForbidden, throwNotFound } from "../lib/error-helpers";
import { systemDb } from "../lib/rls/scope";
import { assertJsonWithinLimit, MAX_LENGTH, vJsonValue } from "../lib/validators";

const STARTABLE_WORKFLOWS_PAGE = 50;

// Get a workflow project
export const getWorkflow = authQuery
    .input({
        projectId: v.id("projects"),
        // The revisions the merge keeps (`graph-patch.ts`): a tab that sends what it changed asks for them. Without them the answer is what
        // a tab saved, so a tab that sends whole graphs does not take its own save for somebody else's change and load it again.
        withRevisions: v.optional(v.boolean()),
    })
    .query(async ({ args: { projectId, withRevisions }, ctx: context }) => {
        const { userId } = context.user;

        const project = await context.db.projects.findFirst({ where: { _id: projectId as Id<"projects"> } });

        if (!project) {
            return null;
        }

        // Check access
        if (project.userId !== userId) {
            return null;
        }

        // Ensure it's a workflow project
        if (project.projectType !== "workflow") {
            return null;
        }

        const content = withRevisions === true || project.workflowContent === undefined ? project.workflowContent : withoutRevs(project.workflowContent);

        return {
            ...project,
            workflowContent: await signWorkflowImages(context, project.userId, await signOwnedUrlFieldsForDisplay(context, project.userId, content)),
            // The editor has no use for what the server counted.
            workflowCountedFiles: undefined,
            workflowRevision: withRevisions === true ? project.workflowRevision : undefined,
        };
    });

// List all workflow projects for a user
export const listWorkflows = authQuery
    .input({
        organizationId: v.optional(v.string().max(MAX_LENGTH.id)),
        paginationOpts: v.object({
            cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()),
            endCursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())),
            id: v.optional(v.number()),
            numItems: v.number().check((n) => Number.isSafeInteger(n) && n >= 1 && n <= 100, {
                message: "numItems must be an integer between 1 and 100",
                schema: { maximum: 100, minimum: 1, type: "integer" },
            }),
        }),
    })
    .query(async ({ args: { organizationId, paginationOpts }, ctx: context }) => {
        const { userId } = context.user;

        // Get all projects and filter for workflows
        const result = organizationId
            ? await context.runQuery(api.agent.projects.listProjects, {
                  organizationId,
                  paginationOpts,
              })
            : await context.runQuery(api.agent.projects.listProjects, {
                  paginationOpts,
                  userId,
              });

        // Filter for workflow type
        return {
            ...result,
            page: result.page.filter((p: any) => p.projectType === "workflow"),
        };
    });

// Create a new workflow project
export const createWorkflow = authMutation
    .use(rateLimit("projects/create"))
    .input({
        color: v.optional(v.string().max(MAX_LENGTH.short)),
        description: v.optional(v.string().max(MAX_LENGTH.long)),
        icon: v.optional(v.string().max(MAX_LENGTH.url)),
        organizationId: v.optional(v.string().max(MAX_LENGTH.id)),
        title: v.string().max(MAX_LENGTH.long),
        workflowContent: v.optional(vWorkflowContent),
    })
    .output(v.string())
    .mutation(async ({ args, ctx: context }) => {
        const { userId } = context.user;

        assertOwnOrganizationId(context.user, args.organizationId);

        const project = await context.runMutation(internal.agent.projects.createProject, {
            color: args.color,
            description: args.description,
            icon: args.icon ?? "workflow",
            organizationId: args.organizationId,
            projectType: "workflow",
            title: args.title,
            userId,
            // Signed storage URLs in node data are persisted as references
            // (`lib/stored-url-fields.ts`) and signed again on read — only
            // storage the caller owns; anything else is stripped.
            workflowContent: await ownedStorageRefsInUrlFields(
                context,
                userId,
                args.workflowContent ?? {
                    edges: [],
                    nodes: [],
                    viewport: { x: 0, y: 0, zoom: 1 },
                },
            ),
        });

        context.log.event("workflow.create_workflow", { projectId: project._id });

        return project._id;
    });

// Update workflow content
export const updateWorkflowContent = authMutation
    .use(rateLimit("projects/update"))
    .input({
        projectId: v.id("projects"),
        workflowContent: vWorkflowContent,
    })
    .output(v.string())
    .mutation(async ({ args: { projectId, workflowContent }, ctx: context }) => {
        await writeGraph(context, {
            callerId: context.user.userId,
            change: { content: workflowContent, kind: "whole" },
            projectId: projectId as Id<"projects">,
        });

        context.log.event("workflow.update_workflow_content", { projectId });

        return projectId;
    });

type DisplayContext = Parameters<typeof signOwnedUrlFieldsForDisplay>[0] & Parameters<typeof signWorkflowImages>[0];

const signedForDisplay = async <T>(context: DisplayContext, ownerId: string, content: T): Promise<T> =>
    await signWorkflowImages(context, ownerId, await signOwnedUrlFieldsForDisplay(context, ownerId, content));

/**
 * Saves what a tab changed since `baseRevision`, the revision of the graph it last had. The changes are merged into the graph as it stands
 * (`workflow/graph-patch.ts`): a step changed in the same way from both sides is kept once, and one changed by somebody else meanwhile is
 * refused, named in the answer with the step as it is now. Everything else in the save is taken. `behind`: nothing was taken, load the graph.
 */
export const saveWorkflowPatch = authMutation
    .use(rateLimit("projects/update"))
    .input({
        baseRevision: v.number().check(isRevision, { message: "A revision must be a whole number", schema: { minimum: 0, type: "integer" } }),
        changes: vWorkflowPatch,
        projectId: v.string().max(MAX_LENGTH.id),
    })
    .output(vWorkflowPatchResult)
    .mutation(async ({ args: { baseRevision, changes, projectId }, ctx: context }) => {
        const result = await writeGraph(context, {
            callerId: context.user.userId,
            change: { baseRevision, kind: "patch", patch: changes },
            projectId: projectId as Id<"projects">,
        });

        context.log.event("workflow.save_workflow_patch", { projectId, refused: result.refused.length, revision: result.revision, status: result.status });

        // The steps as they stand, shown to the person as `getWorkflow` shows a graph. The save is already stored: a step whose pictures cannot be signed
        // is answered as it is stored, and the editor asks for a fresh address by file id.
        const current = result.refused.flatMap((refusal) => (refusal.current ? [refusal.current] : []));
        const { nodes } =
            current.length === 0
                ? { nodes: current }
                : await signedForDisplay(context, context.user.userId, { edges: [], nodes: current }).catch(() => {
                      context.log.event("workflow.refused_steps_unsigned", { projectId });

                      return { nodes: current };
                  });
        const shown = new Map(nodes.map((node) => [node.id, node] as const));

        return {
            ...result,
            refused: result.refused.map((refusal) => {
                return { ...refusal, current: shown.get(refusal.id) ?? null };
            }),
        };
    });

/**
 * The caller's workflows as something to start: what each takes and gives back. For a trigger's form, the public API and the CLI.
 * With `projectId`, that one alone.
 */
export const listStartableWorkflows = authQuery
    .input({
        cursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())),
        limit: v.optional(
            v.number().check((n) => Number.isSafeInteger(n) && n >= 1 && n <= 100, {
                message: "limit must be an integer between 1 and 100",
                schema: { maximum: 100, minimum: 1, type: "integer" },
            }),
        ),
        projectId: v.optional(v.id("projects")),
    })
    .output(
        v.object({
            continueCursor: v.union(v.string(), v.null()),
            isDone: v.boolean(),
            workflows: v.array(
                v.object({
                    description: v.union(v.string(), v.null()),
                    id: v.id("projects"),
                    inputs: v.optional(v.any()),
                    results: v.array(v.object({ name: v.string(), schema: v.optional(v.any()) })),
                    title: v.string(),
                    updatedAt: v.union(v.number(), v.null()),
                }),
            ),
        }),
    )
    .query(async ({ args: { cursor, limit = STARTABLE_WORKFLOWS_PAGE, projectId }, ctx: context }) => {
        const { continueCursor, isDone, page } = await context.db.projects.findMany({
            cursor: cursor ?? null,
            limit,
            orderBy: [{ updatedAt: "desc" }],
            where: { projectType: "workflow", userId: context.user.userId, ...(projectId && { _id: projectId as Id<"projects"> }) },
        });
        const workflows = page.map((project) => {
            const graph = runGraphOf((project.workflowContent ?? { edges: [], nodes: [] }) as RunGraph);
            const inputs = inputSchemaOf(graph);

            return {
                description: project.description ?? null,
                id: project._id as Id<"projects">,
                ...(inputs?.ok && { inputs: inputs.value }),
                results: resultNamesOf(graph).map(({ name, node }) => {
                    return { name, ...(node.data.schema !== undefined && { schema: node.data.schema }) };
                }),
                title: project.title,
                updatedAt: project.updatedAt ?? null,
            };
        });

        return { continueCursor: continueCursor || null, isDone, workflows };
    });

/** Checks the workflow and starts a run of it, which goes on without this call. Follow it with `getExecution` and `listNodeExecutions`. */
export const startWorkflow = authAction
    .use(rateLimit("workflow/execute"))
    .input({
        inputs: v.optional(v.record(v.string().max(MAX_LENGTH.short), vJsonValue)),
        /** Where the run was started from, for its history. A command line has only texts, so an API run reads them as the inputs' types. */
        origin: v.optional(v.union(v.literal("api"), v.literal("manual"))),
        projectId: v.id("projects"),
        variables: v.optional(v.record(v.string().max(MAX_LENGTH.document), v.string().max(MAX_LENGTH.document))),
    })
    .output(v.object({ executionId: v.string() }))
    .action(async ({ args: { inputs, origin = "manual", projectId, variables }, ctx: context }) => {
        assertJsonWithinLimit(inputs, "inputs");

        const { userId } = context.user;
        const executionId = await launchRun(context, {
            account: await resolveRunAccount(context, userId),
            coerceInputs: origin === "api",
            inputs,
            origin,
            projectId: projectId as Id<"projects">,
            userId,
            variables,
        });

        context.log.event("workflow.start", { origin });

        return { executionId };
    });

/** Starts a new run from one step of an ended one, keeping the results before it; with `output`, from the person's version of that result. */
export const repeatFromStep = authAction
    .use(rateLimit("workflow/execute"))
    .input({
        executionId: v.id("workflowExecutions"),
        nodeId: v.string().max(MAX_LENGTH.id),
        output: v.optional(vJsonValue),
    })
    .output(v.object({ executionId: v.string() }))
    .action(async ({ args: { executionId, nodeId, output }, ctx: context }) => {
        assertJsonWithinLimit(output, "output");

        const { userId } = context.user;

        return {
            executionId: await repeatRun(context, {
                account: await resolveRunAccount(context, userId),
                executionId: executionId as Id<"workflowExecutions">,
                nodeId,
                output,
                userId,
            }),
        };
    });

/** Answers a run's open question. Its owner alone, and only the first answer counts. */
export const answerQuestion = authMutation
    .use(rateLimit("projects/update"))
    .input({
        choice: v.optional(v.string().max(MAX_CHOICE_LENGTH)),
        executionId: v.id("workflowExecutions"),
        nodeId: v.string().max(MAX_LENGTH.id),
        text: v.optional(v.string().max(MAX_ANSWER_LENGTH)),
    })
    .output(v.null())
    .mutation(async ({ args: { choice, executionId, nodeId, text }, ctx: context }) => {
        if (await callerSessionNotOwn(context)) {
            throwForbidden("Only the workflow's owner can answer its question");
        }

        const { error, outcome } = await context.runMutation(internal.workflow.engine.answerStep, {
            answer: { choice, text },
            executionId: executionId as Id<"workflowExecutions">,
            nodeId,
            userId: context.user.userId,
        });

        switch (outcome) {
            case "closed": {
                throw new LunoraError("CONFLICT", "This question has already been answered, or its run has ended.");
            }
            case "invalid": {
                throw new LunoraError("BAD_REQUEST", error ?? "The answer does not fit the question.");
            }
            case "not_found": {
                throw new LunoraError("NOT_FOUND", "Question not found");
            }
            default: {
                return null;
            }
        }
    });

/** Stops a run: running steps finish and keep their results, and no other step starts. */
export const cancelExecution = authMutation
    .use(rateLimit("projects/update"))
    .input({ executionId: v.id("workflowExecutions") })
    .output(v.object({ cancelled: v.boolean() }))
    .mutation(async ({ args: { executionId }, ctx: context }) => {
        const cancelled = await context.runMutation(internal.workflow.engine.cancelRun, {
            executionId: executionId as Id<"workflowExecutions">,
            userId: context.user.userId,
        });

        if (cancelled === null) {
            throwNotFound("Execution");
        }

        return { cancelled };
    });

/** One run of the caller's, with the names of its steps. */
export const getExecution = authQuery
    .input({
        executionId: v.id("workflowExecutions"),
    })
    .query(async ({ args: { executionId }, ctx: context }) => {
        const execution = await context.db.get("workflowExecutions", executionId as Id<"workflowExecutions">);

        if (execution?.userId !== context.user.userId) {
            return null;
        }

        const { result, workflowSnapshot, ...run } = execution;
        const { nodes } = (workflowSnapshot ?? { nodes: [] }) as Pick<RunGraph, "nodes">;

        return {
            ...run,
            // What names the steps, in the graph's order: the graph itself can be far larger than its run.
            nodes: nodes.map(({ data, id, type }) => {
                return { id, label: typeof data.label === "string" ? data.label : "", type };
            }),
            result: await signOwnedUrlFieldsForDisplay(context, execution.userId, result),
        };
    });

/** The runs of one workflow, newest first, without their graphs and results. */
export const listExecutions = authQuery
    .input({
        paginationOpts: v.object({
            cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()),
            endCursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())),
            id: v.optional(v.number()),
            numItems: v.number().check((n) => Number.isSafeInteger(n) && n >= 1 && n <= 100, {
                message: "numItems must be an integer between 1 and 100",
                schema: { maximum: 100, minimum: 1, type: "integer" },
            }),
        }),
        projectId: v.id("projects"),
    })
    .output(paginatedDocsOf("workflowExecutions"))
    .query(async ({ args: { paginationOpts, projectId }, ctx: context }) => {
        const project = await context.db.projects.findFirst({ where: { _id: projectId as Id<"projects"> } });

        if (!project) {
            throwNotFound("Workflow");
        }

        if (project.userId !== context.user.userId) {
            throwForbidden("Cannot access another user's workflow executions");
        }

        const executions = await context.db
            .query("workflowExecutions")
            .withIndex("by_project", (q) => q.eq("projectId", projectId as Id<"projects">))
            .order("desc")
            .paginate(paginationOpts);

        return { ...executions, page: executions.page.map(({ result: _result, workflowSnapshot: _snapshot, ...run }) => run) };
    });

/** What the steps of one answer may hand out together. A result past it is read on its own (`getStepOutput`). */
const LISTED_OUTPUT_BYTES = 512 * 1024;

/** The steps of one run of the caller's. */
export const listNodeExecutions = authQuery
    .input({
        executionId: v.id("workflowExecutions"),
    })
    .query(async ({ args: { executionId }, ctx: context }) => {
        const execution = await context.db.get("workflowExecutions", executionId as Id<"workflowExecutions">);

        if (execution?.userId !== context.user.userId) {
            return [];
        }

        // A step row is written by the engine alone, so clients have no policy on the table: the run's owner was checked above.
        const steps = await stepsOf(systemDb(context) as Pick<QueryCtx, "db">["db"], execution._id);

        let bytes = 0;

        // Outputs are persisted with storage references; sign them for display. The claim is the worker's.
        return await Promise.all(
            steps.map(async ({ claimId: _claimId, output, ...step }) => {
                bytes += output === undefined ? 0 : bytesOf(output);

                return bytes > LISTED_OUTPUT_BYTES && output !== undefined
                    ? { ...step, output: undefined, outputOmitted: true }
                    : { ...step, output: await signOwnedUrlFieldsForDisplay(context, execution.userId, output) };
            }),
        );
    });

/** The whole result of one step, for one `listNodeExecutions` left out. */
export const getStepOutput = authQuery
    .input({ executionId: v.id("workflowExecutions"), nodeId: v.string().max(MAX_LENGTH.id) })
    .query(async ({ args: { executionId, nodeId }, ctx: context }) => {
        const execution = await context.db.get("workflowExecutions", executionId as Id<"workflowExecutions">);

        if (execution?.userId !== context.user.userId) {
            return null;
        }

        // The run's owner was checked above, as in `listNodeExecutions`.
        const steps = await stepsOf(systemDb(context) as Pick<QueryCtx, "db">["db"], execution._id);

        return { output: await signOwnedUrlFieldsForDisplay(context, execution.userId, steps.find((step) => step.nodeId === nodeId)?.output) };
    });
