/**
 * Project operations.
 * Migrated from `@neore/backend-agent` component.
 */
import { eraseProjectChoicesOf } from "../projects/tool-choice-erase";
import { LunoraError, v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import { internal } from "../_generated/internal";
import { internalMutation, type MutationCtx, type QueryCtx } from "../_generated/server";
import { query } from "../lib/crpc";
import { getAuthUserIdentity } from "../auth";
import { getMemberByOrganizationAndUser } from "../auth/lib/better-auth-queries";
import { patchRow, withoutUndefined } from "../lib/patch";
import { assert } from "../lib/error-helpers";
import { paginationOptionsValidator, MAX_LENGTH } from "../lib/validators";
import {
    type ProjectDoc as ProjectDocument,
    vPaginationResult,
    vProjectCreateFields,
    vProjectPatchFields,
    vProjectDoc as vProjectDocument,
    vThreadDoc as vThreadDocument,
} from "./validators";
import { admitOrganization } from "../lib/rls/scope";
import { withoutRevs } from "../workflow/graph-patch";
import { withNormalizedGroups } from "../workflow/group-shape";
import { countedWorkflowFileIds } from "../workflow/images";
import { changeRefcount } from "./files";
import { listThreadItem } from "./threads";
import { markProjectNotesErasing } from "../project-notes/gdpr";
import { eraseProjectRepositories, eraseProjectRuleFiles, markProjectRuleFilesErasing } from "../projects/gdpr";
import { mayEditProject } from "../projects/edit-access";
import { forViewer } from "../projects/machine-location";
import type { ProjectSubAgentRoles, SubAgentRoleName } from "../sub-agents/roles";
/**
 * A workflow keeps its images and reference media as chat-file references
 * (`imageFileId`, a file node's `fileId`), and a chat file nothing counts is
 * deleted by the unused-file sweep. So every write of `workflowContent` retains
 * the owner-granted files it adds and releases the ones it drops — as message
 * `fileIds` do.
 */
export const recountWorkflowImages = async (ctx: MutationCtx, ownerId: string | undefined, previousContent: unknown, nextContent: unknown): Promise<void> => {
    if (!ownerId) {
        return;
    }

    const { next, previous } = await countedWorkflowFileIds(ctx.db, ownerId, previousContent, nextContent);

    await changeRefcount(ctx, previous, next);
};

/**
 * What writing `nextContent` over `previousContent` does to the files the workflow counts: those it newly names, and those it no longer
 * names. A save counts the first before it writes and releases the second after (`workflow/write-graph.ts`), so a failure between the two
 * can leave a file counted too long, never a file in use uncounted.
 */
export const workflowImageChanges = async (
    ctx: MutationCtx,
    ownerId: string,
    previousContent: unknown,
    nextContent: unknown,
): Promise<{ added: Id<"chatFiles">[]; released: Id<"chatFiles">[] }> => {
    const { next, previous } = await countedWorkflowFileIds(ctx.db, ownerId, previousContent, nextContent);
    const before = new Set(previous);
    const after = new Set(next);

    return { added: [...after.difference(before)], released: [...before.difference(after)] };
};

export const publicProject = (project: Doc<"projects">): ProjectDocument =>
    // Safe cast: optional fields are never null at runtime (only undefined).
    // The column builders generate null|T types in TypeScript only.
    project as unknown as ProjectDocument;

/**
 * Writes a project's sub-agent role overrides and the roles whose instructions a sign-in not the owner's own wrote; the caller checked
 * it may (`projects/functions.ts:setProjectSubAgentRole`).
 */
export const writeProjectSubAgentRoles = async (
    db: MutationCtx["db"],
    project: Doc<"projects">,
    { byOthers, roles }: { byOthers: SubAgentRoleName[]; roles: ProjectSubAgentRoles },
    now: number,
): Promise<void> => {
    await patchRow(db, "projects", project, { subAgentRoles: roles, subAgentRolesByOthers: byOthers.length > 0 ? byOthers : undefined, updatedAt: now });
};

export const getProject = query
    .input({ projectId: v.id("projects") })
    .output(v.from(v.union(vProjectDocument, v.null())))
    .query(async ({ args, ctx }) => {
        const identity = await getAuthUserIdentity(ctx);

        if (!identity) {
            return null;
        }

        const project = await ctx.db.projects.findFirst({ where: { _id: args.projectId } });

        if (!project) {
            return null;
        }

        // Owner only. A PUBLIC gallery project is served by `workflow_gallery.*`,
        // which projects it; this returned the whole row (context, org id, raw
        // storage refs) to any caller holding its id.
        if (project.userId !== identity.userId) {
            return null;
        }

        return publicProject(project);
    });

/** The project list read, shared by the public query and the owner's wrapper in `projects/functions.ts`. */
export const listProjectsHandler = async (
    ctx: QueryCtx,
    args: {
        organizationId?: string;
        paginationOpts?: { cursor: string | null; endCursor?: string | null; id?: number; numItems: number };
        userId?: string;
    },
) => {
    const identity = await getAuthUserIdentity(ctx);

    if (!identity) {
        return { continueCursor: "" as string, isDone: true, page: [] };
    }

    if (!args.userId && !args.organizationId) {
        return {
            continueCursor: "" as string,
            isDone: true,
            page: [],
        };
    }

    // Users can only list their own projects, or those of an organization they
    // are a MEMBER of. The org branch below reads `by_organization` with no owner
    // filter, so without the membership check any caller naming an org id read
    // its full project rows (context, workflow content, share tokens).
    if (args.userId && args.userId !== identity.userId) {
        return { continueCursor: "" as string, isDone: true, page: [] };
    }

    if (!args.userId && args.organizationId) {
        if (!(await getMemberByOrganizationAndUser(ctx, args.organizationId, identity.userId))) {
            return { continueCursor: "" as string, isDone: true, page: [] };
        }

        // A proven membership: other members' projects of that org pass row-level security.
        admitOrganization(ctx, args.organizationId);
    }

    // `projects` is `.global()` (D1): no legacy reader, so the ORM facade.
    // The order mirrors the old descending index walk — `by_user_and_pinned`
    // is (userId, pinnedAt, _creationTime), `by_organization` is
    // (organizationId, _creationTime).
    const paginationOptions = args.paginationOpts ?? { cursor: null, numItems: 100 };
    const projects = args.userId
        ? await ctx.db.projects.findMany({
              cursor: paginationOptions.cursor,
              limit: paginationOptions.numItems,
              orderBy: [{ pinnedAt: "desc" }, { _creationTime: "desc" }],
              where: { userId: args.userId },
          })
        : await ctx.db.projects.findMany({
              cursor: paginationOptions.cursor,
              limit: paginationOptions.numItems,
              orderBy: [{ _creationTime: "desc" }],
              where: { organizationId: args.organizationId as string },
          });

    return {
        continueCursor: projects.continueCursor,
        isDone: projects.isDone,
        page: (projects.page as unknown as Doc<"projects">[]).map((item) => publicProject(forViewer(item, identity.userId))),
    };
};

export const listProjects = query
    .input({
        organizationId: v.optional(v.string().max(MAX_LENGTH.id)),
        paginationOpts: v.optional(paginationOptionsValidator),
        userId: v.optional(v.string().max(MAX_LENGTH.id)),
    })
    .output(v.from(vPaginationResult(vProjectDocument)))
    .query(async ({ args, ctx }) => await listProjectsHandler(ctx, args));

export const listPinnedProjectsHandler = async (ctx: QueryCtx, args: { organizationId?: string; userId?: string }) => {
    const identity = await getAuthUserIdentity(ctx);

    if (!identity) {
        return [];
    }

    if (args.userId && args.userId !== identity.userId) {
        return [];
    }

    if (args.userId) {
        const { page: projects } = await ctx.db.projects.findMany({
            limit: 200,
            orderBy: [{ pinnedAt: "asc" }, { _creationTime: "asc" }],
            where: { pinnedAt: { gte: 0 }, userId: args.userId },
        });
        const pinned = projects.filter((p) => p.pinnedAt !== undefined).toSorted((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0));

        return pinned.map((item) => publicProject(forViewer(item, identity.userId)));
    }

    // Membership, not just an org id: see `listProjects`.
    if (args.organizationId && (await getMemberByOrganizationAndUser(ctx, args.organizationId, identity.userId))) {
        admitOrganization(ctx, args.organizationId);

        // Pinned in the read itself: taking the first 200 projects and keeping the pinned ones would miss a pin on any later one.
        const { page: pinnedProjects } = await ctx.db.projects.findMany({
            limit: 200,
            orderBy: [{ pinnedAt: "asc" }, { _creationTime: "asc" }],
            where: { organizationId: args.organizationId, pinnedAt: { gte: 0 } },
        });
        const pinned = pinnedProjects.toSorted((a, b) => (b.pinnedAt ?? 0) - (a.pinnedAt ?? 0));

        return pinned.map((item) => publicProject(forViewer(item, identity.userId)));
    }

    return [];
};

export const listPinnedProjects = query
    .input({
        organizationId: v.optional(v.string().max(MAX_LENGTH.id)),
        userId: v.optional(v.string().max(MAX_LENGTH.id)),
    })
    .output(v.from(v.array(vProjectDocument)))
    .query(async ({ args, ctx }) => await listPinnedProjectsHandler(ctx, args));

export const createProject = internalMutation
    // `ruleFilesByOthersAt`: the `context` it starts with came from a sign-in not the owner's own (`projects.functions.createProject`).
    .input({ ...vProjectCreateFields, ruleFilesByOthersAt: v.optional(v.number()) })
    .output(v.from(vProjectDocument))
    .mutation(async ({ args, ctx }) => {
        const insertedId = await ctx.db.insert("projects", {
            ...args,
            createdAt: ctx.now,
            // A graph made here starts with no `rev`s: a copy or an import carries those of the graph it came from (`workflow/graph-patch.ts`).
            ...(args.workflowContent && { workflowContent: withoutRevs(withNormalizedGroups(args.workflowContent)) }),
        });
        const projectId = insertedId as Id<"projects">;

        await recountWorkflowImages(ctx, args.userId, undefined, args.workflowContent);

        const project = await ctx.db.projects.findFirst({ where: { _id: projectId } });

        assert(project, `Project ${projectId} not found`);

        return publicProject(project);
    });

export const projectFieldsSupportingPatch = [
    "title" as const,
    "description" as const,
    "context" as const,
    "color" as const,
    "icon" as const,
    "defaultModel" as const,
    "defaultReasoningEffort" as const,
    "defaultEnabledFeatures" as const,
    "organizationId" as const,
    "projectType" as const,
    "isPublic" as const,
    "publicAccessToken" as const,
    "galleryCategory" as const,
    "galleryTags" as const,
    "galleryFeatured" as const,
    "galleryForkCount" as const,
    "galleryViewCount" as const,
    "galleryPublishedAt" as const,
    "forkedFromId" as const,
] as const;

export type ProjectFieldsSupportingPatch = (typeof projectFieldsSupportingPatch)[number];

export const updateProject = internalMutation
    .input({
        /** The patch's `context` came from a sign-in not the owner's own: the project reads as another's from now on (`ruleFilesByOthersAt`). */
        contextByOthers: v.optional(v.boolean()),
        patch: v.object({ ...vProjectPatchFields }),
        projectId: v.id("projects"),
        /**
         * When set, the user the change is made for: refused (NOT_FOUND) unless they still own the project in this
         * transaction, so a change checked in an earlier one cannot land after the project changed hands.
         */
        settingsEditorId: v.optional(v.string()),
    })
    .output(v.from(vProjectDocument))
    .mutation(async ({ args, ctx }) => {
        const project = await ctx.db.projects.findFirst({ consistency: "primary", where: { _id: args.projectId } });

        assert(project, `Project ${args.projectId} not found`);

        if (args.settingsEditorId !== undefined && !mayEditProject(project, args.settingsEditorId)) {
            throw new LunoraError("NOT_FOUND", "Project not found");
        }

        // Absent keys stay as they are; an empty colour or icon is the client's
        // way of saying "remove it", which `patchRow` does for an `undefined`.
        const changes: Record<string, unknown> = {
            ...withoutUndefined(args.patch),
            updatedAt: ctx.now,
            ...(args.contextByOthers === true &&
                args.patch.context !== undefined &&
                project.ruleFilesByOthersAt === undefined && { ruleFilesByOthersAt: ctx.now }),
        };

        for (const key of ["color", "icon"] as const) {
            if (args.patch[key] === "") {
                changes[key] = undefined;
            }
        }

        const changesOrganization =
            args.patch.organizationId !== undefined && (args.patch.organizationId || undefined) !== (project.organizationId || undefined);

        // A project that changes organization leaves its personal runner behind: on the row it would show to the organization's
        // members, and it would come back if the project moved back. An organization's default lives on each starter's settings.
        // Always, not only when the row read had a runner: one recorded since that read is emptied by this patch, and one recorded
        // after it is refused (`setProjectRunnerDefault` writes only while the organization is the one it read). `projectRunnerOf`
        // reads an empty id as none. The settings entries of the space it leaves stay on each person's own shard;
        // `organizationChangedAt` retires them.
        if (changesOrganization) {
            await patchRow(ctx.db, "projects", project, {
                ...changes,
                // The owner's worktree option is theirs alone, as the runner is: it neither shows to the members nor comes back with the project.
                hostWorktrees: false,
                organizationChangedAt: ctx.now,
                // The level was set for the members of the organization it leaves.
                ruleFileOrgAccess: "none",
                runnerAgentKey: "",
                runnerDeviceId: "",
                runnerFolderId: "",
            });
            await ctx.scheduler.runAfter(0, internal.content_proposals.jobs.voidItemProposals, { before: ctx.now, itemId: project._id, kind: "ruleFile" });
        } else {
            await patchRow(ctx.db, "projects", project, changes);
        }

        const updatedProject = await ctx.db.projects.findFirst({ where: { _id: args.projectId } });

        assert(updatedProject, `Project ${args.projectId} not found`);

        return publicProject(updatedProject);
    });

export const deleteProject = internalMutation
    .input({
        moveThreadsToProjectId: v.optional(v.id("projects")),
        projectId: v.id("projects"),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const project = await ctx.db.projects.findFirst({ where: { _id: args.projectId } });

        assert(project, `Project ${args.projectId} not found`);

        if (args.moveThreadsToProjectId) {
            const targetProject = await ctx.db.projects.findFirst({ where: { _id: args.moveThreadsToProjectId } });

            assert(targetProject, `Target project ${args.moveThreadsToProjectId} not found`);
        }

        const projectThreads = await ctx.db
            .query("threads")
            .withIndex("by_projectId", (q) => q.eq("projectId", args.projectId))
            .collect();

        for (const thread of projectThreads) {
            await patchRow(ctx.db, "threads", thread, {
                projectId: args.moveThreadsToProjectId,
                updatedAt: ctx.now,
            });
        }

        // Its repositories go last before the row, so a check or thread move that fails above leaves them in place. The
        // delete's marker stays until the caller is done (`projects/functions.ts#deleteProject`).
        await eraseProjectRepositories(ctx, args.projectId, { keepMarker: true });
        // Its rule files only once the row is gone: a `.global()` write does not roll back, so a delete that failed in
        // between would leave a live project without its instructions. Marked first, so a sweep finishes an erase that
        // fails after the row went (`sweepUnfinishedRuleFileErasures`). Nothing reads them without the project.
        await markProjectRuleFilesErasing(ctx, args.projectId);
        // Its team notes the same way: their state row is marked before the row goes, so a write refuses meanwhile and a sweep finishes
        // an erase that fails after it (`project-notes/gdpr.ts`); the erase itself is queued, as a project may hold up to 180 rows.
        const hadNotes = await markProjectNotesErasing(ctx, args.projectId);

        await ctx.db.delete("projects", args.projectId);
        await eraseProjectRuleFiles(ctx, args.projectId);
        // Its suggestions and its history rows, queued like the notes: each is a page a call.
        await ctx.scheduler.runAfter(0, internal.content_proposals.jobs.eraseProposalsOfProject, { projectId: args.projectId });
        await ctx.scheduler.runAfter(0, internal.sharing_history.gdpr.eraseSharingEventsOfProject, { projectId: args.projectId });
        // Its workflow runs and steps, versions and presence rows: a run still going is stopped first, and each page is a call of its own.
        await ctx.scheduler.runAfter(0, internal.workflow.gdpr.eraseDeletedProjectWorkflowRows, { projectId: args.projectId });

        // The owner's own choices of servers and skills for it (`projects/tool-choice.ts`, `projects/skill-choice.ts`); another member's entry is inert once the project is gone, and a task that still names the project runs with no external server.
        if (project.userId) {
            await eraseProjectChoicesOf(ctx, project.userId, args.projectId);
        }

        if (hadNotes) {
            await ctx.scheduler.runAfter(0, internal.project_notes.gdpr.eraseProjectNotes, { projectId: args.projectId });
        }

        await recountWorkflowImages(ctx, project.userId, project.workflowContent, undefined);

        return null;
    });

export const pinProject = internalMutation
    .input({ projectId: v.id("projects") })
    .output(v.from(vProjectDocument))
    .mutation(async ({ args, ctx }) => {
        const project = await ctx.db.projects.findFirst({ where: { _id: args.projectId } });

        assert(project, `Project ${args.projectId} not found`);
        await ctx.db.patch("projects", args.projectId, {
            pinnedAt: ctx.now,
            updatedAt: ctx.now,
        });
        const updatedProject = (await ctx.db.projects.findFirst({ where: { _id: args.projectId } }))!;

        return publicProject(updatedProject);
    });

export const unpinProject = internalMutation
    .input({ projectId: v.id("projects") })
    .output(v.from(vProjectDocument))
    .mutation(async ({ args, ctx }) => {
        const project = await ctx.db.projects.findFirst({ where: { _id: args.projectId } });

        assert(project, `Project ${args.projectId} not found`);
        await patchRow(ctx.db, "projects", project, {
            pinnedAt: undefined,
            updatedAt: ctx.now,
        });

        const updatedProject = (await ctx.db.projects.findFirst({ where: { _id: args.projectId } }))!;

        return publicProject(updatedProject);
    });

export const updateProjectOrder = internalMutation
    .input({
        projectOrders: v.array(
            v.object({
                order: v.number(),
                projectId: v.id("projects"),
            }),
        ),
    })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const updatePromises = args.projectOrders.map(({ order, projectId }) =>
            ctx.db.patch("projects", projectId, {
                order,
                updatedAt: ctx.now,
            }),
        );

        await Promise.all(updatePromises);

        return null;
    });

