/**
 * Who may do what with a project's team notes: the one place a level is decided, re-read at each use.
 *
 * Row-level security is only defence in depth under this (`lib/rls/policies.ts`): the rows' own `ownerId`, `authorId` and
 * `organizationId` are copies for erasure and never decide access. A write reads the level here first and writes last: a
 * `.global()` write does not roll back with a later failure.
 *
 * Statements a call costs (`.global()` reads, one each): the owner 3 (project twice, state); a member 6 (project twice, the member
 * row, the member row again for its id, state, grant).
 */
import type { Doc, Id } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { getMemberByOrganizationAndUser } from "../auth/lib/better-auth-queries";
import { systemDb } from "../lib/rls/scope";
import type { StoredRow } from "../lib/stored-row";
import { readableProject } from "../projects/functions";
import type { NoteLevel } from "./limits";

type NoteProject = StoredRow<Doc<"projects">>;

export type NoteState = StoredRow<Doc<"projectNoteState">>;

export interface NoteAccess {
    /** An admin is writing as the caller: what they write is not wholly the caller's (`notes.ts#isWhollyBy`). */
    byImpersonator?: boolean;
    /** What the caller may do with the notes. `hidden` answers like a project with no notes. */
    level: NoteLevel;
    /** The project's owner, who alone changes the switch, the defaults and the levels. */
    manage: boolean;
    /** The project, as the caller's check read it on the primary. */
    project: NoteProject;
    /** Whether the notes are on for this project's members: the state row is live and its switch is on. */
    serving: boolean;
    /** The project's state row as stored (live or not), or `null` before the owner first used the notes. Never handed to a client. */
    state: NoteState | null;
}

/**
 * The state row, only while it still describes the project: not marked for deletion, and its copies of the organization and the
 * owner equal the project's now. A project that moved to another organization, or changed hands, serves nothing until its owner
 * turns the notes on again.
 */
export const liveNoteState = (state: NoteState | null, project: Pick<NoteProject, "organizationId" | "userId">): NoteState | null =>
    state !== null && !state.deletingAt && state.organizationId === project.organizationId && state.ownerId === project.userId ? state : null;

/** The state row of `projectId` from the primary, past row-level security: an access decision, never handed back as a row. */
const readNoteState = async (context: QueryCtx | MutationCtx, projectId: Id<"projects">): Promise<NoteState | null> =>
    (await systemDb(context).projectNoteState.findFirst({ consistency: "primary", where: { projectId } })) as NoteState | null;

/**
 * The caller's access to the notes of `projectId`, or `null` when they cannot read the project at all (answered like a missing
 * one). Read on the primary: a member removed a moment ago, or a project moved, must not be admitted by a lagging replica.
 *
 * 1. The project must be readable by its owner or a CURRENT member of its organization (`readableProject`).
 * 2. The owner of a project always holds `edit` and `manage`, with the switch off too and after a move to another organization or none.
 * 3. A project with no owner or no organization, or whose state is absent, off, being deleted or stale, gives a member `hidden`.
 * 4. Otherwise the caller's grant, honoured only for the same organization and the member row it was set for; else the default.
 *    A member removed and added again is a new member row, so an old grant never comes back, whether or not a sweep has run.
 *
 * Membership alone grants nothing beyond the default the owner chose when turning the notes on. An organization role and a
 * platform administrator are not special here.
 */
export const noteAccessOf = async (context: QueryCtx | MutationCtx, projectId: Id<"projects">, userId: string): Promise<NoteAccess | null> => {
    const project = await readableProject(context, projectId, userId, { primary: true });

    if (!project) {
        return null;
    }

    if (!project.userId) {
        return { level: "hidden", manage: false, project, serving: false, state: null };
    }

    // The owner always holds `edit` and `manage`, with the switch off and when the project moved to another organization or to
    // none: they can still open and retire what is there, and a write that needs an organization refuses by itself.
    if (project.userId === userId) {
        const owned = await readNoteState(context, projectId);

        return { level: "edit", manage: true, project, serving: liveNoteState(owned, project) !== null && owned?.enabled === true, state: owned };
    }

    if (!project.organizationId) {
        return { level: "hidden", manage: false, project, serving: false, state: null };
    }

    const stored = await readNoteState(context, projectId);
    const state = liveNoteState(stored, project);
    const serving = state !== null && state.enabled;

    const hidden: NoteAccess = { level: "hidden", manage: false, project, serving: false, state: stored };

    if (state === null || !serving) {
        return hidden;
    }

    const member = await getMemberByOrganizationAndUser(context, project.organizationId, userId, "primary");

    if (member === null) {
        return hidden;
    }

    const grant = await systemDb(context).projectNoteGrants.findFirst({ consistency: "primary", where: { projectId, userId } });
    const honoured = grant !== null && grant.organizationId === project.organizationId && grant.memberId === String(member._id);

    return { level: honoured ? grant.level : state.defaultLevel, manage: false, project, serving, state: stored };
};

/** Whether the notes are visible to the caller at all: the project reads and the level is not `hidden` (the owner always sees them). */
export const mayOpenNotes = (access: NoteAccess | null): access is NoteAccess => access !== null && (access.manage || access.level !== "hidden");
