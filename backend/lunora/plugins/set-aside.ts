/**
 * Skills an update sets aside before its creates (`update-apply.ts#setAsideChild`): a skill the new file drops, kept with its id, stats
 * and history while a create takes its slug and its place under the free limit. A set-aside skill carries `pluginSetAsideAt` and
 * `pluginSetAsideSlug` (the slug it held), holds a moved slug, and is left out of the
 * free-limit count only for its own install's plugin creates (`skills/create-skill.ts#insertSkill`).
 *
 * Whatever ends that state clears both fields through here: the normal removal (the row goes), a restore after a failed update or a
 * stopped one, an update that rewrites the skill, and every path that detaches a skill from its plugin.
 */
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

/**
 * Detaches a skill from its plugin: the marker goes, and so does a set-aside mark (its old slug comes back when free). The one place
 * every detach path writes a skill through.
 */
export const detachSkill = async (ctx: Context, skill: Doc<"skills">): Promise<void> => {
    const slug = await slugToRestore(ctx, skill);

    await patchRow(ctx.db, "skills", skill, { pluginInstallId: "", pluginMarker: "", pluginSetAsideAt: undefined, pluginSetAsideSlug: undefined, slug });
};
