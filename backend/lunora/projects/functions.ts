import { LunoraError, v } from "lunorash/server";

import { listPinnedProjectsHandler, listProjectsHandler, writeProjectSubAgentRoles } from "../agent/projects";
import { vProjectDocFields } from "../agent/validators";
import { api } from "../_generated/api";
import { internal } from "../_generated/internal";
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { getMemberByOrganizationAndUser } from "../auth/lib/better-auth-queries";
import { requireOwnedThread } from "../agent/thread-read-access";
import { MAX_ATTACHED_FILES } from "../agent/file-attach-claim";
import { callerSessionNotOwn } from "../auth/lib/caller-session";
import { assertOwnOrganizationId } from "../auth/lib/organization-helpers";
import { authMutation, authQuery, internalMutation, internalQuery, rateLimit, refuseImpersonated } from "../lib/crpc";
import { recordSharingEventAfterWrite } from "../sharing-history/record";
import { isUniqueViolation, throwForbidden } from "../lib/error-helpers";
import { IDS_PER_READ, inBatches } from "../lib/id-batches";
import { enqueueJob } from "../lib/job-queue";
import { admitOrganization, systemDb } from "../lib/rls/scope";
import { ROOT_SHARD_KEY } from "../lib/shard-context";
import { MAX_LENGTH } from "../lib/validators";
import { roleConfigRefusal } from "../sub-agents/role-settings";
import { withProjectRole, writesNewInstructions } from "../sub-agents/roles";
import { vSubAgentRoleName, vUserSubAgentRoleConfig } from "../sub-agents/validators";
import { eraseProjectRepositories } from "./gdpr";
import {
    DEFAULT_COUNTER_URL,
    DELETION_MARKER_URL,
    isRepoRow,
    MAX_PROJECT_REPOSITORIES,
    normalizeBranch,
    normalizeRepoUrl,
    ProjectRepoError,
    withDefault,
} from "./repositories";
import { mayEditProject } from "./edit-access";
import { forViewer, resolveProjectLocation } from "./machine-location";
import { projectRowsReadBytes } from "./project-row";
import { MAX_RULE_FILE_LENGTH, MAX_RULE_FILES, MAX_RULE_ID_LENGTH } from "./rule-file-limits";
import { serversOf } from "../source-control/host-drivers";
import { repoUrlsOf } from "../source-control/repo-urls";
import { readProjectRuleFiles } from "./rule-file-rows";
import { commitRuleFiles, deleteUnderway } from "./rule-file-save";
import { isLegacyContextFile, renderRuleFiles, type RuleFile, ruleFilesRevision, type RunInstruction, selectRuleFiles } from "./rule-files";

/** Patterns one file may carry into `setProjectRuleFiles`: past `MAX_RULE_GLOBS`, so `normalizeRuleFiles` names it. */
const RULE_GLOBS_INPUT_MAX = 50;

/** Whether `userId` is a current member of an organization. */
type MembershipCheck = (organizationId: string) => Promise<boolean>;

/**
 * The one rule for who may read a project: its owner, or a CURRENT member of its organization. A project without an owner
 * is no exception. Every lookup below decides through this.
 */
const mayReadProject = async (project: Pick<Doc<"projects">, "organizationId" | "userId">, userId: string, isMember: MembershipCheck): Promise<boolean> =>
    project.userId === userId || (Boolean(project.organizationId) && (await isMember(project.organizationId!)));

/**
 * The project when the caller owns it or belongs to its organization, else `null` (also for a missing one). `primary`
 * decides on the authoritative row, for a change a lagging D1 replica must not authorize (a project moved meanwhile).
 */
export const readableProject = async (
    context: QueryCtx | MutationCtx,
    projectId: Id<"projects">,
    userId: string,
    { primary = false } = {},
): Promise<Doc<"projects"> | null> => {
    const consistency = primary ? { consistency: "primary" as const } : {};
    // Decide on the row's owner and organization past RLS: a project of a member's
    // NON-active organization is invisible to the guarded `ctx.db` until the org is admitted.
    const found = await systemDb(context).projects.findFirst({ where: { _id: projectId }, ...consistency });

    // On the primary too when asked: a membership revoked a moment ago must not admit the project from a lagging replica.
    const isMember: MembershipCheck = async (organizationId) =>
        (await getMemberByOrganizationAndUser(context, organizationId, userId, primary ? "primary" : undefined)) !== null;

    if (!found || !(await mayReadProject(found, userId, isMember))) {
        return null;
    }

    // A proven membership: the project passes row-level security.
    if (found.userId !== userId) {
        admitOrganization(context, found.organizationId!);
    }

    return await context.db.projects.findFirst({ where: { _id: projectId }, ...consistency });
};

/**
 * The titles, and the grants, of the projects in `projectIds` that `userId` can read, by id: the rule of
 * {@link readableProject} for many projects in a few reads, the rows and then the caller's memberships in their
 * organizations, each in batches of {@link IDS_PER_READ} ids. A project the caller cannot read, or that no longer exists,
 * is left out. For a view that only names projects: no row-level-security re-read, as only titles leave here.
 */
export const readableProjectGrants = async (
    context: QueryCtx | MutationCtx,
    projectIds: ReadonlyArray<Id<"projects">>,
    userId: string,
    options: { primary?: boolean } = {},
): Promise<Map<string, ProjectTitleGrant>> => {
    // A view that only names projects does not serialize the documents it reads to count them.
    const measured = await readableProjectGrantsMeasured(context, projectIds, userId, { ...options, measure: false });

    return measured.grants;
};

/**
 * The grants of {@link readableProjectGrants}, with the bytes its project documents cost to read: their JSON size, a fair measure
 * of what the read budget counts. A caller that budgets its reads uses this, so each document is counted when it is read.
 */
export const readableProjectGrantsMeasured = async (
    context: QueryCtx | MutationCtx,
    projectIds: ReadonlyArray<Id<"projects">>,
    userId: string,
    options: { measure?: boolean; primary?: boolean } = {},
): Promise<{ grants: Map<string, ProjectTitleGrant>; readBytes: number }> => {
    const { readBytes, rows } = await readableProjectRows(context, projectIds, userId, options);
    const grants = new Map<string, ProjectTitleGrant>();

    for (const row of rows) {
        // The organization the caller reads it through, unless the caller owns it: that is the membership a later check re-reads.
        grants.set(row._id, { organizationId: row.userId === userId ? undefined : row.organizationId, title: row.title });
    }

    return { grants, readBytes };
};

/**
 * The rows of the projects in `projectIds` that `userId` can read, by the rule of {@link readableProject}, in the reads of
 * {@link readableProjectGrantsMeasured}. Whole rows: a caller that shows more than a title passes each through `forViewer`.
 */
export const readableProjectRows = async (
    context: QueryCtx | MutationCtx,
    projectIds: ReadonlyArray<Id<"projects">>,
    userId: string,
    options: { measure?: boolean; primary?: boolean } = {},
): Promise<{ readBytes: number; rows: Doc<"projects">[] }> => {
    if (projectIds.length === 0) {
        return { readBytes: 0, rows: [] };
    }

    // The export's own reads come from the primary; a view that only names projects reads from a replica.
    const consistency = options.primary === true ? { consistency: "primary" as const } : {};

    const rows = [];
    let readBytes = 0;

    for (const ids of inBatches(projectIds)) {
        const { page } = await systemDb(context).projects.findMany({ ...consistency, where: { _id: { in: ids } } });

        if (options.measure !== false) {
            for (const row of page) {
                readBytes += new TextEncoder().encode(JSON.stringify(row)).byteLength;
            }
        }

        rows.push(...page);
    }

    const organizations = [...new Set(rows.filter((row) => row.userId !== userId && row.organizationId).map((row) => row.organizationId!))];
    const memberOf = new Set<string>();

    for (const ids of inBatches(organizations)) {
        const { page } = await context.db.member.findMany({ ...consistency, where: { organizationId: { in: ids }, userId } });

        for (const membership of page) {
            memberOf.add(membership.organizationId);
        }
    }

    const readable = [];

    for (const row of rows) {
        if (await mayReadProject(row, userId, async (organizationId) => memberOf.has(organizationId))) {
            readable.push(row);
        }
    }

    return { readBytes, rows: readable };
};

/** A project title and the organization whose membership lets the caller read it (none for a project they own). */
export interface ProjectTitleGrant {
    organizationId?: string;
    title: string;
}

