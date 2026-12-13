/**
 * Skills an update sets aside before its creates (`update-apply.ts#setAsideChild`): a skill the new file drops, kept with its id, stats
 * and history while a create takes its slug and its place under the free limit. A set-aside skill carries `pluginSetAsideAt` and
 * `pluginSetAsideSlug` (the slug it held), holds a moved slug, and is left out of the
 * free-limit count only for its own install's plugin creates (`skills/create-skill.ts#insertSkill`).
 *
 * Whatever ends that state clears both fields through here: the normal removal (the row goes), a restore after a failed update or a
 * stopped one, an update that rewrites the skill, and every path that detaches a skill from its plugin.
 */
import { LunoraError } from "lunorash/server";

import type { Doc } from "../_generated/dataModel";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { patchRow } from "../lib/patch";

type Context = Pick<MutationCtx, "db">;

/** Skills restored, dropped or detached per call: each costs about nine global statements, and a call stays far inside the budget. */
export const SET_ASIDE_PER_CALL = 3;

/**
 * The slug a set-aside skill holds meanwhile. Cut at 40 characters with trailing hyphens removed, so it stays a valid slug
 * (`SLUG_REGEX`, at most 64 characters), and ended with a few characters of the skill's id so two skills that share a 40-character
 * prefix do not collide.
 */
export const setAsideSlug = (slug: string, now: number, skillId: string): string => {
    let end = Math.min(slug.length, 40);

    while (end > 0 && slug[end - 1] === "-") {
        end -= 1;
    }

    const unique = skillId
        .toLowerCase()
        .replaceAll(/[^a-z0-9]/g, "")
        .slice(-6);

    return `${slug.slice(0, end)}-aside-${now.toString(36)}${unique ? `-${unique}` : ""}`;
};

/** The slug a skill goes back to: the one it held before it was set aside when that is free, else the one it has. */
export const slugToRestore = async (ctx: Context, skill: Doc<"skills">): Promise<string> => {
    if (skill.pluginSetAsideAt === undefined || !skill.pluginSetAsideSlug) {
        return skill.slug;
    }

    // Only while the skill still holds the moved slug: an owner rename since then stays.
    if (skill.slug !== setAsideSlug(skill.pluginSetAsideSlug, skill.pluginSetAsideAt, skill._id)) {
        return skill.slug;
    }

    const holder = await ctx.db.skills.findFirst({ consistency: "primary", where: { slug: skill.pluginSetAsideSlug, userId: skill.userId } });

    return holder === null ? skill.pluginSetAsideSlug : skill.slug;
};

/**
 * Whether anyone rated the skill. Deleting its ratings costs two global statements each, so a plugin removal detaches a rated skill
 * (it stays as the person's own) rather than risk the statement budget.
 */
export const hasRatings = async (ctx: Pick<QueryCtx, "db">, skillId: Doc<"skills">["_id"]): Promise<boolean> => {
    const stats = await ctx.db.skillStats.findFirst({ consistency: "primary", where: { skillId } });

    // The count is patched after the rating row is written, so a rating row with no count yet still counts.
    return (stats?.ratingCount ?? 0) > 0 || (await ctx.db.skillRatings.findFirst({ consistency: "primary", where: { skillId } })) !== null;
};

/** The skill as the primary holds it now, or null when it is gone. */
export const currentSkill = (ctx: Context, skill: Doc<"skills">): Promise<Doc<"skills"> | null> =>
    ctx.db.skills.findFirst({ consistency: "primary", where: { _id: skill._id } });

/**
 * Writes `changes` to a skill only if its `updatedAt`, slug and text are still those of `current`: an edit, rename or share by the owner
 * on another shard since the read moves `updatedAt`, and a replace from the older row would undo it. The slug and text are compared too,
 * because a change in the same millisecond leaves `updatedAt` as it was. Returns false when the store refused the write.
 */
export const patchSkillIfCurrent = async (ctx: Context, current: Doc<"skills">, changes: object): Promise<boolean> => {
    try {
        await patchRow(
            ctx.db,
            "skills",
            current,
            changes,
            (previous) =>
                previous.updatedAt === current.updatedAt &&
                previous.slug === current.slug &&
                previous.name === current.name &&
                previous.description === current.description &&
                previous.instructions === current.instructions,
        );

        return true;
    } catch (error) {
        if (error instanceof Error && error.message.includes("denied by policy")) {
            return false;
        }

        throw error;
    }
};

/**
 * Detaches a skill from its plugin: the marker goes, and so does a set-aside mark (its old slug comes back when free). The one place
 * every detach path writes a skill through. The row is read again from the primary and written conditionally; a skill the owner
 * changed in between is read once more, and a second refusal throws CONFLICT so the step retries.
 */
export const detachSkill = async (ctx: Context, skill: Doc<"skills">): Promise<void> => {
    for (let attempt = 0; attempt < 2; attempt += 1) {
        const current = await currentSkill(ctx, skill);

        if (current === null) {
            return;
        }

        const slug = await slugToRestore(ctx, current);

        if (
            await patchSkillIfCurrent(ctx, current, { pluginInstallId: "", pluginMarker: "", pluginSetAsideAt: undefined, pluginSetAsideSlug: undefined, slug })
        ) {
            return;
        }
    }

    throw new LunoraError("CONFLICT", "The skill changed while it was detached from its plugin");
};
