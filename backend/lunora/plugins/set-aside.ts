/**
 * Skills an update sets aside before its creates (`update-apply.ts#setAsideChild`): a skill the new file drops, kept with its id, stats
 * and history while a create takes its slug and its place under the free limit. A set-aside skill carries `pluginSetAsideAt` and
 * `pluginSetAsideSlug` (the slug it held), holds a moved slug, and is left out of the free-limit count.
 *
 * Whatever ends that state clears both fields through here: the normal removal (the row goes), a restore after a failed update or a
 * stopped one, an update that rewrites the skill, and every path that detaches a skill from its plugin.
 */
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { patchRow } from "../lib/patch";
import { LEASE_MS } from "./logic";

type Context = Pick<MutationCtx, "db">;

/** Skills restored, dropped or detached per call: each costs about nine global statements, and a call stays far inside the budget. */
export const SET_ASIDE_PER_CALL = 3;

/**
 * The set-aside time after which a skill counts toward the free limit again: it is exempt only while the update that set it aside can
 * still be running. One that outlives its update (a failed one awaiting repair, a stopped one) counts like any other.
 */
export const setAsideExemptAfter = (now: number): number => now - LEASE_MS;

/** Whether a skill is exempt from the free-limit count at `now`. */
export const isSetAsideExempt = (skill: { pluginSetAsideAt?: number }, now: number): boolean =>
    skill.pluginSetAsideAt !== undefined && skill.pluginSetAsideAt > setAsideExemptAfter(now);

/** The slug a set-aside skill holds meanwhile. Cut at 40 characters with trailing hyphens removed, so it stays a valid slug (`SLUG_REGEX`). */
export const setAsideSlug = (slug: string, now: number): string => {
    let end = Math.min(slug.length, 40);

    while (end > 0 && slug[end - 1] === "-") {
        end -= 1;
    }

    return `${slug.slice(0, end)}-aside-${now.toString(36)}`;
};

/** The slug a skill goes back to: the one it held before it was set aside when that is free, else the one it has. */
export const slugToRestore = async (ctx: Context, skill: Doc<"skills">): Promise<string> => {
    if (skill.pluginSetAsideAt === undefined || !skill.pluginSetAsideSlug) {
        return skill.slug;
    }

    const holder = await ctx.db.skills.findFirst({ consistency: "primary", where: { slug: skill.pluginSetAsideSlug, userId: skill.userId } });

    return holder === null ? skill.pluginSetAsideSlug : skill.slug;
};

/**
 * Detaches a skill from its plugin: the marker goes, and so does a set-aside mark (its old slug comes back when free). The one place
 * every detach path writes a skill through.
 */
export const detachSkill = async (ctx: Context, skill: Doc<"skills">): Promise<void> => {
    const slug = await slugToRestore(ctx, skill);

    await patchRow(ctx.db, "skills", skill, { pluginInstallId: "", pluginMarker: "", pluginSetAsideAt: undefined, pluginSetAsideSlug: undefined, slug });
};