/** The titles of {@link readableProjectGrants}, by id: what a view that only names projects shows. */
export const readableProjectTitles = async (
    context: QueryCtx | MutationCtx,
    projectIds: ReadonlyArray<Id<"projects">>,
    userId: string,
): Promise<Map<string, string>> => {
    const grants = await readableProjectGrants(context, projectIds, userId);

    return new Map([...grants].map(([projectId, grant]) => [projectId, grant.title] as const));
};

/**
 * The project when `userId` may change its settings ({@link mayEditProject}), else `null` (also for a missing one): the one
 * check of `updateProject` and `setProjectRuleFiles`, so the two cannot drift. `primary` decides on the authoritative row.
 */
export const projectWithEditableSettings = async (
    context: QueryCtx | MutationCtx,
    projectId: Id<"projects">,
    userId: string,
    { primary = false } = {},
): Promise<Doc<"projects"> | null> => {
    const project = await context.db.projects.findFirst({ where: { _id: projectId }, ...(primary && { consistency: "primary" as const }) });

    return project && mayEditProject(project, userId) ? project : null;
};

/**
 * The project when `userId` may file threads in it, else `null`: readable (owner or a current member of its
 * organization) AND owned by `userId` or by nobody. The same rule as moving a thread into a project
 * (`moveThreadToProject` here) and updating one: a member never files into another member's project.
 */
export const writableProject = async (
    context: QueryCtx | MutationCtx,
    projectId: Id<"projects">,
    userId: string,
    options: { primary?: boolean } = {},
): Promise<Doc<"projects"> | null> => {
    const project = await readableProject(context, projectId, userId, options);

    return project && (!project.userId || project.userId === userId) ? project : null;
};

/**
 * What a run takes from a project's rule files (`readProjectRuleFiles`), given the names of the files its message
 * attaches (`paths`; none for a task): the text of its `always` and matching `glob` files, and the `auto` files it lists
 * (`instructions`, empty for none), which a caller that offers `instruction_read` lists after the text
 * (`renderInstructionList`). What every run path uses, chat, edit, group and task runs alike, so the per-run cap
 * (`selectRuleFiles`, the list counted in it) and the logging apply to each the same way. Only counts are logged, never text.
 * A run that ends up showing no list (no `instruction_read`: no tools, the cap, a bot's selection, an edit or group run)
 * takes `textWithoutInstructions` instead, the text selected without the list's cost: present only when a list is
 * offered and its cost left something out or cut it, so it is never sent twice for nothing; with none listed, `text` is
 * that text already. The over-budget log describes the listing selection.
 */
export const projectRunContext = (
    context: QueryCtx,
    projectId: Id<"projects">,
    files: RuleFile[],
    paths: string[],
): { instructions: RunInstruction[]; text: string | null; textWithoutInstructions?: string } => {
    const selected = selectRuleFiles(files, paths);

    if (selected.omitted > 0 || selected.truncated || selected.matchingCut) {
        context.log.event("projects.rule_files_over_budget", {
            matchingCut: selected.matchingCut,
            omitted: selected.omitted,
            projectId,
            truncated: selected.truncated,
        });
    }

    const text = renderRuleFiles(selected.files);
    // Only beside a list: a selection that lists none is already the one made without it (`selectRuleFiles`).
    const textWithoutInstructions = selected.instructions.length > 0 ? renderRuleFiles(selectRuleFiles(files, paths, false).files) : null;

    return {
        instructions: selected.instructions.map((file) => {
            return { content: file.content, description: file.description ?? "", id: file.id, title: file.title };
        }),
        text,
        ...(textWithoutInstructions !== null && textWithoutInstructions !== text && { textWithoutInstructions }),
    };
};

/** File names read for one run's pattern match, at most: a message attaches no more (`MAX_ATTACHED_FILES`). */
const MAX_RUN_FILE_IDS = MAX_ATTACHED_FILES;

/**
 * What reading attachment names may cost one run's setup. `chatFiles` is `.global()`, so each row read is charged
 * whole, its `extractedText` included, whatever it selects: twenty large attachments read at once would pass the
 * transaction's read limit and fail the run. Past this, the files left are not matched rather than the run failing.
 */
export const RUN_FILE_NAMES_READ_BYTES = 4 * 1024 * 1024;

/**
 * Attachment rows one read for a run's names takes. A row is charged whole and holds at most D1's 2 MB, so a read that
 * starts just under {@link RUN_FILE_NAMES_READ_BYTES} passes it by at most this many rows: a few queries for a message's
 * files rather than one each, and never all of them at once past the transaction's read limit.
 */
export const RUN_FILE_NAMES_PER_READ = 2;

/**
 * The names of `fileIds` for a run's pattern match, {@link RUN_FILE_NAMES_PER_READ} rows per read, each charged whole
 * (`projectRowsReadBytes`). Once {@link RUN_FILE_NAMES_READ_BYTES} is spent the rest are not read (`skipped`), so the most
 * a run's setup reads here is that budget plus one read, which the attachment path reads anyway.
 */
const attachmentNamesForRun = async (context: QueryCtx, fileIds: ReadonlyArray<Id<"chatFiles">>): Promise<{ paths: string[]; skipped: number }> => {
    const paths: string[] = [];
    // A file named twice is read once.
    const unique = [...new Set(fileIds)];
    let readBytes = 0;

    for (let start = 0; start < unique.length; start += RUN_FILE_NAMES_PER_READ) {
        if (readBytes >= RUN_FILE_NAMES_READ_BYTES) {
            return { paths, skipped: unique.length - start };
        }

        const batch = unique.slice(start, start + RUN_FILE_NAMES_PER_READ);
        // On the primary: a run sent right after its upload must see the file a replica may not have yet.
        const { page } = await context.db.chatFiles.findMany({ consistency: "primary", where: { _id: { in: batch } } });
        const names = new Map(page.map((row) => [row._id, row.filename] as const));

        readBytes += projectRowsReadBytes(page);

        // In the message's order, whatever order the read returns them in.
        for (const fileId of batch) {
            const name = names.get(fileId);

            if (name) {
                paths.push(name);
            }
        }
    }

    return { paths, skipped: 0 };
};

/**
 * A project's instructions for a run on behalf of `userId`, under the same access rule as `createThread` (owner or
 * organization member): its `always` rule files, and its `glob` files that match the names of `fileIds`, the files the
 * run's message attaches. Its legacy `context` is the first `always` file, so a project without rule files gives
 * exactly its `context`; and its `auto` files, listed and read by `instruction_read` (`projectRunContext`), all from
 * this one read. Within the per-run budget (`selectRuleFiles`); only counts are logged, never text.
 */
export const getProjectContextForRun = internalQuery
    .input({ fileIds: v.optional(v.array(v.id("chatFiles")).max(MAX_RUN_FILE_IDS)), projectId: v.id("projects"), userId: v.string().max(MAX_LENGTH.id) })
    .output(
        v.union(
            v.null(),
            v.object({
                /**
                 * Someone other than the run's user may have written the project's text: another member owns it, so only they edit it
                 * (`mayEditProject`), or its owner accepted a rule file another member suggested (`ruleFilesByOthersAt`).
                 */
                byOthers: v.boolean(),
                instructions: v.array(v.object({ content: v.string(), description: v.string(), id: v.string(), title: v.string() })),
                text: v.union(v.string(), v.null()),
                textWithoutInstructions: v.optional(v.string()),
            }),
        ),
    )
    .query(async ({ args: { fileIds, projectId, userId }, ctx: context }) => {
        // Both on the primary: the first save writes the rule-file row and clears `context` together, so a project row and
        // a rule-file row read from replicas at different points could leave the run, anyone's, with no instructions.
        const project = await readableProject(context, projectId, userId, { primary: true });

        if (!project) {
            return null;
        }

        const files = await readProjectRuleFiles(context, project, { primary: true });
        let paths: string[] = [];

        // The names are read only when a file could match one.
        if (fileIds && fileIds.length > 0 && files.some((file) => file.mode === "glob")) {
            const names = await attachmentNamesForRun(context, fileIds);

            paths = names.paths;

            if (names.skipped > 0) {
                context.log.event("projects.rule_file_names_over_budget", { projectId, skipped: names.skipped });
            }
        }

        return {
            ...projectRunContext(context, projectId, files, paths),
            byOthers: !mayEditProject(project, userId) || project.ruleFilesByOthersAt !== undefined,
        };
    });

/**
 * A project's rule files for its settings, a legacy `context` first (`readProjectRuleFiles`, its id as `legacyContextId`),
 * and whether the caller may change them: the rule of `updateProject` ({@link mayEditProject}), its owner only. Read on
 * the primary, where a save compares its revision: a lagging replica would hand the editor a revision already replaced.
 */
