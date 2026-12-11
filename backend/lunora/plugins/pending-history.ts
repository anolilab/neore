/**
 * A rewrite of a skill that stopped after its content patch (a global write) can leave the new content live without the
 * `skillHistory` row that records it: that insert is in the shard transaction, which rolled back. Where an interrupted update is
 * settled by adopting the new content, this puts the missing `plugin-update` revision back.
 */
import type { Doc } from "../_generated/dataModel";
import type { MutationCtx } from "../_generated/server";
import { patchRow } from "../lib/patch";

const sameContent = (
    a: { config?: unknown; instructions: string; variables?: unknown },
    b: { config?: unknown; instructions: string; variables?: unknown },
): boolean =>
    a.instructions === b.instructions && JSON.stringify(a.variables) === JSON.stringify(b.variables) && JSON.stringify(a.config) === JSON.stringify(b.config);

/**
 * Inserts the revision for a skill's live content when its newest history row holds other content, then moves `currentVersion` to it.
 * The version moves after the row is written, and before the caller settles the link, so a throw in between leaves the link pending and
 * a retry finds the row missing again.
 */
export const recordMissingRevision = async (ctx: MutationCtx, skill: Doc<"skills">): Promise<void> => {
    const newest = await ctx.db
        .query("skillHistory")
        .withIndex("by_skill_version", (q) => q.eq("skillId", skill._id))
        .order("desc")
        .first();

    if (newest && sameContent(newest, skill)) {
        return;
    }

    const version = Math.max(newest?.version ?? 0, skill.currentVersion || 1) + 1;

    await ctx.db.insert("skillHistory", {
        changeType: "plugin-update",
        config: skill.config,
        createdAt: ctx.now,
        instructions: skill.instructions,
        note: "Plugin update",
        skillId: skill._id,
        userId: skill.userId,
        variables: skill.variables,
        version,
    });
    await patchRow(ctx.db, "skills", skill, { currentVersion: version });
};
