import type { Infer } from "lunorash/server";
import { signOwnedUrlFieldsForDisplay } from "../lib/stored-url-fields";
import { withoutRevs } from "./graph-patch";
import { signWorkflowImages } from "./images";
import { LunoraError } from "lunorash/server";
// ── Internal Mutations ───────────────────────────────────────────────────────
import { v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Doc, Id } from "../_generated/dataModel";
import { internalQuery } from "../_generated/server";
import type { QueryCtx } from "../_generated/server";
import { callOnShard } from "../lib/cross-shard";
import { isAccountClosed } from "../organization-security/access-rows";
import { authMutation, publicAction, publicQuery, rateLimit } from "../lib/crpc";
import { rateLimitGuard, shareLinkBucket } from "../lib/rate-limiter";
import { throwForbidden, throwNotFound } from "../lib/error-helpers";
import { MAX_LENGTH } from "../lib/validators";
// Generate a unique share token
const generateToken = (): string => crypto.randomUUID();

// ── Public Gallery Queries ───────────────────────────────────────────────────

/** Starts a cursor that is past every workflow with a count above zero (the database's own cursors start with `~`). */
const REST_OF_GALLERY = "0:";

type Order = Record<string, "asc" | "desc">[];
type Category = "audio" | "automation" | "image" | "text" | "video";
type Projects = QueryCtx["db"]["projects"];
type Where = NonNullable<NonNullable<Parameters<Projects["findMany"]>[0]>["where"]>;

interface GalleryRead {
    category?: Category;
    cursor: string | null;
    pageSize: number;
    sort: "most-forked" | "popular" | "recent";
}

/** Newest first, ties newest first too: the indexes `by_public` and `by_public_category` then serve it read backwards, with no sort. */
const RECENT_FIRST: Order = [{ galleryPublishedAt: "desc" }, { _creationTime: "desc" }, { _id: "desc" }];

/**
 * One page of the published workflows, sorted by the database. Rows that tie on a count keep the order the old index walks gave them
 * (by `_creationTime` within a category, by `galleryPublishedAt` then `_creationTime` in the whole gallery); `_id` makes it total.
 * A count that is not set counts as zero: the rows above zero come first by their count and the rest follow in tie order, where the
 * database alone would put the unset ones after every row whose count is zero.
 */
const readGalleryPage = async (projects: Projects, { category, cursor, pageSize, sort }: GalleryRead) => {
    const where = category === undefined ? { isPublic: true, projectType: "workflow" } : { galleryCategory: category, isPublic: true, projectType: "workflow" };
    const read = async (clause: Where, orderBy: Order, after: string | null, size: number) =>
        await projects.findMany({ cursor: after, limit: size, orderBy: orderBy as never, where: { ...where, ...clause } as never });

    if (sort === "recent") {
        const result = await read({}, RECENT_FIRST, cursor, pageSize);

        return { nextCursor: result.continueCursor, rows: result.page };
    }

    const ties: Order =
        category === undefined ? [{ galleryPublishedAt: "asc" }, { _creationTime: "asc" }, { _id: "asc" }] : [{ _creationTime: "asc" }, { _id: "asc" }];
    const field = sort === "popular" ? "galleryViewCount" : "galleryForkCount";
    const inRest = cursor?.startsWith(REST_OF_GALLERY) === true;
    const after = (inRest ? cursor.slice(REST_OF_GALLERY.length) : cursor) || null;
    const counted = inRest ? undefined : await read({ [field]: { gt: 0 } }, [{ [field]: "desc" }, ...ties], after, pageSize);

    if (counted && !counted.isDone) {
        return { nextCursor: counted.continueCursor, rows: counted.page };
    }

    const rest = await read(
        { OR: [{ [field]: { isNull: true } }, { [field]: { lte: 0 } }] },
        ties,
        inRest ? after : null,
        pageSize - (counted?.page.length ?? 0),
    );

    return {
        nextCursor: rest.isDone ? null : `${REST_OF_GALLERY}${rest.continueCursor ?? ""}`,
        rows: [...(counted?.page ?? []), ...rest.page],
    };
};

/**
 * Browse the community gallery - publicly accessible, no auth required.
 *
 * All three public gallery reads return an explicit projection: no owner id, no
 * org id, no project context, no fork lineage (which could name a private
 * project). Only presentation fields and, for a shared workflow, its content.
 */
const vBrowseGalleryOutput = v.object({ nextCursor: v.union(v.string(), v.null()), page: v.array(v.any()) });

