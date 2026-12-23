/**
 * The owner's switch and default level for a project's team notes (`projectNoteState`).
 *
 * Off until the owner turns it on. Turning it on for a project that moved to another organization rewrites the state row's copies
 * of the organization and the owner in the same guarded write, then queues the rows' own copies for a paged re-stamp
 * (`jobs.ts`): until it finishes a note whose copy still names the old organization is served to nobody.
 *
 * Budget: access 3 + (state insert 2) + guarded patch 3 + queue 0 = 8.
 */
import { LunoraError } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { MutationCtx } from "../_generated/server";
import { isUniqueViolation } from "../lib/error-helpers";
import { systemDb } from "../lib/rls/scope";
import type { NoteAccess, NoteState } from "./access";
import { type NoteLevel, PROJECT_NOTE_REFUSALS } from "./limits";
import { noteRefusal } from "./text";

/**
 * Sets the switch, and the level members get without a grant of their own when given. The caller is the project's owner,
 * decided again here in the writing mutation. A write that finds the row changed since it was read is refused (CONFLICT): the
 * owner repeats it.
 */
export const setNotesEnabled = async (ctx: MutationCtx, access: NoteAccess, options: { defaultLevel?: NoteLevel; enabled: boolean }): Promise<NoteState> => {
    const { project, state } = access;

    if (state?.deletingAt) {
        throw new LunoraError("NOT_FOUND", "Project not found");
    }

    if (!project.organizationId) {
        throw noteRefusal(PROJECT_NOTE_REFUSALS.STATE_STALE, "Team notes belong to a project of an organization.");
    }

    const { organizationId } = project;
    const ownerId = project.userId!;

    const db = systemDb(ctx);

    if (state === null) {
        const fields = {
            defaultLevel: options.defaultLevel ?? ("read" as const),
            enabled: options.enabled,
            organizationId,
            ownerId,
            projectId: project._id,
            revision: 1,
        };

        try {
            const id = await db.insert("projectNoteState", fields);

            return { ...fields, _creationTime: ctx.now, _id: id } as NoteState;
        } catch (error) {
            if (!isUniqueViolation(error)) {
                throw error;
            }

            // Another first write made the row in between: the owner repeats.
            throw new LunoraError("CONFLICT", "The team notes were changed meanwhile. Reload them and try again.");
        }
    }

    const moved = state.organizationId !== organizationId;
    const patch = {
        enabled: options.enabled,
        revision: state.revision + 1,
        ...(options.defaultLevel !== undefined && { defaultLevel: options.defaultLevel }),
        ...(moved && { organizationId }),
        ...(state.ownerId !== ownerId && { ownerId }),
    };
    const { applied } = await db.patchIf("projectNoteState", state._id, { patch, where: { revision: state.revision } });

    if (!applied) {
        throw new LunoraError("CONFLICT", "The team notes were changed meanwhile. Reload them and try again.");
    }

    // Whenever the notes are turned on, not only on the call that saw the move: a hand-off that failed after the state row was
    // written leaves the state naming the project's organization already, and the owner's repeat is what finishes the re-stamp.
    if (moved || options.enabled) {
        // Idempotent and paged (rows that already match are left alone): a failed hand-off to the scheduler throws to the caller, who
        // repeats the call.
        await ctx.scheduler.runAfter(0, internal.project_notes.jobs.restampProjectNotes, { organizationId, projectId: project._id });
    }

    return { ...state, ...patch };
};