export const listProjectRuleFiles = authQuery
    .input({ projectId: v.id("projects") })
    .output(
        v.union(
            v.null(),
            v.object({
                /** What the owner lets the other members of the organization do; absent for a project of none. */
                access: v.optional(v.union(v.literal("view"), v.literal("suggest"))),
                canEdit: v.boolean(),
                /** May offer a change the owner decides. */
                canSuggest: v.boolean(),
                files: v.array(
                    v.object({
                        content: v.string(),
                        description: v.optional(v.string()),
                        globs: v.optional(v.array(v.string())),
                        id: v.string(),
                        mode: v.union(v.literal("always"), v.literal("auto"), v.literal("glob")),
                        title: v.string(),
                    }),
                ),
                legacyContextId: v.optional(v.string()),
                revision: v.string(),
            }),
        ),
    )
    .query(async ({ args: { projectId }, ctx: context }) => {
        const { userId } = context.user;
        const project = await readableProject(context, projectId, userId, { primary: true });

        if (!project) {
            return null;
        }

        const files = await readProjectRuleFiles(context, project, { primary: true });
        // Only a `context` the list reads as its own file: one matching `carriedContext` is in the list already, or was
        // deleted from it, and the next save clears it.
        const legacy = files.find((file) => isLegacyContextFile(file));

        const canEdit = mayEditProject(project, userId);
        const access = project.ruleFileOrgAccess === "suggest" ? ("suggest" as const) : ("view" as const);

        return {
            ...(project.organizationId && { access }),
            canEdit,
            // `readableProject` admitted a caller who is not the owner through their membership of the project's organization.
            canSuggest: !canEdit && access === "suggest" && !!project.organizationId && !!project.userId,
            files,
            ...(legacy && { legacyContextId: legacy.id }),
            revision: ruleFilesRevision(files),
        };
    });

/**
 * Replaces a project's rule files with `ruleFiles`, in their order: adding, editing, reordering and deleting are one
 * save of the whole list. The legacy `context` is cleared in the same write, as the list carries it from now on, unless
 * `keepContext`: an unchanged `context` longer than a rule file may be stays where it is, still read first, and the list
 * holds the other files. Who may: the rule of `updateProject` ({@link projectWithEditableSettings}, its owner only),
 * decided on the primary. `revision` is the one `listProjectRuleFiles` gave with the list the editor started from; a list
 * changed since is refused (CONFLICT), and so is the second of two saves that checked the same one
 * (`writeProjectRuleFiles`). A project being deleted takes no save, and a save its delete overtook is taken back.
 */
export const setProjectRuleFiles = authMutation
    .use(rateLimit("projects/update"))
    // Spelled inline: codegen cannot read a const reference (`backend/AGENTS.md`). A name's and a pattern's length and a
    // file's pattern count are bounded loosely here and held to their limits by `normalizeRuleFiles`, whose refusal names
    // the file and the limit (`RULE_FILE_REFUSALS`) where this one would be a generic invalid argument.
    .input({
        /**
         * The list holds files imported since the editor's last save (a repository, a computer, an upload): words the owner may not have
         * written, so the project reads as another's from now on (`ruleFilesByOthersAt`). Only ever makes the save stricter.
         */
        imported: v.optional(v.boolean()),
        keepContext: v.optional(v.boolean()),
        projectId: v.id("projects"),
        revision: v.string().max(MAX_LENGTH.short),
        ruleFiles: v
            .array(
                v.object({
                    content: v.string().max(MAX_RULE_FILE_LENGTH),
                    description: v.optional(v.string().max(MAX_LENGTH.short)),
                    globs: v.optional(v.array(v.string().max(MAX_LENGTH.short)).max(RULE_GLOBS_INPUT_MAX)),
                    id: v.string().max(MAX_RULE_ID_LENGTH),
                    mode: v.union(v.literal("always"), v.literal("auto"), v.literal("glob")),
                    title: v.string().max(MAX_LENGTH.short),
                }),
            )
            .max(MAX_RULE_FILES),
    })
    .output(
        v.object({
            // The list as written, a kept `context` left out (the editor still has it), so it shows the save at once.
            files: v.array(
                v.object({
                    content: v.string(),
                    description: v.optional(v.string()),
                    globs: v.optional(v.array(v.string())),
                    id: v.string(),
                    mode: v.union(v.literal("always"), v.literal("auto"), v.literal("glob")),
                    title: v.string(),
                }),
            ),
            revision: v.string(),
        }),
    )
    .mutation(async ({ args: { imported = false, keepContext = false, projectId, revision, ruleFiles }, ctx: context }) => {
        const { userId } = context.user;
        const project = await projectWithEditableSettings(context, projectId, userId, { primary: true });

        if (!project) {
            throw new LunoraError("NOT_FOUND", "Project not found");
        }

        return await commitRuleFiles(context, project, {
            // Imported text, or a save from a sign-in not the owner's own (an admin's, an extension's), is not the owner's words.
            byOthers: imported || (await callerSessionNotOwn(context)),
            keepContext,
            prepare: (current) => {
                if (revision !== ruleFilesRevision(current)) {
                    throw new LunoraError("CONFLICT", "The rule files were changed meanwhile. Reload them and save again.");
                }

                return ruleFiles;
            },
        });
    });

/**
 * Sets what the other members of the project's organization may do with its rule files. The owner alone; `none` clears the level.
 * Changing the files stays the owner's at every level.
 */
export const setRuleFileOrgAccess = authMutation
    .use(refuseImpersonated("The rule files' access level cannot be changed while impersonating"))
    .use(rateLimit("projects/update"))
    .input({ access: v.union(v.literal("none"), v.literal("view"), v.literal("suggest")), projectId: v.id("projects") })
    .output(v.null())
    .mutation(async ({ args: { access, projectId }, ctx: context }) => {
        const { userId } = context.user;
        const project = await projectWithEditableSettings(context, projectId, userId, { primary: true });

        if (!project) {
            throw new LunoraError("NOT_FOUND", "Project not found");
        }

        if (!project.organizationId) {
            throw new LunoraError("BAD_REQUEST", "Only a project of an organization has an access level");
        }

        const previous = project.ruleFileOrgAccess ?? "none";

        if (previous === access) {
            return null;
        }

        // Guarded on the organization too: a move between the read and this write clears the level, and must not get it back.
        const { applied } = await context.db.patchIf("projects", projectId, {
            patch: { ruleFileOrgAccess: access, ...(access === "suggest" && { ruleFileSuggestingSince: context.now }) },
            where: { organizationId: project.organizationId, ruleFileOrgAccess: project.ruleFileOrgAccess ?? null },
        });

        if (!applied) {
            throw new LunoraError("CONFLICT", "The access level changed while you were saving it. Try again.");
        }

        // Leaving `suggest` ends what is pending. Arriving ends what an earlier period left (its job may have been lost, or passed over
        // one being applied), so nothing carries over. The cutoff there is before this write: one offered right after it stays.
        if (previous === "suggest" || access === "suggest") {
            await context.scheduler.runAfter(0, internal.content_proposals.jobs.voidItemProposals, {
                before: access === "suggest" ? context.now - 1 : context.now,
                itemId: projectId,
                kind: "ruleFile",
            });
        }

        await recordSharingEventAfterWrite(context, {
            actorId: userId,
            itemId: projectId,
            itemKind: "ruleFile",
            kind: "ruleFile.access_changed",
            levelFrom: previous,
            levelTo: access,
            organizationId: project.organizationId,
            ownerId: userId,
            projectId,
        });

        return null;
    });

export const getProject = authQuery
    .input({
        // `primary`: a caller that reads "not there" as proof (the mobile reconnect check) reads the authoritative row; a replica
        // that lags a fresh share would otherwise answer no project for one that exists.
        primary: v.optional(v.boolean()),
        projectId: v.id("projects"),
    })
    .query(async ({ args: { primary, projectId }, ctx: context }) => {
        const project = await readableProject(context, projectId as Id<"projects">, context.user.userId, { primary: primary === true });

        return project && forViewer(project, context.user.userId);
    });

