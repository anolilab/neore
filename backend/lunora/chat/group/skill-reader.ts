/**
 * The one place group chat reads `skills` rows. `skills` is a `.global()` (D1)
 * table, read in batches through the shared helper; a batch that fails (e.g. a
 * malformed client id) falls back to per-id reads so one bad id cannot hide its
 * valid siblings.
 */
import type { Doc, Id } from "../../_generated/dataModel";
import type { QueryCtx as QueryContext } from "../../_generated/server";
import { inBatches } from "../../lib/id-batches";
import { readSkillsByIds } from "../../skills/read-by-ids";

/**
 * The skills with these ids, `null` for a missing (or malformed) id, in input order. `consistency: "primary"` reads past a lagging
 * replica, for a caller that just created the skills.
 */
export const readSkills = async (
    context: Pick<QueryContext, "db">,
    skillIds: ReadonlyArray<string>,
    options: { consistency?: "primary" } = {},
): Promise<(Doc<"skills"> | null)[]> => {
    const batches = await Promise.all(
        inBatches(skillIds).map(async (batch) => {
            try {
                return await readSkillsByIds(context, batch, options);
            } catch {
                return await Promise.all(
                    batch.map(
                        async (id) =>
                            await context.db.skills
                                .findFirst({ where: { _id: id as Id<"skills"> }, ...(options.consistency && { consistency: options.consistency }) })
                                .catch(() => null),
                    ),
                );
            }
        }),
    );

    return batches.flat();
};
