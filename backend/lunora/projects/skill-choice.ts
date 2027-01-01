/**
 * Which of their skills the chats of a project use, for the caller: kept, set and reset as the choice of servers is
 * (`projects/tool-choice.ts`), on `userSettings.projectSkillChoices`. Absent = every skill they have switched on. Each member chooses for
 * themselves, in a shared project too. `projects/run-skill-choice.ts` reads it for a run.
 */
import { LunoraError, v } from "lunorash/server";

import type { MutationCtx } from "../_generated/server";
import { saveUserSettings } from "../auth/lib/preference-writes";
import { authMutation, authQuery, rateLimit } from "../lib/crpc";
import { MAX_LENGTH } from "../lib/validators";
import { readableProject } from "./functions";
import { totalChars, withProjectEntry } from "./tool-choice";
import { MAX_PROJECT_SKILL_TOTAL_CHARS, MAX_PROJECT_SKILLS, MAX_PROJECT_TOOL_CHOICES, PROJECT_TOOL_CHOICE_FULL } from "./tool-choice-rules";

/** The caller's choice for a project: the skill ids, or `null` for none made (every skill). `null` too for a project they cannot read. */
export const getProjectSkillChoice = authQuery
    .input({ projectId: v.id("projects") })
    .output(v.union(v.array(v.string()), v.null()))
    .query(async ({ args, ctx }) => {
        const { userId } = ctx.user;

        if (!(await readableProject(ctx, args.projectId, userId))) {
            return null;
        }

        const settings = await ctx.db.userSettings.findFirst({ where: { userId } });

        return settings?.projectSkillChoices?.[args.projectId] ?? null;
    });

/** Sets the caller's own choice for a project they can read (`null` = every skill again). An id that names no skill of theirs keeps none. */
export const setProjectSkillChoice = authMutation
    .use(rateLimit("projects/update"))
    .input({ projectId: v.id("projects"), skillIds: v.union(v.array(v.string().max(MAX_LENGTH.id)).max(MAX_PROJECT_SKILLS), v.null()) })
    .output(v.null())
    .mutation(async ({ args, ctx }) => {
        const { userId } = ctx.user;

        if (ctx.user.impersonatedBy) {
            throw new LunoraError("FORBIDDEN", "Not available while acting as another person.");
        }

        // As for servers: a reset needs no access to the project, a list does, read on the primary.
        if (args.skillIds !== null && !(await readableProject(ctx, args.projectId, userId, { primary: true }))) {
            throw new LunoraError("NOT_FOUND", "Project not found");
        }

        const settings = await ctx.db.userSettings.findFirst({ where: { userId } });
        const skillIds = args.skillIds && [...new Set(args.skillIds)];
        const projectSkillChoices = await withProjectEntry(ctx, settings?.projectSkillChoices, args.projectId, skillIds);

        if (totalChars(projectSkillChoices) > MAX_PROJECT_SKILL_TOTAL_CHARS) {
            throw new LunoraError("BAD_REQUEST", "Too many skills are named across projects. Reset the choice in one first.", {
                data: { code: PROJECT_TOOL_CHOICE_FULL },
            });
        }

        if (settings !== null || skillIds) {
            await saveUserSettings(ctx.db, settings, userId, { projectSkillChoices }, ctx.user.activeOrganization?.id ?? null);
        }

        ctx.log.event("projects.set_skill_choice", { count: skillIds?.length ?? null });

        return null;
    });

/** Gives a project's copy the copier's own choice of skills for the original. Skipped when their choices are full: the copy is made anyway. */
export const copyProjectSkillChoice = async (ctx: Pick<MutationCtx, "db">, userId: string, fromProjectId: string, toProjectId: string): Promise<void> => {
    const settings = await ctx.db.userSettings.findFirst({ where: { userId } });
    const choices = settings?.projectSkillChoices;
    const chosen = choices?.[fromProjectId];

    if (!settings || !choices || !chosen || Object.keys(choices).length >= MAX_PROJECT_TOOL_CHOICES) {
        return;
    }

    const projectSkillChoices = { ...choices, [toProjectId]: chosen };

    if (totalChars(projectSkillChoices) <= MAX_PROJECT_SKILL_TOTAL_CHARS) {
        await saveUserSettings(ctx.db, settings, userId, { projectSkillChoices }, null);
    }
};