export const listProjects = authQuery
    .input({
        organizationId: v.optional(v.string().max(MAX_LENGTH.id)),
        paginationOpts: v.object({
            cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()),
            endCursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())),
            id: v.optional(v.number()),
            numItems: v.number(),
        }),
    })
    // Written out, not `vPaginationResult(...)`: codegen cannot read a call, and
    // an output it cannot read is emitted as an empty schema in the OpenAPI spec.
    .output(
        v.object({
            continueCursor: v.union(v.string(), v.null()),
            isDone: v.boolean(),
            page: v.array(v.object({ ...vProjectDocFields })),
            pageStatus: v.optional(v.union(v.literal("SplitRecommended"), v.literal("SplitRequired"), v.null())),
            splitCursor: v.optional(v.union(v.string(), v.null())),
        }),
    )
    .query(async ({ args: { organizationId, paginationOpts }, ctx: context }) => {
        const { userId } = context.user;

        const result = await listProjectsHandler(context, organizationId ? { organizationId, paginationOpts } : { paginationOpts, userId });

        return { ...result, page: result.page.map((project) => forViewer(project, userId)) };
    });

export const listPinnedProjects = authQuery
    .input({
        organizationId: v.optional(v.string().max(MAX_LENGTH.id)),
    })
    .output(v.array(v.object({ ...vProjectDocFields })))
    .query(async ({ args: { organizationId }, ctx: context }) => {
        const { userId } = context.user;

        const pinned = await listPinnedProjectsHandler(context, organizationId ? { organizationId } : { userId });

        return pinned.map((project) => forViewer(project, userId));
    });

export const createProject = authMutation
    .use(rateLimit("projects/create"))
    .input({
        color: v.optional(v.string().max(MAX_LENGTH.short)),
        context: v.optional(v.string().max(MAX_LENGTH.document)),
        defaultEnabledFeatures: v.optional(v.array(v.string().max(MAX_LENGTH.short))),
        defaultModel: v.optional(v.string().max(MAX_LENGTH.short)),
        defaultReasoningEffort: v.optional(v.number()),
        description: v.optional(v.string().max(MAX_LENGTH.long)),
        icon: v.optional(v.string().max(MAX_LENGTH.url)),
        // The device the folder lives on, with the folder's absolute path on it (checked in the handler).
        machineId: v.optional(v.id("devices")),
        organizationId: v.optional(v.string().max(MAX_LENGTH.id)),
        path: v.optional(v.string().max(MAX_LENGTH.key)),
        title: v.string().max(MAX_LENGTH.long),
    })
    .output(v.string())
    .mutation(async ({ args: { machineId, path, ...args }, ctx: context }) => {
        const { userId } = context.user;

        assertOwnOrganizationId(context.user, args.organizationId);

        const location = await resolveProjectLocation(context, userId, machineId, path);

        const project = await context.runMutation(internal.agent.projects.createProject, {
            ...args,
            ...location,
            // A `context` a sign-in not the owner's own writes (an admin's, an extension's) is not the owner's words.
            ...(args.context !== undefined && args.context !== "" && (await callerSessionNotOwn(context)) && { ruleFilesByOthersAt: context.now }),
            userId,
        });

        context.log.event("projects.create_project", {
            hasMachine: location.machineId !== undefined,
            hasOrganization: args.organizationId !== undefined,
            projectId: project._id,
        });

        return project._id;
    });

/**
 * Sets or clears one sub-agent role override on a project (`sub-agents/roles.ts`); `null` makes the role inherit the
 * user's again. Who may: the rule of `updateProject` and the rule files ({@link projectWithEditableSettings}), its owner
 * only, never a member, not even on a project nobody owns. The overrides apply to every member's runs in it.
 */
export const setProjectSubAgentRole = authMutation
    .use(rateLimit("projects/update"))
    .input({ config: v.union(vUserSubAgentRoleConfig, v.null()), projectId: v.id("projects"), role: vSubAgentRoleName })
    .output(v.null())
    .mutation(async ({ args: { config, projectId, role }, ctx: context }) => {
        const { userId } = context.user;
        // On the primary: the save writes the whole map back, so it must hold a save from a moment ago, and the owner check
        // rests on the authoritative row.
        const project = await projectWithEditableSettings(context, projectId, userId, { primary: true });

        if (!project) {
            throw new LunoraError("NOT_FOUND", "Project not found");
        }

        const refusal = await roleConfigRefusal(context, userId, config);

        if (refusal) {
            throw new LunoraError("BAD_REQUEST", refusal);
        }

        // Instructions written from a sign-in not the owner's own (an admin's, an extension's) are not the owner's words: the role is
        // marked, and stays so (`withProjectRole`).
        const byOthers = writesNewInstructions(config, project.subAgentRoles?.[role]) && (await callerSessionNotOwn(context));

        await writeProjectSubAgentRoles(context.db, project, withProjectRole(project, role, config, byOthers), context.now);
        context.log.event("projects.set_sub_agent_role", { cleared: config === null, projectId, role });

        return null;
    });

export const updateProject = authMutation
    .use(rateLimit("projects/update"))
    .input({
        patch: v.object({
            color: v.optional(v.union(v.string().max(MAX_LENGTH.short), v.null())),
            context: v.optional(v.string().max(MAX_LENGTH.document)),
            defaultEnabledFeatures: v.optional(v.array(v.string().max(MAX_LENGTH.short))),
            defaultModel: v.optional(v.string().max(MAX_LENGTH.short)),
            defaultReasoningEffort: v.optional(v.number()),
            description: v.optional(v.string().max(MAX_LENGTH.long)),
            icon: v.optional(v.union(v.string().max(MAX_LENGTH.url), v.null())),
            organizationId: v.optional(v.string().max(MAX_LENGTH.id)),
            title: v.optional(v.string().max(MAX_LENGTH.long)),
        }),
        projectId: v.id("projects"),
    })
    .output(v.string())
    .mutation(async ({ args: { patch, projectId }, ctx: context }) => {
        const { userId } = context.user;

        // Its owner only, the rule rule files share (`projectWithEditableSettings`); anyone else is told the project does not exist.
        if (!(await projectWithEditableSettings(context, projectId as Id<"projects">, userId))) {
            throw new LunoraError("NOT_FOUND", "Project not found");
        }

        assertOwnOrganizationId(context.user, patch.organizationId);

        const updatedProject = await context.runMutation(internal.agent.projects.updateProject, {
            // A `context` a sign-in not the owner's own writes (an admin's, an extension's) is not the owner's words.
            ...(patch.context !== undefined && (await callerSessionNotOwn(context)) && { contextByOthers: true }),
            patch: {
                ...patch,
                color: typeof patch.color === "string" ? patch.color : undefined,
                icon: typeof patch.icon === "string" ? patch.icon : undefined,
            },
            projectId: projectId as Id<"projects">,
            settingsEditorId: userId,
        });

        // The repository rows copy the project's organization for `findRepoProject`; a move carries them along.
        if (patch.organizationId !== undefined) {
            await restampRepositories(context, projectId as Id<"projects">);
        }

        context.log.event("projects.update_project", { projectId, updatedFieldCount: Object.keys(patch).length });

        return updatedProject._id;
    });

/** Passes {@link restampRepositories} makes before it leaves the rest to the erasures' own re-stamp (`gdpr.ts`). */
const RESTAMP_PASSES = 3;

/**
 * Stamps a project's repository rows with the organization the project has now, read from the primary: never the
 * organization a move asked for. Two moves whose writes land out of order would otherwise leave the rows on the
 * earlier target. Each row is patched only while it still holds the organization read here, so an older move's late
 * write never replaces a newer one's; the project is read again after each pass, and the rows are stamped again while
 * it moved on. Rows still stale after the last pass are logged, and a queued retry (`restampProjectRepositories`)
 * re-stamps them a minute later, up to {@link RESTAMP_RETRIES} times.
 */
const restampRepositories = async (context: MutationCtx, projectId: Id<"projects">, retry = 0): Promise<void> => {
    // One read more than there are passes: the last only checks that the last pass settled the rows.
    for (let pass = 0; pass <= RESTAMP_PASSES; pass += 1) {
        const project = await systemDb(context).projects.findFirst({ consistency: "primary", where: { _id: projectId } });

        if (!project) {
            return;
        }

        const organizationId = project.organizationId ?? "";
        // From the primary: a row an add wrote just before must not be missed by a lagging replica.
        const { page: repositories } = await context.db.projectRepositories.findMany({
            consistency: "primary",
            limit: MAX_PROJECT_REPOSITORIES * 2,
            where: { projectId },
        });
        // One field each, as the project stores it ("" included), never a whole-row replace.
        const stale = repositories.filter((row) => (row.organizationId ?? "") !== organizationId);

        if (stale.length === 0) {
            return;
        }

        if (pass === RESTAMP_PASSES) {
            break;
        }

        // A row removed or re-stamped meanwhile applies no patch, and is looked at again on the next pass.
        await Promise.all(
            stale.map((row) =>
                context.db.patchIf("projectRepositories", row._id, {
                    patch: { organizationId },
                    where: { organizationId: row.organizationId ?? null, projectId },
                }),
            ),
        );
    }

    context.log.event("projects.restamp_unsettled", { projectId, retry });

    if (retry >= RESTAMP_RETRIES) {
        return;
    }

    // Never fails the move: the rows' copy only serves `findRepoProject`, and every access check reads the project.
    try {
        await enqueueJob(
            internal.projects.functions.restampProjectRepositories,
            { projectId, retry: retry + 1 },
            { delayMs: 60_000, shardKey: ROOT_SHARD_KEY },
        );
    } catch (error) {
        context.log.event("projects.restamp_retry_not_queued", { error: String(error), projectId });
    }
};