export const listThreadsByProject = query
    .input({
        paginationOpts: v.optional(paginationOptionsValidator),
        projectId: v.id("projects"),
    })
    .output(v.from(vPaginationResult(vThreadDocument)))
    .query(async ({ args, ctx }) => {
        const identity = await getAuthUserIdentity(ctx);

        if (!identity) {
            return { continueCursor: "", isDone: true, page: [], pageStatus: null, splitCursor: null };
        }

        const project = await ctx.db.projects.findFirst({ where: { _id: args.projectId } });

        if (!project || project.userId !== identity.userId) {
            return { continueCursor: "", isDone: true, page: [], pageStatus: null, splitCursor: null };
        }

        // `by_projectId`, newest first, on the ORM facade. (Behind row-level
        // security the legacy `paginate` read the project's whole index range
        // until `@lunora/server@alpha.145`, anolilab/lunora#822.)
        const paginationOptions = args.paginationOpts ?? { cursor: null, numItems: 100 };
        const threads = await ctx.db.threads.findMany({
            cursor: paginationOptions.cursor,
            limit: paginationOptions.numItems,
            orderBy: [{ projectId: "desc" }, { _creationTime: "desc" }],
            where: { projectId: args.projectId },
        });

        return {
            continueCursor: threads.continueCursor,
            isDone: threads.isDone,
            page: threads.page.map((item) => listThreadItem(item as unknown as Doc<"threads">)),
        };
    });

/**
 * Count one view of a public gallery project. Moved here from
 * `workflow/gallery.ts` because this module owns `projects`; nothing calls it
 * yet.
 */
export const incrementViewCount = internalMutation
    .input({
        projectId: v.id("projects"),
    })
    .mutation(async ({ args: { projectId }, ctx: context }) => {
        const project = await context.db.projects.findFirst({ where: { _id: projectId } });

        if (project && project.isPublic) {
            await context.db.patch("projects", projectId, {
                galleryViewCount: (project.galleryViewCount ?? 0) + 1,
            });
        }
    });