export const browseGallery = publicQuery
    .input({
        category: v.optional(v.union(v.literal("image"), v.literal("text"), v.literal("video"), v.literal("audio"), v.literal("automation"))),
        cursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())),
        limit: v.optional(v.number()),
        sort: v.optional(v.union(v.literal("recent"), v.literal("popular"), v.literal("most-forked"))),
    })
    .output(v.from(vBrowseGalleryOutput))
    .query(async ({ args: { category, cursor, limit = 20, sort = "recent" }, ctx: context }): Promise<Infer<typeof vBrowseGalleryOutput>> => {
        // Public and unauthenticated: the page size is the caller's, so clamp it.
        const pageSize = Math.min(50, Math.max(1, Math.trunc(limit) || 20));
        let result: Awaited<ReturnType<typeof readGalleryPage>>;

        try {
            result = await readGalleryPage(context.db.projects, { category, cursor: cursor ?? null, pageSize, sort });
        } catch (error) {
            // A cursor this query did not hand out (an old one was a row id): the end of the list, never an error.
            if ((error as { code?: string }).code === "INVALID_CURSOR") {
                return { nextCursor: null, page: [] };
            }

            throw error;
        }

        const { nextCursor, rows } = result;

        return {
            nextCursor,
            page: rows.map((p) => {
                return {
                    _id: p._id,
                    color: p.color,
                    description: p.description,
                    edgeCount: p.workflowContent?.edges?.length ?? 0,
                    galleryCategory: p.galleryCategory,
                    galleryFeatured: p.galleryFeatured ?? false,
                    galleryForkCount: p.galleryForkCount ?? 0,
                    galleryPublishedAt: p.galleryPublishedAt,
                    galleryTags: p.galleryTags ?? [],
                    galleryViewCount: p.galleryViewCount ?? 0,
                    icon: p.icon,
                    nodeCount: p.workflowContent?.nodes?.length ?? 0,
                    title: p.title,
                };
            }),
        };
    });

type ProjectRow = Doc<"projects">;

const isPublished = (project: ProjectRow | null): project is ProjectRow => project?.isPublic === true && project.projectType === "workflow";

/** Whose shard a published workflow is read on; `null` for anything that is not a published workflow. The one gate of every public read. */
const publishedOwnerOf = (project: ProjectRow | null): string | null => (isPublished(project) ? (project.userId ?? null) : null);

/** What a public read of a published workflow shows: presentation fields and the graph, with no owner id and no fork lineage. */
const publishedWorkflowView = async (context: QueryCtx, project: ProjectRow | null) => {
    // The workflow of a suspended or closed account is not shown, by id or by token (the gallery list cannot ask each author's shard, so
    // its card still opens to "not found").
    if (!isPublished(project) || (project.userId !== undefined && (await isAccountClosed(context, project.userId)))) {
        return null;
    }

    return {
        _id: project._id,
        color: project.color,
        description: project.description,
        galleryCategory: project.galleryCategory,
        galleryFeatured: project.galleryFeatured ?? false,
        galleryForkCount: project.galleryForkCount ?? 0,
        galleryPublishedAt: project.galleryPublishedAt,
        galleryTags: project.galleryTags ?? [],
        galleryViewCount: project.galleryViewCount ?? 0,
        icon: project.icon,
        title: project.title,
        // The shared view: storage references in node data get fresh signed
        // URLs — only for storage the AUTHOR owns. The viewer is anonymous,
        // and the graph is the author's to fill with any string.
        workflowContent: await signWorkflowImages(
            context,
            project.userId,
            await signOwnedUrlFieldsForDisplay(context, project.userId, project.workflowContent && withoutRevs(project.workflowContent)),
        ),
    };
};

/**
 * Get a public workflow by its share token - no auth required.
 */
export const getPublicWorkflow = publicAction
    .input({
        publicAccessToken: v.sensitive(v.string().max(MAX_LENGTH.short)),
    })
    .use(rateLimit("share/view"))
    .action(async ({ args: { publicAccessToken }, ctx: context }) => {
        // `projects` is `.global()`, but the storage its graph names is signed
        // against the AUTHOR's vault, on the author's shard — which an anonymous
        // caller is never admitted to. So the read runs there, as the system;
        // `readPublicWorkflow` re-checks the token itself.
        const ownerId = await context.runQuery(internal.workflow.gallery.getPublicWorkflowOwner, { publicAccessToken });

        if (!ownerId) {
            return null;
        }

        // Per-link bucket, now that the token is known to be a live link: a rate-limit row
        // is written only for a real share (see `shareLinkBucket`).
        await rateLimitGuard({
            ...context,
            identifier: await shareLinkBucket(publicAccessToken),
            rateLimitKey: "share/view",
            user: null,
        } as never);

        const workflow = await callOnShard(internal.workflow.gallery.readPublicWorkflow, { publicAccessToken }, { shardKey: ownerId });

        context.log.event("workflow.get_public_workflow", { found: workflow !== null });

        return workflow;
    });