/** Queued retries of a re-stamp that moves kept unsettling (`restampRepositories`). */
const RESTAMP_RETRIES = 3;

/** Re-stamps a project's repository rows from the project as it is now: the queued retry of an unsettled re-stamp. */
export const restampProjectRepositories = internalMutation
    .input({ projectId: v.id("projects"), retry: v.number() })
    .output(v.null())
    .mutation(async ({ args, ctx: context }) => {
        await restampRepositories(context, args.projectId as Id<"projects">, args.retry);

        return null;
    });

/** The project when the caller may change its repositories: the owner, or any member for an organization project nobody owns (as `updateProject`). */
const editableProject = async (context: MutationCtx, projectId: Id<"projects">, userId: string): Promise<Doc<"projects">> => {
    // A member can read the project, so is told it is not theirs to change, not that it is missing.
    const project = await readableProject(context, projectId, userId, { primary: true });

    if (!project) {
        throw new LunoraError("NOT_FOUND", "Project not found");
    }

    if (project.userId && project.userId !== userId) {
        throwForbidden("Only the project's owner can change its repositories");
    }

    return project;
};

/** A stored repo, when the caller may change the project it belongs to (decided on the row's project, never an argument). */
const editableRepo = async (context: MutationCtx, repoId: Id<"projectRepositories">, userId: string): Promise<Doc<"projectRepositories">> => {
    const repo = await context.db.projectRepositories.findFirst({ where: { _id: repoId } });

    // A delete's marker or the default counter is not a repository: no remove, branch edit or pick reaches it by id.
    if (!repo || !isRepoRow(repo)) {
        throw new LunoraError("NOT_FOUND", "Repository not found");
    }

    await editableProject(context, repo.projectId, userId);

    return repo;
};

/** A refused entry as the client reads it: the reason in English, and `field` and `reason` for it to word in the person's language. */
const refused = (error: ProjectRepoError): LunoraError => new LunoraError("BAD_REQUEST", error.message, { data: { field: error.field, reason: error.reason } });

/** Runs an entry's checks; a refusal reaches the client as the reason and the field it is about. */
const checked = <T>(read: () => T): T => {
    try {
        return read();
    } catch (error) {
        if (error instanceof ProjectRepoError) {
            throw refused(error);
        }

        throw error;
    }
};

/**
 * A project's repo rows, never a delete's marker. More than the cap only while a concurrent add is taking its row back.
 * `primary` reads the authoritative copy, for a check a lagging D1 replica must not answer (the cap).
 */
const repoRows = async (context: MutationCtx | QueryCtx, projectId: Id<"projects">, { primary = false } = {}): Promise<Doc<"projectRepositories">[]> => {
    const { page } = await context.db.projectRepositories.findMany({
        limit: MAX_PROJECT_REPOSITORIES * 2,
        where: { projectId },
        ...(primary && { consistency: "primary" as const }),
    });

    return page.filter((row) => isRepoRow(row));
};

/**
 * The repositories of a project that name a default branch, for work that starts from it: a new worktree on a computer, and the base of a pull
 * request opened from a chat. The caller has checked the project is the person's to read.
 */
export const projectStartBranches = async (context: MutationCtx | QueryCtx, projectId: Id<"projects">): Promise<{ branch: string; repository: string }[]> =>
    withDefault(await repoRows(context, projectId, { primary: true })).flatMap((repo) =>
        repo.defaultBranch === undefined ? [] : [{ branch: repo.defaultBranch, repository: repo.url }],
    );

/**
 * Takes back a row this request wrote; a delete running alongside may have erased it already. Read from the primary: a
 * lagging replica that has not seen the insert yet must not skip the delete and leave a refused row listed.
 */
const takeBack = async (context: MutationCtx, id: Id<"projectRepositories">): Promise<void> => {
    if (await context.db.projectRepositories.findFirst({ consistency: "primary", where: { _id: id } })) {
        await context.db.delete("projectRepositories", id);
    }
};

const vProjectRepo = v.object({ defaultBranch: v.optional(v.string()), id: v.string(), isDefault: v.boolean(), revision: v.number(), url: v.string() });

/** The repositories a coding-agent run in the project picks from, oldest first, the default marked. Anyone who can read the project. */
export const listProjectRepos = authQuery
    .input({ projectId: v.id("projects") })
    .output(v.array(vProjectRepo))
    .query(async ({ args: { projectId }, ctx: context }) => {
        // The project from the primary: a replica that has not seen it move must not still hand out its repositories.
        if (!(await readableProject(context, projectId as Id<"projects">, context.user.userId, { primary: true }))) {
            throw new LunoraError("NOT_FOUND", "Project not found");
        }

        // From the primary too: the settings read this right after a change, and a lagging replica would hand back the
        // list from before it.
        return withDefault(await repoRows(context, projectId as Id<"projects">, { primary: true }));
    });

/**
 * One of a project's repositories, for importing its instruction files as rule files (`rule-file-repo.ts`): only for
 * whoever may save the project's rule files ({@link projectWithEditableSettings}), else `null`, as for a missing one.
 */
export const repoForRuleFileImport = internalQuery
    .input({ projectId: v.id("projects"), repoId: v.id("projectRepositories"), userId: v.string().max(MAX_LENGTH.id) })
    .output(v.union(v.null(), v.object({ defaultBranch: v.optional(v.string()), url: v.string() })))
    .query(async ({ args: { projectId, repoId, userId }, ctx: context }) => {
        if (!(await projectWithEditableSettings(context, projectId, userId, { primary: true }))) {
            return null;
        }

        const repo = await context.db.projectRepositories.findFirst({ consistency: "primary", where: { _id: repoId, projectId } });

        if (!repo || !isRepoRow(repo)) {
            return null;
        }

        return { url: repo.url, ...(repo.defaultBranch && { defaultBranch: repo.defaultBranch }) };
    });

/** Rows one URL lookup reads per scope (the caller's own, each page of their organizations'). */
const REPO_LOOKUP_LIMIT = MAX_PROJECT_REPOSITORIES;

/** Pages of {@link IDS_PER_READ} memberships one URL lookup reads: 900 organizations, a bound no member reaches. */
const MEMBERSHIP_PAGES = 10;

/** The URLs a project may list `repo` under, over the caller's own Git servers; a server Neore does not review on is matched by its URL alone. */
const listedUrlsOf = async (context: Pick<QueryCtx, "db">, userId: string, repo: string): Promise<string[]> => {
    const urls = new Set(repoUrlsOf(await serversOf(context, userId), repo));

    try {
        urls.add(normalizeRepoUrl(repo));
    } catch {
        // An address without a scheme, or a remote over ssh: only the forms above.
    }

    return [...urls];
};

/**
 * Those of `within` that are the caller's OWN projects listing `repo` (any form `repoUrlsOf` takes), oldest first;
 * none for one it refuses. Only ids: the caller decides each project with `writableProject`. What a start made outside a
 * project, such as a pull-request guide, files its thread under on a computer limited to some projects
 * (`source-control/guide-host.ts`). Reading only the computer's projects keeps a matching one from being crowded out by
 * the person's other projects listing the same URL; a project lists each form of a URL once, so `within` bounds the rows.
 */
export const ownProjectIdsListingRepo = async (
    context: QueryCtx,
    userId: string,
    repo: string,
    within: ReadonlyArray<Id<"projects">>,
): Promise<Id<"projects">[]> => {
    const urls = await listedUrlsOf(context, userId, repo);

    // One URL a read: beside a full batch of ids there is no room for more parameters.
    const pages = await Promise.all(
        urls
            .flatMap((url) =>
                inBatches([...new Set(within)]).map((batch) => {
                    return { batch, url };
                }),
            )
            .map(async ({ batch, url }) => {
                const { page } = await context.db.projectRepositories.findMany({
                    consistency: "primary",
                    limit: batch.length,
                    where: { projectId: { in: batch }, url, userId },
                });

                return page.filter((row) => isRepoRow(row));
            }),
    );

    // A project that lists the repository under two of the URLs counts once.
    const oldestFirst = pages.flat().toSorted((a, b) => a._creationTime - b._creationTime);

    return [...new Set(oldestFirst.map((row) => row.projectId))];
};

