/**
 * Reads `skills` rows by id in batches, one `.global()` statement per
 * {@link IDS_PER_READ} ids, through the caller's `ctx.db` so RLS applies.
 * Returns rows positionally aligned with `ids`: missing -> null, duplicates kept.
 */
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx as QueryContext } from "../_generated/server";
import { inBatches } from "../lib/id-batches";

export const readSkillsByIds = async (
    context: Pick<QueryContext, "db">,
    ids: ReadonlyArray<string>,
    options: { consistency?: "primary" } = {},
): Promise<(Doc<"skills"> | null)[]> => {
    if (ids.length === 0) {
        return [];
    }

    const skillById = new Map<string, Doc<"skills">>();

    for (const batch of inBatches(ids)) {
        const { page } = await context.db.skills.findMany({
            limit: batch.length,
            where: { _id: { in: batch as Id<"skills">[] } },
            ...(options.consistency && { consistency: options.consistency }),
        });

        for (const skill of page) {
            skillById.set(skill._id as string, skill);
        }
    }

    return ids.map((id) => skillById.get(id) ?? null);
};