export const getPublicWorkflowOwner = internalQuery
    .input({ publicAccessToken: v.sensitive(v.string()) })
    .output(v.union(v.string(), v.null()))
    .query(async ({ args: { publicAccessToken }, ctx }) => {
        const project = await ctx.db.projects.findFirst({ orderBy: [{ _creationTime: "asc" }], where: { publicAccessToken } });

        return publishedOwnerOf(project);
    });

/** `getPublicWorkflow`'s read, on the author's shard. */
export const readPublicWorkflow = internalQuery
    .input({
        publicAccessToken: v.sensitive(v.string()),
    })
    .query(async ({ args: { publicAccessToken }, ctx: context }) => {
        const project = await context.db.projects.findFirst({ orderBy: [{ _creationTime: "asc" }], where: { publicAccessToken } });

        return await publishedWorkflowView(context, project);
    });

/**
 * Get a published workflow by its id - no auth required. The gallery names a card by its id, which it already shows, so no share
 * token is handed out in a list and the address survives an unpublish and a new publish. Shows exactly what `getPublicWorkflow` shows.
 */
export const getPublishedWorkflow = publicAction
    .input({
        workflowId: v.string().max(MAX_LENGTH.id),
    })
    .use(rateLimit("share/view"))
    .action(async ({ args: { workflowId }, ctx: context }) => {
        const ownerId = await context.runQuery(internal.workflow.gallery.getPublishedWorkflowOwner, { workflowId });

        if (!ownerId) {
            return null;
        }

        await rateLimitGuard({
            ...context,
            identifier: await shareLinkBucket(workflowId),
            rateLimitKey: "share/view",
            user: null,
        } as never);

        const workflow = await callOnShard(internal.workflow.gallery.readPublishedWorkflow, { workflowId }, { shardKey: ownerId });

        context.log.event("workflow.get_published_workflow", { found: workflow !== null });

        return workflow;
    });

export const getPublishedWorkflowOwner = internalQuery
    .input({ workflowId: v.string() })
    .output(v.union(v.string(), v.null()))
    .query(async ({ args: { workflowId }, ctx }) => publishedOwnerOf(await ctx.db.projects.findFirst({ where: { _id: workflowId as Id<"projects"> } })));

/** `getPublishedWorkflow`'s read, on the author's shard. */
export const readPublishedWorkflow = internalQuery.input({ workflowId: v.string() }).query(async ({ args: { workflowId }, ctx: context }) => {
    const project = await context.db.projects.findFirst({ where: { _id: workflowId as Id<"projects"> } });

    return await publishedWorkflowView(context, project);
});

/**
 * Get featured workflows for the gallery homepage.
 */
// Gallery card projection of a `projects` row. Narrower than `browseGallery`'s:
// it omits `galleryFeatured` (always true here) and `edgeCount`.
export const getFeaturedWorkflows = publicQuery
    .output(
        v.array(
            v.object({
                _id: v.id("projects"),
                color: v.optional(v.string()),
                description: v.optional(v.string()),
                galleryCategory: v.optional(v.union(v.literal("image"), v.literal("text"), v.literal("video"), v.literal("audio"), v.literal("automation"))),
                galleryForkCount: v.number(),
                galleryPublishedAt: v.optional(v.number()),
                galleryTags: v.array(v.string()),
                galleryViewCount: v.number(),
                icon: v.optional(v.string()),
                nodeCount: v.number(),
                title: v.string(),
            }),
        ),
    )
    .query(async ({ ctx: context }) => {
        const { page: results } = await context.db.projects.findMany({
            limit: 10,
            orderBy: [{ _creationTime: "asc" }],
            where: { galleryFeatured: true, isPublic: true, projectType: "workflow" },
        });

        return results.map((p) => {
            return {
                _id: p._id,
                color: p.color,
                description: p.description,
                galleryCategory: p.galleryCategory,
                galleryForkCount: p.galleryForkCount ?? 0,
                galleryPublishedAt: p.galleryPublishedAt,
                galleryTags: p.galleryTags ?? [],
                galleryViewCount: p.galleryViewCount ?? 0,
                icon: p.icon,
                nodeCount: p.workflowContent?.nodes?.length ?? 0,
                title: p.title,
            };
        });
    });

// ── Authenticated Mutations ──────────────────────────────────────────────────

/**
 * Publish a workflow to the community gallery.
 */