/** Repository rows read at most of each owner to find one whose address is spelled in another case. */
const SPELLING_LOOKUP_LIMIT = 500;

/**
 * The repository rows `read` finds of the caller's own, and of the organizations they belong to (any of them, not only the active one),
 * oldest first: each owner is read through its index, so other accounts listing the same URL never crowd the caller's out.
 */
const rowsOfOwners = async (
    context: Pick<QueryCtx, "db">,
    userId: string,
    read: (owner: { organizationId: { in: string[] } } | { userId: string }) => Promise<Doc<"projectRepositories">[]>,
): Promise<{ own: Doc<"projectRepositories">[]; shared: Doc<"projectRepositories">[] }> => {
    const byAge = (rows: Doc<"projectRepositories">[]) => rows.toSorted((left, right) => left._creationTime - right._creationTime);
    const shared: Doc<"projectRepositories">[] = [];
    let cursor: string | null = null;

    // {@link IDS_PER_READ} organizations at a time: each page is one `in` read, which binds them with the URL.
    for (let page = 0; page < MEMBERSHIP_PAGES; page += 1) {
        const memberships: { continueCursor: string | null; isDone: boolean; page: Doc<"member">[] } = await context.db.member.findMany({
            cursor,
            limit: IDS_PER_READ,
            where: { userId },
        });
        const organizationIds = memberships.page.map((membership) => membership.organizationId);

        if (organizationIds.length > 0) {
            shared.push(...(await read({ organizationId: { in: organizationIds } })));
        }

        if (memberships.isDone || !memberships.continueCursor) {
            break;
        }

        cursor = memberships.continueCursor;
    }

    return { own: byAge(await read({ userId })), shared: byAge(shared) };
};

/**
 * The project that lists this repository (by any form `repoUrlsOf` takes), or `null`. By default the oldest the caller can read: what a
 * run picker reopened on a saved run shows (a coding-agent task stores the URL, not the project). `forNewChat`: where a prompt link's
 * `repo=` opens its chat, so only a project the caller may file one in (`writableProject`), their own first, and the address in any case.
 */
export const findRepoProject = authQuery
    .input({ forNewChat: v.optional(v.boolean()), url: v.string().max(MAX_LENGTH.url) })
    .output(v.union(v.object({ projectId: v.string(), title: v.string() }), v.null()))
    .query(async ({ args, ctx: context }) => {
        const { userId } = context.user;
        const urls = await listedUrlsOf(context, userId, args.url);
        const listed = await rowsOfOwners(context, userId, async (owner) => {
            const pages = await Promise.all(
                urls.map(
                    async (url) =>
                        await context.db.projectRepositories.findMany({
                            limit: REPO_LOOKUP_LIMIT,
                            orderBy: [{ _creationTime: "asc" }],
                            where: { ...owner, url },
                        }),
                ),
            );

            return pages.flatMap(({ page }) => page);
        });

        if (args.forNewChat !== true) {
            const oldestFirst = [...listed.own, ...listed.shared].toSorted((left, right) => left._creationTime - right._creationTime);

            for (const row of oldestFirst) {
                const project = await readableProject(context, row.projectId, userId);

                if (project) {
                    return { projectId: project._id, title: project.title };
                }
            }

            return null;
        }

        const firstToFileIn = async ({ own, shared }: typeof listed): Promise<{ projectId: string; title: string } | null> => {
            for (const row of [...own, ...shared]) {
                const project = await writableProject(context, row.projectId, userId);

                if (project) {
                    return { projectId: project._id, title: project.title };
                }
            }

            return null;
        };
        const exact = await firstToFileIn(listed);

        if (exact !== null || urls.length === 0) {
            return exact;
        }

        // The hosts read an address in any case, and a link is typed by hand; the rows hold what each project's owner typed.
        const wanted = new Set(urls.map((url) => url.toLowerCase()));

        return await firstToFileIn(
            await rowsOfOwners(context, userId, async (owner) => {
                const { page } = await context.db.projectRepositories.findMany({
                    limit: SPELLING_LOOKUP_LIMIT,
                    orderBy: [{ _creationTime: "asc" }],
                    where: owner,
                });

                return page.filter((row) => isRepoRow(row) && wanted.has(row.url.toLowerCase()));
            }),
        );
    });

/**
 * Adds one repository. `projectRepositories` is a D1 table, where a read and a later write are not one transaction,
 * so the row is written first and checked after: over the cap, or under a project deleted meanwhile, it is taken back.
 * A repeated URL is refused by the table's unique index.
 */
export const addProjectRepo = authMutation
    .use(rateLimit("projects/update"))
    .input({ defaultBranch: v.optional(v.string().max(200)), projectId: v.id("projects"), url: v.string().max(MAX_LENGTH.url) })
    .output(v.string())
    .mutation(async ({ args, ctx: context }) => {
        const projectId = args.projectId as Id<"projects">;
        const project = await editableProject(context, projectId, context.user.userId);

        if (await deleteUnderway(context, projectId)) {
            throw new LunoraError("NOT_FOUND", "Project not found");
        }

        const entry = checked(() => {
            return { defaultBranch: normalizeBranch(args.defaultBranch), url: normalizeRepoUrl(args.url) };
        });
        let id: Id<"projectRepositories">;

        try {
            id = await context.db.insert("projectRepositories", {
                branchRevision: 0,
                createdAt: context.now,
                projectId,
                url: entry.url,
                ...(entry.defaultBranch && { defaultBranch: entry.defaultBranch }),
                ...(project.organizationId && { organizationId: project.organizationId }),
                ...(project.userId && { userId: project.userId }),
            });
        } catch (error) {
            if (isUniqueViolation(error)) {
                throw refused(new ProjectRepoError("url", "duplicate", "This repository is already listed"));
            }

            throw error;
        }

        // Over the cap by count, whichever rows the insert stamped first: two adds at once may both be refused, but the
        // list never passes the cap.
        const rows = await repoRows(context, projectId, { primary: true });
        const overCap = rows.length > MAX_PROJECT_REPOSITORIES;
        // Gone, or a delete under way (its marker, written before it erases anything): either way the row goes.
        const current = await systemDb(context).projects.findFirst({ consistency: "primary", where: { _id: projectId } });
        const projectGone = !current || (await deleteUnderway(context, projectId));
        // Moved to another organization since it was authorized above: decide again on the project as it is now, so a
        // member of the organization it left cannot add to it.
        const moved = !!current && (current.organizationId ?? "") !== (project.organizationId ?? "");
        const lostAccess =
            moved &&
            (current.userId
                ? current.userId !== context.user.userId
                : !current.organizationId || (await getMemberByOrganizationAndUser(context, current.organizationId, context.user.userId)) === null);

        if (projectGone || lostAccess || overCap) {
            await takeBack(context, id);

            throw projectGone || lostAccess
                ? new LunoraError("NOT_FOUND", "Project not found")
                : refused(new ProjectRepoError("url", "limit", `A project can list at most ${String(MAX_PROJECT_REPOSITORIES)} repositories`));
        }

        // Still the caller's to change after a move: `updateProject` re-stamped the rows it saw; this one may be newer.
        if (moved) {
            await restampRepositories(context, projectId);
        }

        context.log.event("projects.add_repository", { projectId });

        return id;
    });

/**
 * Changes one repo's default branch; a blank one clears it, stored as "" (`withDefault` omits it). Only the branch and
 * its revision are patched, never the whole row: a replace from the row read here could undo a default pick or a
 * remove made meanwhile. Returns the new revision, which the caller's next save names. A different URL is a remove and
 * an add.
 */
export const updateProjectRepo = authMutation
    .use(rateLimit("projects/update"))
    .input({ defaultBranch: v.optional(v.string().max(200)), repoId: v.id("projectRepositories"), revision: v.number() })
    .output(v.number())
    .mutation(async ({ args, ctx: context }) => {
        const repo = await editableRepo(context, args.repoId as Id<"projectRepositories">, context.user.userId);
        const defaultBranch = checked(() => normalizeBranch(args.defaultBranch));
        const revision = args.revision + 1;
        // Applied only while the row still has the revision the caller last saw, so an older save that arrives late
        // never replaces a newer one.
        const { applied, doc } = await context.db.patchIf("projectRepositories", repo._id, {
            patch: { branchRevision: revision, defaultBranch: defaultBranch ?? "" },
            where: { branchRevision: args.revision },
        });

        if (!applied && !doc) {
            throw new LunoraError("NOT_FOUND", "Repository not found");
        }

        if (!applied) {
            // The stored revision goes back with the refusal, so the caller's next save can name it without a reload.
            const current = (doc as { branchRevision?: unknown }).branchRevision;

            throw new LunoraError("CONFLICT", "This branch was changed meanwhile", {
                data: { field: "defaultBranch", reason: "stale", revision: typeof current === "number" ? current : 0 },
            });
        }

        return revision;
    });

