/**
 * The account guidance one `/hosts/send` carries to a coding agent on a paired computer (`docs/agents/acp-context.md`). The composer
 * (`host-context.ts`) is a pure function; this reads the rows it needs and decides, cheaply, whether a send needs it at all.
 *
 * Inert for everyone but a computer whose owner switched sharing on (`isContextCapable`): nothing below that check is read.
 * A session is told the guidance once, and again when it changed: a stamp read from cheap rows (the skills cache token, the sender's
 * choice of skills for the project, the project and, where its team notes are on, their revision and the sender's level) decides whether
 * to compose, and the digest of the text decides whether to send. The text is people's own and is never logged or stored: only counts,
 * sizes, the digest and the stamp leave this module.
 */
import type { Doc } from "../../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../../_generated/server";
import { hasRefusedCharacter } from "../../devices/lib/acp-call";
import { utf8Length } from "../../devices/lib/signing";
import { isContextCapable } from "../../devices/lib/state";
import { readGeneration } from "../../lib/action-cache";
import { sha256Hex } from "../../lib/crypto";
import { logger } from "../../lib/logger";
import { isDeviceInScope, resolveThreadProject } from "../../devices/lib/scope";
import { hostTeamNotes, hostTeamNotesKey } from "../../project-notes/host";
import { mayEditProject } from "../../projects/edit-access";
import { readableProject } from "../../projects/functions";
import { readProjectRuleFiles } from "../../projects/rule-file-rows";
import { readRunSkillChoice } from "../../projects/run-skill-choice";
import { SKILLS_CACHE_NAME } from "../../skills/cache";
import { ownEnabledSkills } from "../../skills/own-enabled";
import { contextStampOf } from "./context-stamp";
import { HOST_CONTEXT_MAX_BYTES, HOST_CONTEXT_RECHECK_MS, HOST_CONTEXT_SKILL_READ_BYTES } from "./constants";
import { composeHostContext, hostContextAllowed, type HostContextEntry, type HostContextResult, type HostContextSkill } from "./host-context";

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
const skillsToTell = async (ctx: MutationCtx | QueryCtx, userId: string, chosen: string[] | null): Promise<HostContextSkill[] | null> => {
    const skills = await ownEnabledSkills(ctx, userId, HOST_CONTEXT_SKILL_READ_BYTES, chosen);

    if (skills === null) {
        return null;
    }

    return skills.map((skill) => {
        return {
            description: skill.description,
            enabled: true,
            instructions: skill.instructions,
            name: skill.name,
            ...(skill.othersWroteAt !== undefined && { othersWroteAt: skill.othersWroteAt }),
            slug: skill.slug,
            source: { type: skill.source.type },
            userId: skill.userId,
            visibility: skill.visibility,
        };
    });
};

/** What decides whether the guidance changed, and the rows to read it from: cheap reads, all from the primary. */
const guidanceSources = async (ctx: MutationCtx | QueryCtx, thread: Doc<"threads">, userId: string, now: number) => {
    // An organization-filed thread gets no personal skills, so the skills token is not part of what it is told.
    const filed = Boolean(thread.organizationId);
    // Every read the decision rests on comes from the primary: a replica that has not seen an edit would make the stamp look unchanged, and
    // the digest it then recorded would hide the edit until the stamp next moved.
    const project = thread.projectId ? await readableProject(ctx, thread.projectId, userId, { primary: true }) : null;
    // Rule files of an organization's project are its owner's text: sent to the owner alone, and not once they hold a member's accepted
    // suggestion (`ruleFilesByOthersAt`).
    const owns = project !== null && mayEditProject(project, userId) && project.ruleFilesByOthersAt === undefined;
    const generation = filed ? "-" : await readGeneration(ctx, SKILLS_CACHE_NAME, userId, now, { primary: true });
    // The sender's own choice of skills for the chat's project: ticking or unticking one moves the stamp.
    const chosenSkills = filed ? null : await readRunSkillChoice(ctx, { threadId: thread._id, userId });
    // The sender's own team notes, by their level, for the project's owner and members alike, unlike its rule files; and only to a
    // thread filed under the project's organization, whose cap on coding agents this send has been held to.
    const notes = project && project.organizationId === thread.organizationId ? await hostTeamNotesKey(ctx, project._id, userId) : undefined;
    const stamp = contextStampOf({
        generation,
        ...(notes && { notes: notes.stamp }),
        owns,
        projectId: project?._id ?? "",
        projectUpdatedAt: project?.updatedAt ?? 0,
        ...(chosenSkills && { skills: await sha256Hex(chosenSkills.join(" ")) }),
    });

    return { chosenSkills, filed, notes, owns, project, stamp };
};

