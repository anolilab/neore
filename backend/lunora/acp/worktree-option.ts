/**
 * Reading and setting the project's worktree option (`acp/lib/worktree-option.ts`). A personal project's option is its owner's, set on its
 * row; an organization project's is the caller's own, set on their settings, whoever owns the project. Nothing here starts anything: a start
 * reads the option itself, in the transaction that starts (`remote.ts#startHostSessionFor`).
 */
import { LunoraError, v } from "lunorash/server";

import { setProjectHostWorktrees } from "../agent/table-writes";
import { saveUserSettings } from "../auth/lib/preference-writes";
import { authMutation, authQuery, rateLimit } from "../lib/crpc";
import { mayEditProject } from "../projects/edit-access";
import { readableProject } from "../projects/functions";
import { MAX_PROJECT_WORKTREE_OPTIONS, worktreeOptionOf } from "./lib/worktree-option";

/** `error.data.code` of a choice refused because the person already keeps the most options. */
export const WORKTREE_OPTION_FULL = "WORKTREE_OPTION_FULL";

/** Whether new coding-agent threads in the project start in their own worktree, for the caller. False for a project they cannot read. */
export const getProjectWorktreeOption = authQuery
    .input({ projectId: v.id("projects") })
    .output(v.boolean())
    .query(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        const project = await readableProject(ctx, args.projectId, userId);

        if (!project) {
            return false;
        }

        // Only an organization project reads the caller's settings: a personal project's option is on its row.
        const settings = project.organizationId ? await ctx.db.userSettings.findFirst({ where: { userId } }) : null;

        return worktreeOptionOf(project, settings);
    });

/**
 * Turns the option on or off. A personal project: its owner only (the rule of `updateProject`), anyone else is told the project does not
 * exist. An organization project: any current member, for themselves only; the organization they chose it in is stored with the choice.
 */
export const setProjectWorktreeOption = authMutation
    .use(rateLimit("projects/update"))
    .input({ enabled: v.boolean(), projectId: v.id("projects") })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const { userId } = ctx.user;
        // From the primary: who may change it rests on the authoritative row and on a membership revoked a moment ago.
        const project = await readableProject(ctx, args.projectId, userId, { primary: true });

        if (!project) {
            throw new LunoraError("NOT_FOUND", "Project not found");
        }

        const organizationId = project.organizationId || undefined;

        if (organizationId === undefined) {
            if (!mayEditProject(project, userId)) {
                throw new LunoraError("NOT_FOUND", "Project not found");
            }

            if (!(await setProjectHostWorktrees(ctx.db, project, args.enabled))) {
                throw new LunoraError("CONFLICT", "The project changed while this was saved. Try again.");
            }

            ctx.log.event("acp.set_project_worktree_option", { enabled: args.enabled, scope: "project" });

            return null;
        }

        const settings = await ctx.db.userSettings.findFirst({ where: { userId } });
        const kept = Object.entries(settings?.projectWorktrees ?? {}).filter(([key]) => key !== project._id);

        if (args.enabled && kept.length >= MAX_PROJECT_WORKTREE_OPTIONS) {
            throw new LunoraError("BAD_REQUEST", "Too many projects have this turned on. Turn it off in one first.", { data: { code: WORKTREE_OPTION_FULL } });
        }

        const entries = Object.fromEntries(args.enabled ? [...kept, [project._id, organizationId]] : kept);

        // Nothing stored and nothing to store: no settings row is made for a choice that is already off.
        if (settings !== null || args.enabled) {
            await saveUserSettings(ctx.db, settings, userId, { projectWorktrees: entries }, ctx.user.activeOrganization?.id ?? null);
        }

        ctx.log.event("acp.set_project_worktree_option", { enabled: args.enabled, scope: "member" });

        return null;
    });
