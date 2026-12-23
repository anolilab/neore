/**
 * What the owner lets one member do with a project's team notes (`projectNoteGrants`). The owner's own level is not settable, and
 * only the owner raises or lowers anyone's. A grant is bound to the member row it was set for, so a member who left and came back
 * does not get an old level back (`access.ts`).
 *
 * Budget: access 3 + member 1 + grant 1 + write 3 (4 where an earlier membership's row is replaced) + state ensure 0-2 + bumps 6 = 17.
 */
import { LunoraError } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { getMemberByOrganizationAndUser } from "../auth/lib/better-auth-queries";
import { isUniqueViolation } from "../lib/error-helpers";
import { systemDb } from "../lib/rls/scope";
import type { NoteAccess } from "./access";
import { type NoteLevel, PROJECT_NOTE_REFUSALS } from "./limits";
import { noteRefusal } from "./text";
import { bumpNoteRevision, ensureNoteState } from "./notes";

/**
 * Sets the level of the member `userId`, or with no `level` takes the grant away so the project's default applies again. Returns
 * the level now in force as the grant, or `null` when none is. The caller is the project's owner (`access.manage`), and the
 * target a current member of the project's organization read on the primary.
 */
export const setMemberLevel = async (
    ctx: MutationCtx,
    access: NoteAccess,
    target: { level?: NoteLevel; userId: string },
): Promise<Pick<Doc<"projectNoteGrants">, "level" | "updatedAt"> | null> => {
    const { project } = access;

    if (!project.organizationId) {
        throw noteRefusal(PROJECT_NOTE_REFUSALS.STATE_STALE, "Team notes belong to a project of an organization.");
    }

    if (target.userId === project.userId) {
        throw new LunoraError("BAD_REQUEST", "The owner's own level cannot be set");
    }

    const member = await getMemberByOrganizationAndUser(ctx, project.organizationId, target.userId, "primary");

    if (member === null) {
        throw new LunoraError("NOT_FOUND", "Member not found");
    }

    let state = await ensureNoteState(ctx, access);
    const db = systemDb(ctx);
    const existing = await db.projectNoteGrants.findFirst({ consistency: "primary", where: { projectId: project._id, userId: target.userId } });

    state = await bumpNoteRevision(ctx, state);

    let result: Pick<Doc<"projectNoteGrants">, "level" | "updatedAt"> | null = null;

    if (target.level === undefined) {
        if (existing) {
            await db.delete("projectNoteGrants", existing._id);
        }
    } else {
        const fields = {
            level: target.level,
            memberId: String(member._id),
            organizationId: project.organizationId,
            ownerId: project.userId!,
            updatedAt: ctx.now,
        };

        if (existing && existing.memberId === fields.memberId) {
            const { applied } = await db.patchIf("projectNoteGrants", existing._id, { patch: fields, where: { updatedAt: existing.updatedAt } });

            if (!applied) {
                throw new LunoraError("CONFLICT", "The member's level was changed meanwhile. Reload it and try again.");
            }
        } else {
            // The row of an earlier membership is replaced, never rewritten: the clean-up deletes such a row by its id (`sweep.ts`),
            // and must not take the new level with it.
            if (existing) {
                await db.delete("projectNoteGrants", existing._id);
            }

            try {
                await db.insert("projectNoteGrants", { ...fields, projectId: project._id, userId: target.userId });
            } catch (error) {
                if (isUniqueViolation(error)) {
                    throw new LunoraError("CONFLICT", "The member's level was changed meanwhile. Reload it and try again.");
                }

                throw error;
            }
        }

        result = { level: target.level, updatedAt: ctx.now };
    }

    await bumpNoteRevision(ctx, state);

    ctx.log.event("project_notes.level", {
        actorId: project.userId,
        level: target.level ?? "default",
        projectId: project._id,
        subjectId: target.userId,
    });

    return result;
};
