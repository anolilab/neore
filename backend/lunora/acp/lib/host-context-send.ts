/**
 * The account guidance one `/hosts/send` carries to a coding agent on a paired computer (`docs/agents/acp-context.md`). The composer
 * (`host-context.ts`) is a pure function; this reads the rows it needs and decides, cheaply, whether a send needs it at all.
 *
 * Inert for everyone but a computer whose owner switched sharing on (`isContextCapable`): nothing below that check is read.
 * A session is told the guidance once, and again when it changed: a stamp read from cheap rows (the skills cache token, the
 * project and, where its team notes are on, their revision and the sender's level) decides whether to compose, and the digest of
 * the text decides whether to send. The text is people's own and is never logged or stored: only counts, sizes, the digest and
 * the stamp leave this module.
 */
import type { Doc } from "../../_generated/dataModel";
import type { MutationCtx } from "../../_generated/server";
import { hasRefusedCharacter } from "../../devices/lib/acp-call";
import { utf8Length } from "../../devices/lib/signing";
import { isContextCapable } from "../../devices/lib/state";
import { readGeneration } from "../../lib/action-cache";
import { logger } from "../../lib/logger";
import { isDeviceInScope, resolveThreadProject } from "../../devices/lib/scope";
import { hostTeamNotes, hostTeamNotesKey } from "../../project-notes/host";
import { mayEditProject } from "../../projects/edit-access";
import { readableProject } from "../../projects/functions";
import { readProjectRuleFiles } from "../../projects/rule-file-rows";
import { SKILLS_CACHE_NAME } from "../../skills/cache";
import { ownEnabledSkills } from "../../skills/own-enabled";
import { contextStampOf } from "./context-stamp";
import { HOST_CONTEXT_MAX_BYTES, HOST_CONTEXT_RECHECK_MS, HOST_CONTEXT_SKILL_READ_BYTES } from "./constants";
import { composeHostContext, hostContextAllowed, type HostContextSkill } from "./host-context";

/** What a turn does with the guidance. `text` is `""` when the session already has it: only the stamp is recorded. */
export interface HostContextForTurn {
    digest: string;
    stamp: string;
    /** The guidance holds an imported skill or a team note: the call is signed tainted when it carries the text. */
    tainted: boolean;
    text: string;
}

/**
 * The composer's view of the caller's own enabled skills: the fields it reads and no others. Each row is a `.global()` read charged
 * whole, so this runs only when the stamp differs, and `null` when the rows read passed their share of the transaction's budget.
 */
const skillsToTell = async (ctx: MutationCtx, userId: string): Promise<HostContextSkill[] | null> => {
    const skills = await ownEnabledSkills(ctx, userId, HOST_CONTEXT_SKILL_READ_BYTES);

    if (skills === null) {
        return null;
    }

    return skills.map((skill) => {
        return {
            description: skill.description,
            enabled: true,
            instructions: skill.instructions,
            name: skill.name,
            slug: skill.slug,
            source: { type: skill.source.type },
            userId: skill.userId,
            visibility: skill.visibility,
        };
    });
};

/**
 * The guidance this turn carries, or `undefined` when the send goes out as it is: the computer does not take guidance, the session
 * holds the current one (its stamp is unchanged and was confirmed within {@link HOST_CONTEXT_RECHECK_MS}), or the text cannot be
 * composed validly (the person's message is never held back for it).
 *
 * The stamp reads the skills token (one `actionCache` row, bumped by every skill write) and the thread's project (its `updatedAt`, which
 * a rule-file save and every project update bump); the rule row itself is a whole-row `.global()` read and is read only when the stamp
 * differs, so it cannot be part of the stamp.
 */
export const hostContextForTurn = async (
    ctx: MutationCtx,
    args: { session: Doc<"acpSessions">; thread: Doc<"threads">; userId: string },
    now: number,
): Promise<HostContextForTurn | undefined> => {
    const { session, thread, userId } = args;

    // Guidance is an addition to the person's message, not a condition of it: whatever fails while deciding or composing it, including every
    // read below, sends the typed prompt without it and records nothing.
    try {
        const device = await ctx.db.devices.findFirst({ where: { _id: session.deviceId, userId } });

        if (!device || !isContextCapable(device) || !(await hostContextAllowed(ctx, thread.organizationId))) {
            return undefined;
        }

        // The computer may have been limited to other projects: a project's rule files and the account's skills go only where the computer may work
        // on that project (the claim checks it again, so a change after this send was queued cannot authorize delivery).
        if (!isDeviceInScope(device, await resolveThreadProject(ctx, thread, userId, [device], { primary: true }))) {
            return undefined;
        }

        // An organization-filed thread gets no personal skills, so the skills token is not part of what it is told.
        const filed = Boolean(thread.organizationId);
        // Every read the decision rests on comes from the primary: a replica that has not seen an edit would make the stamp look unchanged, and
        // the digest it then recorded would hide the edit until the stamp next moved.
        const project = thread.projectId ? await readableProject(ctx, thread.projectId, userId, { primary: true }) : null;
        // Rule files of an organization's project are its owner's text: sent to the owner alone.
        const owns = project !== null && mayEditProject(project, userId);
        const generation = filed ? "-" : await readGeneration(ctx, SKILLS_CACHE_NAME, userId, now, { primary: true });
        // The sender's own team notes, by their level, for the project's owner and members alike, unlike its rule files; and only to a
        // thread filed under the project's organization, whose cap on coding agents this send has been held to.
        const notes = project && project.organizationId === thread.organizationId ? await hostTeamNotesKey(ctx, project._id, userId) : undefined;
        const stamp = contextStampOf({
            generation,
            ...(notes && { notes: notes.stamp }),
            owns,
            projectId: project?._id ?? "",
            projectUpdatedAt: project?.updatedAt ?? 0,
        });
        const checkedAt = session.contextCheckedAt ?? session.contextSentAt ?? 0;

        if (session.contextStamp === stamp && now - checkedAt < HOST_CONTEXT_RECHECK_MS) {
            return undefined;
        }

        const skills = filed ? [] : await skillsToTell(ctx, userId);

        // More skill text than one transaction may read: the prompt goes without guidance, and the session's digest and stamp stay as they were.
        if (skills === null) {
            logger.warn("host context: the skills are too large to read with this send, sending the prompt without guidance");

            return undefined;
        }

        const composed = await composeHostContext({
            callerOwnsProject: owns,
            organizationId: thread.organizationId,
            previousDigest: session.contextDigest,
            ruleFiles: project && owns ? await readProjectRuleFiles(ctx, project, { primary: true }) : [],
            skills,
            teamNotes: project && notes ? await hostTeamNotes(ctx, project._id, userId, notes) : [],
            userId,
        });

        ctx.log.event("acp.host_context", {
            bytes: composed.bytes,
            omitted: composed.omitted.length,
            sent: composed.sent.length,
            unchanged: composed.text === "",
        });

        // A text the computer would refuse, or one the call's own cap would, degrades to a send without the block: nothing is recorded, so the
        // next send tries again.
        if (composed.text !== "" && (hasRefusedCharacter(composed.text) || utf8Length(composed.text) > HOST_CONTEXT_MAX_BYTES)) {
            logger.warn("host context: the composed guidance cannot be sent, sending the prompt without it");

            return undefined;
        }

        return { digest: composed.digest, stamp, tainted: composed.tainted, text: composed.text };
    } catch (error) {
        logger.warn("host context: could not compose the guidance, sending the prompt without it", error);

        return undefined;
    }
};
