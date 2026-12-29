/**
 * Whether a run's skill text may be another person's (`resolveSkillsForRun`'s `othersWrote`): the run then marks its chat as holding words
 * its owner did not write (`agent/others-words-mark.ts`). The person's own private skill, never edited by anyone else, does not.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import schema from "../schema";
import { resolveSkillsForRun } from "./executor";

const OWNER = "user-owner";
const MEMBER = "user-member";
const ORGANIZATION = "org-1";

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const run = async <T>(work: (ctx: any) => Promise<T>): Promise<T> => (await harness.run(work)) as T;

/** A skill of `userId`'s, enabled for the owner when `enabled` is set. */
const skill = async (
    slug: string,
    { enabled = true, userId = OWNER, visibility }: { enabled?: boolean; userId?: string; visibility?: "organization" | "private" } = {},
): Promise<string> =>
    await run(async (ctx) => {
        const skillId = await ctx.db.insert("skills", {
            description: `${slug} skill`,
            instructions: `Do ${slug}.`,
            name: slug,
            organizationId: ORGANIZATION,
            slug,
            source: { type: "editor" },
            userId,
            ...(visibility && { visibility }),
        });

        if (enabled) {
            await ctx.db.insert("userSkills", { addedAt: 0, enabled: true, skillId, userId: OWNER });
        }

        return skillId;
    });

const resolve = async (skillSlug?: string): Promise<{ enabledSkills: unknown[]; invocation: unknown; othersWrote: boolean }> =>
    await run(
        async (ctx) => await ctx.runQuery(resolveSkillsForRun as never, { organizationId: ORGANIZATION, userId: OWNER, ...(skillSlug && { skillSlug }) }),
    );

describe("who wrote a run's skill text", () => {
    it("is the owner alone for their own private skill, edited by nobody else, and for a run with no skill", async () => {
        await expect(resolve()).resolves.toMatchObject({ othersWrote: false });

        await skill("own", { visibility: "private" });

        const listed = await resolve();

        expect(listed.enabledSkills).toHaveLength(1);
        expect(listed.othersWrote).toBe(false);
        await expect(resolve("own")).resolves.toMatchObject({ othersWrote: false });
    });

    it("may be another person's for an enabled skill another member owns", async () => {
        await skill("theirs", { userId: MEMBER, visibility: "organization" });

        await expect(resolve()).resolves.toMatchObject({ othersWrote: true });
    });

    it("may be another person's for the owner's own skill while it is shared with the organization", async () => {
        await skill("shared", { visibility: "organization" });

        await expect(resolve()).resolves.toMatchObject({ othersWrote: true });
    });

    it("may be another person's for the owner's private skill someone else once wrote into", async () => {
        const id = await skill("edited", { visibility: "private" });

        await run(async (ctx) => await ctx.db.patch("skills", id, { othersWroteAt: 1 }));

        await expect(resolve()).resolves.toMatchObject({ othersWrote: true });
    });

    it.each([
        ["a file", { filename: "review.md", type: "upload", uploadedAt: 0 }],
        ["a repository", { repoUrl: "https://github.com/acme/skills", type: "github" }],
    ])("may be another person's for a skill imported from %s", async (_name, source) => {
        const id = await skill("imported", { visibility: "private" });

        await run(async (ctx) => await ctx.db.patch("skills", id, { source }));

        await expect(resolve()).resolves.toMatchObject({ othersWrote: true });
    });

    it("may be another person's for a plugin's skill, whose publisher wrote it", async () => {
        const id = await skill("plugin", { visibility: "private" });

        await run(async (ctx) => await ctx.db.patch("skills", id, { source: { type: "plugin", version: "1.0.0" } }));

        await expect(resolve()).resolves.toMatchObject({ othersWrote: true });
    });
});