export const removeProjectRepo = authMutation
    .use(rateLimit("projects/update"))
    .input({ repoId: v.id("projectRepositories") })
    .output(v.null())
    .mutation(async ({ args, ctx: context }) => {
        const repo = await editableRepo(context, args.repoId as Id<"projectRepositories">, context.user.userId);

        await context.db.delete("projectRepositories", repo._id);
        context.log.event("projects.remove_repository", { projectId: repo.projectId });

        return null;
    });

/** Times a pick tries to claim a stamp before it gives up on picks racing it. */
const DEFAULT_PICK_ATTEMPTS = 5;

/**
 * Claims the next `defaultAt` stamp of a project from its counter row (`DEFAULT_COUNTER_URL`) with a compare-and-set,
 * so of two picks made at once each gets its own stamp, the later claim the higher one. The first claim writes the
 * counter one past every stamp a row holds; a racing first claim loses on the unique URL index and claims again.
 * The counter copies the project's owner and organization, so it is erased, merged and moved with the project's rows.
 */
const claimDefaultStamp = async (context: MutationCtx, repo: Doc<"projectRepositories">, owner: ProjectOwner): Promise<number> => {
    for (let attempt = 0; attempt < DEFAULT_PICK_ATTEMPTS; attempt += 1) {
        const counter = await context.db.projectRepositories.findFirst({
            consistency: "primary",
            where: { projectId: repo.projectId, url: DEFAULT_COUNTER_URL },
        });

        // Past every stamp a row holds too, not only the counter's: a row may carry a stamp the counter never handed out
        // (a pick from before the counter existed).
        const rows = await repoRows(context, repo.projectId, { primary: true });
        const highest = Math.max(0, ...rows.map((row) => row.defaultAt ?? 0));

        if (counter) {
            const stamp = Math.max(counter.defaultAt ?? 0, highest) + 1;
            const { applied } = await context.db.patchIf("projectRepositories", counter._id, {
                patch: { defaultAt: stamp },
                where: { defaultAt: counter.defaultAt ?? 0 },
            });

            if (applied) {
                return stamp;
            }

            continue;
        }

        const stamp = highest + 1;

        try {
            await context.db.insert("projectRepositories", {
                createdAt: context.now,
                defaultAt: stamp,
                projectId: repo.projectId,
                url: DEFAULT_COUNTER_URL,
                ...(owner.organizationId && { organizationId: owner.organizationId }),
                ...(owner.userId && { userId: owner.userId }),
            });

            return stamp;
        } catch (error) {
            if (!isUniqueViolation(error)) {
                throw error;
            }
        }
    }

    throw new LunoraError("CONFLICT", "The default repository changed meanwhile; try again.");
};

/**
 * Writes a claimed stamp onto a repo row, never lowering one: an older claim that lands after a newer pick of the same
 * row leaves the newer stamp. Each write applies only while the row still holds the stamp read just before. Whether
 * the row is still there: one removed meanwhile is not an error, its stamp is simply unused. A write that keeps losing
 * to picks landing in between is refused (`CONFLICT`).
 */
export const applyDefaultStamp = async (context: MutationCtx, repoId: Id<"projectRepositories">, stamp: number): Promise<boolean> => {
    let row = await context.db.projectRepositories.findFirst({ consistency: "primary", where: { _id: repoId } });

    for (let attempt = 0; attempt < DEFAULT_PICK_ATTEMPTS && row; attempt += 1) {
        if ((row.defaultAt ?? 0) >= stamp) {
            return true;
        }

        const result = await context.db.patchIf("projectRepositories", repoId, { patch: { defaultAt: stamp }, where: { defaultAt: row.defaultAt ?? null } });

        if (result.applied) {
            return true;
        }

        row = result.doc as Doc<"projectRepositories"> | null;
    }

    if (!row) {
        return false;
    }

    // Still under this claim after every attempt: picks keep landing between the read and the write. Say so, rather
    // than report a default that was not written.
    throw new LunoraError("CONFLICT", "The default repository changed meanwhile; try again.");
};

/** Stamps a repo as its project's default with a stamp of its own (`claimDefaultStamp`): the latest claim wins. */
export const stampDefault = async (context: MutationCtx, repo: Doc<"projectRepositories">, owner: ProjectOwner): Promise<boolean> =>
    await applyDefaultStamp(context, repo._id, await claimDefaultStamp(context, repo, owner));

/**
 * Makes one repo the default a run picker preselects: one row written besides the project's counter, the latest pick
 * wins (`withDefault`). Like an add, it refuses while the project is being deleted, and a counter it wrote for a
 * project deleted meanwhile is taken back, so none outlives its project.
 */
export const setDefaultProjectRepo = authMutation
    .use(rateLimit("projects/update"))
    .input({ repoId: v.id("projectRepositories") })
    .output(v.null())
    .mutation(async ({ args, ctx: context }) => {
        const repo = await editableRepo(context, args.repoId as Id<"projectRepositories">, context.user.userId);
        // The owner and organization the counter copies, from the project as it is now, not the row's copy of them.
        const project = await systemDb(context).projects.findFirst({ consistency: "primary", where: { _id: repo.projectId } });

        if (!project || (await deleteUnderway(context, repo.projectId))) {
            throw new LunoraError("NOT_FOUND", "Repository not found");
        }

        const stamped = await stampDefault(context, repo, { organizationId: project.organizationId, userId: project.userId });
        const current = await systemDb(context).projects.findFirst({ consistency: "primary", where: { _id: repo.projectId } });

        if (!current || (await deleteUnderway(context, repo.projectId))) {
            const counter = await context.db.projectRepositories.findFirst({
                consistency: "primary",
                where: { projectId: repo.projectId, url: DEFAULT_COUNTER_URL },
            });

            if (counter) {
                await takeBack(context, counter._id);
            }

            throw new LunoraError("NOT_FOUND", "Repository not found");
        }

        if (!stamped) {
            throw new LunoraError("NOT_FOUND", "Repository not found");
        }

        return null;
    });

/** Whose a project is, as its repository rows copy it: account deletion erases by `userId`, an organization's by `organizationId`. */
interface ProjectOwner {
    organizationId?: string;
    userId?: string;
}

/** Renews a delete's marker with a stamp after the one it holds, so each delete's stamp is its own. */
const renewDeleteMarker = async (context: MutationCtx, marker: Doc<"projectRepositories">): Promise<number> => {
    const stamp = Math.max(context.now, (marker.deletingAt ?? 0) + 1);

    await context.db.patch("projectRepositories", marker._id, { deletingAt: stamp });

    return stamp;
};

/**
 * Writes (or renews) the marker of a project delete in progress, stamped like the project's rows so a sweep reaches it.
 * Returns this delete's stamp: a renewal always stamps later than the marker held, even within one millisecond, so a
 * delete that fails takes back only its own stamp (`releaseDeleteMarker`), never one a later delete renewed.
 */
const markDeleteUnderway = async (context: MutationCtx, projectId: Id<"projects">, { organizationId, userId }: ProjectOwner): Promise<number> => {
    const readMarker = async () => await context.db.projectRepositories.findFirst({ consistency: "primary", where: { projectId, url: DELETION_MARKER_URL } });
    const marker = await readMarker();

    if (marker) {
        return await renewDeleteMarker(context, marker);
    }

    try {
        await context.db.insert("projectRepositories", {
            createdAt: context.now,
            deletingAt: context.now,
            projectId,
            url: DELETION_MARKER_URL,
            ...(organizationId && { organizationId }),
            ...(userId && { userId }),
        });

        return context.now;
    } catch (error) {
        if (!isUniqueViolation(error)) {
            throw error;
        }

        // A second delete of the same project (a double click) wrote the marker first: renew it with a stamp of our own.
        const written = await readMarker();

        return written ? await renewDeleteMarker(context, written) : context.now;
    }
};

