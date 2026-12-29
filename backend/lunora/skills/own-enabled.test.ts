import { describe, expect, it } from "vitest";

import type { QueryCtx } from "../_generated/server";
import { MAX_PROJECT_SKILLS } from "../projects/tool-choice-rules";
import { ownEnabledSkills } from "./own-enabled";

interface LinkRead {
    limit: number;
    where: { enabled: boolean; skillId?: { in: string[] }; userId: string };
}

/** The production database takes 100 bound values in a statement, which the tests' one does not enforce: so the reads are looked at here. */
const MAX_BOUND_VALUES = 100;

const readsOf = async (chosen: string[] | null): Promise<LinkRead[]> => {
    const reads: LinkRead[] = [];
    const db = {
        userSkills: {
            findMany: (read: LinkRead) => {
                reads.push(read);

                return Promise.resolve({ page: [] });
            },
        },
    };

    await ownEnabledSkills({ db } as unknown as QueryCtx, "user", 1000, chosen);

    return reads;
};

describe("the read of a person's switched-on skills", () => {
    it("names the longest choice for a project in statements the database takes, and leaves no id out", async () => {
        const chosen = Array.from({ length: MAX_PROJECT_SKILLS }, (_, index) => `skill-${String(index)}`);
        const reads = await readsOf(chosen);

        expect(reads.flatMap(({ where }) => where.skillId?.in ?? [])).toStrictEqual(chosen);

        for (const { where } of reads) {
            // The person, the switch and the limit are bound beside the ids.
            expect((where.skillId?.in.length ?? 0) + 3).toBeLessThanOrEqual(MAX_BOUND_VALUES);
        }
    });

    it("reads nothing for a choice of no skill, and every switched-on skill without a choice", async () => {
        await expect(readsOf([])).resolves.toStrictEqual([]);
        await expect(readsOf(null)).resolves.toMatchObject([{ where: { enabled: true, userId: "user" } }]);
    });
});