/** The guidance as it is now, read whole: `null` when the skills are more text than one transaction may read. */
const composeNow = async (
    ctx: MutationCtx | QueryCtx,
    sources: Awaited<ReturnType<typeof guidanceSources>>,
    args: { previousDigest?: string; thread: Doc<"threads">; userId: string },
): Promise<HostContextResult | null> => {
    const { chosenSkills, filed, notes, owns, project } = sources;
    const { previousDigest, thread, userId } = args;
    const skills = filed ? [] : await skillsToTell(ctx, userId, chosenSkills);

    if (skills === null) {
        return null;
    }

    return await composeHostContext({
        callerOwnsProject: owns,
        organizationId: thread.organizationId,
        previousDigest,
        ruleFiles: project && owns ? await readProjectRuleFiles(ctx, project, { primary: true }) : [],
        skills,
        teamNotes: project && notes ? await hostTeamNotes(ctx, project._id, userId, notes) : [],
        userId,
    });
};

/** Whether this computer may be told guidance in this thread at all: its owner's switch, the policy, and the projects it is limited to. */
const guidanceRefusalOf = async (
    ctx: MutationCtx | QueryCtx,
    device: Doc<"devices">,
    thread: Doc<"threads">,
    userId: string,
): Promise<"off" | "other_projects" | undefined> => {
    if (!isContextCapable(device) || !(await hostContextAllowed(ctx, thread.organizationId))) {
        return "off";
    }

    // The computer may have been limited to other projects: a project's rule files and the account's skills go only where the computer may work
    // on that project (the claim checks it again, so a change after this send was queued cannot authorize delivery).
    return isDeviceInScope(device, await resolveThreadProject(ctx, thread, userId, [device], { primary: true })) ? undefined : "other_projects";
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

        if (!device || (await guidanceRefusalOf(ctx, device, thread, userId)) !== undefined) {
            return undefined;
        }

        const sources = await guidanceSources(ctx, thread, userId, now);
        const { stamp } = sources;
        const checkedAt = session.contextCheckedAt ?? session.contextSentAt ?? 0;

        if (session.contextStamp === stamp && now - checkedAt < HOST_CONTEXT_RECHECK_MS) {
            return undefined;
        }

        const composed = await composeNow(ctx, sources, { previousDigest: session.contextDigest, thread, userId });

        // More skill text than one transaction may read: the prompt goes without guidance, and the session's digest and stamp stay as they were.
        if (composed === null) {
            logger.warn("host context: the skills are too large to read with this send, sending the prompt without guidance");

            return undefined;
        }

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

/** What this thread's agent is told, for its owner to read: names and sizes, never the text. */
export interface HostContextPreview {
    /** When the session's agent was last told anything of it. */
    deliveredAt?: number;
    entries: Omit<HostContextEntry, "redacted">[];
    omitted: { bytes: number; kind: HostContextEntry["kind"]; name: string; reason: "pattern" | "size" }[];
    /**
     * `current`: the agent holds what is listed. `pending`: the next message carries it, or its change. `withdrawn`: the agent was told that
     * earlier guidance no longer applies. `empty`: there is nothing to tell. The rest say why nothing is told: `off` (this computer does not
     * share it, or its app is too old), `other_projects` (the computer is limited to others), `too_large` (the skills are too much to read).
     */
    state: "current" | "empty" | "off" | "other_projects" | "pending" | "too_large" | "withdrawn";
}

/** The preview of a thread, from the same rows and by the same composer as a send. Reads whole skill rows: for a person who asked. */
export const previewGuidance = async (
    ctx: QueryCtx,
    args: { device: Doc<"devices">; session: Doc<"acpSessions">; thread: Doc<"threads">; userId: string },
    now: number,
): Promise<HostContextPreview> => {
    const { device, session, thread, userId } = args;
    const delivered = session.contextSentAt === undefined ? {} : { deliveredAt: session.contextSentAt };
    const nothing = (state: HostContextPreview["state"]): HostContextPreview => {
        return { ...delivered, entries: [], omitted: [], state };
    };
    const refusal = await guidanceRefusalOf(ctx, device, thread, userId);

    if (refusal !== undefined) {
        return nothing(refusal);
    }

    const composed = await composeNow(ctx, await guidanceSources(ctx, thread, userId, now), { previousDigest: session.contextDigest, thread, userId });

    if (composed === null) {
        return nothing("too_large");
    }

    const isEmpty = composed.sent.length === 0 && composed.omitted.length === 0;
    let state: HostContextPreview["state"] = session.contextDigest === composed.digest ? "current" : "pending";

    if (isEmpty) {
        if (session.contextDigest === undefined) {
            state = "empty";
        } else if (state === "current") {
            state = "withdrawn";
        }
    }

    return {
        ...delivered,
        entries: composed.sent.map(({ bytes, kind, name }) => {
            return { bytes, kind, name };
        }),
        omitted: composed.omitted.map(({ bytes, kind, name, reason }) => {
            return { bytes, kind, name, reason };
        }),
        state,
    };
};