/** Removes the marker a delete wrote at `markedAt`; a marker renewed since by a later delete stays. */
const releaseDeleteMarker = async (context: MutationCtx, projectId: Id<"projects">, markedAt: number): Promise<void> => {
    const marker = await context.db.projectRepositories.findFirst({ consistency: "primary", where: { projectId, url: DELETION_MARKER_URL } });

    if (marker?.deletingAt === markedAt) {
        await context.db.delete("projectRepositories", marker._id);
    }
};

/**
 * Runs a project delete under its marker (`markDeleteUnderway`). A delete that fails takes the marker back before the
 * error goes on, so the project, still there, takes repositories again at once rather than after the marker's TTL. A
 * marker renewed by a later delete is left to it; one renewed by an earlier delete still running can be taken, which
 * costs nothing lasting: an add in that window is taken back once the project is gone (`addProjectRepo`), or erased
 * with it. Taking the marker back never hides the delete's own error.
 */
export const underDeleteMarker = async <T>(context: MutationCtx, projectId: Id<"projects">, owner: ProjectOwner, run: () => Promise<T>): Promise<T> => {
    const markedAt = await markDeleteUnderway(context, projectId, owner);

    try {
        return await run();
    } catch (error) {
        await releaseDeleteMarker(context, projectId, markedAt).catch((releaseError: unknown) => {
            context.log.event("projects.delete_marker_release_failed", { error: String(releaseError), projectId });
        });

        throw error;
    }
};

export const deleteProject = authMutation
    .use(rateLimit("projects/delete"))
    .input({
        moveThreadsToProjectId: v.optional(v.string().max(MAX_LENGTH.id)),
        projectId: v.id("projects"),
    })
    .output(v.object({ success: v.boolean() }))
    .mutation(async ({ args: { moveThreadsToProjectId, projectId }, ctx: context }) => {
        const { userId } = context.user;

        // Verify project exists and user has access
        const project = await context.runQuery(api.agent.projects.getProject, {
            projectId: projectId as Id<"projects">,
        });

        if (!project) {
            throw new LunoraError("NOT_FOUND", "Project not found");
        }

        if (project.userId && project.userId !== userId) {
            throwForbidden("Cannot delete another user's project");
        }

        // Threads may only be moved into another project of the caller's.
        if (moveThreadsToProjectId) {
            const target = await context.db.projects.findFirst({ where: { _id: context.db.asId("projects", moveThreadsToProjectId) } });

            if (!target || target.userId !== userId) {
                throw new LunoraError("NOT_FOUND", "Project not found");
            }
        }

        // Under a marker: an add from here on refuses, before and after its insert (`addProjectRepo`); a failed delete
        // takes the marker back.
        await underDeleteMarker(context, projectId as Id<"projects">, { organizationId: project.organizationId, userId: project.userId }, async () => {
            await context.runMutation(internal.agent.projects.deleteProject, {
                moveThreadsToProjectId: (moveThreadsToProjectId || undefined) as Id<"projects"> | undefined,
                projectId: projectId as Id<"projects">,
            });
        });
        // Erased with the project (`agent/projects.ts`, all but the marker), then everything left, the marker included. A
        // row left by a failure here carries the owner's `userId`, so account deletion erases it (`eraseProjectRepositoriesForUser`).
        await eraseProjectRepositories(context, projectId as Id<"projects">);

        context.log.event("projects.delete_project", { movedThreads: Boolean(moveThreadsToProjectId), projectId });

        return { success: true };
    });

export const pinProject = authMutation
    .use(rateLimit("projects/update"))
    .input({
        projectId: v.id("projects"),
    })
    .output(v.object({ success: v.boolean() }))
    .mutation(async ({ args: { projectId }, ctx: context }) => {
        const { userId } = context.user;

        // Verify project exists and user has access
        const project = await context.runQuery(api.agent.projects.getProject, {
            projectId: projectId as Id<"projects">,
        });

        if (!project) {
            throw new LunoraError("NOT_FOUND", "Project not found");
        }

        if (project.userId && project.userId !== userId) {
            throwForbidden("Cannot pin another user's project");
        }

        await context.runMutation(internal.agent.projects.pinProject, {
            projectId: projectId as Id<"projects">,
        });

        context.log.event("projects.pin_project", { projectId });

        return { success: true };
    });

export const unpinProject = authMutation
    .use(rateLimit("projects/update"))
    .input({
        projectId: v.id("projects"),
    })
    .output(v.object({ success: v.boolean() }))
    .mutation(async ({ args: { projectId }, ctx: context }) => {
        const { userId } = context.user;

        // Verify project exists and user has access
        const project = await context.runQuery(api.agent.projects.getProject, {
            projectId: projectId as Id<"projects">,
        });

        if (!project) {
            throw new LunoraError("NOT_FOUND", "Project not found");
        }

        if (project.userId && project.userId !== userId) {
            throwForbidden("Cannot unpin another user's project");
        }

        await context.runMutation(internal.agent.projects.unpinProject, {
            projectId: projectId as Id<"projects">,
        });

        context.log.event("projects.unpin_project", { projectId });

        return { success: true };
    });

export const moveThreadToProject = authMutation
    .use(rateLimit("projects/update"))
    .input({
        projectId: v.optional(v.id("projects")),
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.object({ success: v.boolean() }))
    .mutation(async ({ args: { projectId, threadId, unlockProof }, ctx: context }) => {
        const { userId } = context.user;

        // Fetch thread and project in parallel for better performance
        const [, project] = await Promise.all([
            requireOwnedThread(context, threadId as Id<"threads">, userId, unlockProof),
            projectId ? context.runQuery(api.agent.projects.getProject, { projectId: projectId as Id<"projects"> }) : Promise.resolve(null),
        ]);

        if (projectId) {
            // Verify project exists and user has access
            if (!project) {
                throw new LunoraError("NOT_FOUND", "Project not found");
            }

            if (project.userId && project.userId !== userId) {
                throwForbidden("Cannot move thread to another user's project");
            }

            await context.runMutation(internal.agent.threads.moveThreadToProject, {
                projectId: projectId as Id<"projects">,
                threadId: threadId as Id<"threads">,
            });
        } else {
            await context.runMutation(internal.agent.threads.removeThreadFromProject, {
                threadId: threadId as Id<"threads">,
            });
        }

        context.log.event("projects.move_thread_to_project", { projectId: projectId ?? null, threadId });

        return { success: true };
    });

export const listThreadsByProject = authQuery
    .input({
        paginationOpts: v.object({
            cursor: v.union(v.string().max(MAX_LENGTH.cursor), v.null()),
            endCursor: v.optional(v.union(v.string().max(MAX_LENGTH.cursor), v.null())),
            id: v.optional(v.number()),
            numItems: v.number(),
        }),
        projectId: v.id("projects"),
    })
    .query(async ({ args: { paginationOpts, projectId }, ctx: context }) => {
        const { userId } = context.user;

        // Verify project exists and user has access
        const project = await context.runQuery(api.agent.projects.getProject, {
            projectId: projectId as Id<"projects">,
        });

        if (!project) {
            throw new LunoraError("NOT_FOUND", "Project not found");
        }

        if (project.userId && project.userId !== userId) {
            throwForbidden("Cannot access another user's project");
        }

        return await context.runQuery(api.agent.projects.listThreadsByProject, {
            paginationOpts,
            projectId: projectId as Id<"projects">,
        });
    });

export const updateProjectOrder = authMutation
    .use(rateLimit("projects/update"))
    .input({
        projectOrders: v.array(v.object({ order: v.number(), projectId: v.string().max(MAX_LENGTH.id) })),
    })
    .output(v.object({ success: v.boolean() }))
    .mutation(async ({ args: { projectOrders }, ctx: context }) => {
        const { userId } = context.user;

        // Batch verify all projects belong to the user first
        const projectVerificationPromises = projectOrders.map(({ projectId }) =>
            context.runQuery(api.agent.projects.getProject, { projectId: projectId as Id<"projects"> }),
        );
        const projects = await Promise.all(projectVerificationPromises);

        // Filter to only projects owned by the user and update them in parallel
        const updatePromises = projectOrders
            .map(({ order, projectId }, index) => {
                const project = projects[index];

                if (project && project.userId === userId) {
                    return context.runMutation(internal.agent.projects.updateProjectOrder, {
                        projectOrders: [{ order, projectId: projectId as Id<"projects"> }],
                    });
                }

                return null;
            })
            .filter((promise): promise is Promise<any> => promise !== null);

        await Promise.all(updatePromises);

        context.log.event("projects.update_project_order", { requestedCount: projectOrders.length, updatedCount: updatePromises.length });

        return { success: true };
    });