export const publishWorkflow = authMutation
    .use(rateLimit("projects/update"))
    .input({
        category: v.union(v.literal("image"), v.literal("text"), v.literal("video"), v.literal("audio"), v.literal("automation")),
        projectId: v.id("projects"),
        tags: v.optional(v.array(v.string().max(MAX_LENGTH.short))),
    })
    .output(v.object({ publicAccessToken: v.string() }))
    .mutation(async ({ args: { category, projectId, tags }, ctx: context }) => {
        const { userId } = context.user;

        const project = await context.db.projects.findFirst({ where: { _id: projectId as Id<"projects"> } });

        if (!project) {
            throwNotFound("Workflow");
        }

        if (project.userId !== userId) {
            throwForbidden("Cannot publish another user's workflow");
        }

        if (project.projectType !== "workflow") {
            throw new LunoraError("BAD_REQUEST", "Project is not a workflow");
        }

        if (project.isPublic) {
            throw new LunoraError("BAD_REQUEST", "Workflow is already published");
        }

        // Require at least one node to publish
        const content = project.workflowContent;

        if (!content?.nodes?.length) {
            throw new LunoraError("BAD_REQUEST", "Cannot publish an empty workflow");
        }

        const publicAccessToken = generateToken();

        await context.runMutation(internal.agent.projects.updateProject, {
            patch: {
                galleryCategory: category,
                galleryForkCount: 0,
                galleryPublishedAt: context.now,
                galleryTags: tags ?? [],
                galleryViewCount: 0,
                isPublic: true,
                publicAccessToken,
            },
            projectId: projectId as Id<"projects">,
        });

        context.log.event("workflow.publish_workflow", { category, hasTags: tags !== undefined });

        return { publicAccessToken };
    });

/**
 * Unpublish a workflow from the community gallery.
 */
export const unpublishWorkflow = authMutation
    .use(rateLimit("projects/update"))
    .input({
        projectId: v.id("projects"),
    })
    .output(v.object({ success: v.boolean() }))
    .mutation(async ({ args: { projectId }, ctx: context }) => {
        const { userId } = context.user;

        const project = await context.db.projects.findFirst({ where: { _id: projectId as Id<"projects"> } });

        if (!project) {
            throwNotFound("Workflow");
        }

        if (project.userId !== userId) {
            throwForbidden("Cannot unpublish another user's workflow");
        }

        if (!project.isPublic) {
            throw new LunoraError("BAD_REQUEST", "Workflow is not published");
        }

        // `isPublic: false` is what hides the workflow and stops its share token working (the read checks it); the token stays on
        // the row, and a new publish replaces it. The gallery address is the id, which is the same again. An absent patch key
        // means "unchanged".
        await context.runMutation(internal.agent.projects.updateProject, {
            patch: {
                isPublic: false,
            },
            projectId: projectId as Id<"projects">,
        });

        context.log.event("workflow.unpublish_workflow", { unpublished: true });

        return { success: true };
    });

/**
 * Update gallery metadata for a published workflow.
 */
export const updateGalleryMeta = authMutation
    .use(rateLimit("projects/update"))
    .input({
        category: v.optional(v.union(v.literal("image"), v.literal("text"), v.literal("video"), v.literal("audio"), v.literal("automation"))),
        description: v.optional(v.string().max(MAX_LENGTH.long)),
        projectId: v.id("projects"),
        tags: v.optional(v.array(v.string().max(MAX_LENGTH.short))),
    })
    .output(v.object({ success: v.boolean() }))
    .mutation(async ({ args: { category, description, projectId, tags }, ctx: context }) => {
        const { userId } = context.user;

        const project = await context.db.projects.findFirst({ where: { _id: projectId as Id<"projects"> } });

        if (!project) {
            throwNotFound("Workflow");
        }

        if (project.userId !== userId) {
            throwForbidden("Cannot update another user's workflow");
        }

        if (!project.isPublic) {
            throw new LunoraError("BAD_REQUEST", "Workflow is not published");
        }

        const patch: { description?: string; galleryCategory?: "audio" | "automation" | "image" | "text" | "video"; galleryTags?: string[] } = {};

        if (category !== undefined) {
            patch.galleryCategory = category;
        }

        if (tags !== undefined) {
            patch.galleryTags = tags;
        }

        if (description !== undefined) {
            patch.description = description;
        }

        await context.runMutation(internal.agent.projects.updateProject, {
            patch,
            projectId: projectId as Id<"projects">,
        });

        context.log.event("workflow.update_gallery_meta", { hasCategory: category !== undefined, hasTags: tags !== undefined });

        return { success: true };
    });
