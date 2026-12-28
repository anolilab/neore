/**
 * Marketplace reads: one stats query for every displayed skill, past the first page of rows, and the same result
 * with and without a stats row.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { measureDb, warmGlobalDb } from "../../test/db-cost";
import schema from "../schema";
import { browseSkills, searchSkills } from "./marketplace";

const sessionFrom = vi.hoisted(() => async (context: { auth: { userId?: string | null } }) => {
    const { userId } = context.auth;

    return userId ? { activeOrganization: null, email: `${userId}@example.com`, id: userId, isAdmin: false, name: userId, plan: "free", userId } : null;
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
        getSessionUserWithAnonymous: sessionFrom,
    };
});

const OWNER = "user-owner";
const VIEWER = "user-viewer";
const SKILL_COUNT = 30;

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const as = (userId: string) => harness.withIdentity({ userId } as never);
const run = async <T>(body: (context: any) => Promise<T>): Promise<T> => (await harness.run(body)) as T;

interface Summary {
    _id: string;
    name: string;
    rating: number;
    ratingCount: number;
    usageCount: number;
}

const browse = async (args: Record<string, unknown>) =>
    (await as(VIEWER).query(browseSkills as never, args as never)) as { hasMore: boolean; skills: Summary[] };
const search = async (args: Record<string, unknown>) => (await as(VIEWER).query(searchSkills as never, args as never)) as Summary[];

/** Seeds public skills and returns their ids, in display order. */
const seedPublicSkills = async (): Promise<string[]> =>
    await run(async (context) => {
        const ids: string[] = [];

        for (let index = 0; index < SKILL_COUNT; index += 1) {
            ids.push(
                (await context.db.insert("skills", {
                    description: "A public skill",
                    instructions: "Do the thing.",
                    name: `Marketplace Skill ${String(index)}`,
                    slug: `marketplace-skill-${String(index)}`,
                    source: { type: "editor" },
                    userId: OWNER,
                    visibility: "public",
                })) as string,
            );
        }

        await context.db.insert("skillStats", { rating: 4.5, ratingCount: 2, skillId: ids[0], usageCount: 10 });
        await context.db.insert("skillStats", { rating: 5, ratingCount: 1, skillId: ids[SKILL_COUNT - 1], usageCount: 20 });

        return ids;
    });

describe("browseSkills", () => {
    it("reads stats past 25 rows in one query and defaults a missing stats row to zeros", async () => {
        const ids = await seedPublicSkills();

        await warmGlobalDb(harness);

        const { cost, result } = await measureDb(async () => await browse({ limit: SKILL_COUNT }));

        expect(result.skills).toHaveLength(SKILL_COUNT);
        expect(result.skills[0]).toMatchObject({ _id: ids[0], rating: 4.5, ratingCount: 2, usageCount: 10 });
        expect(result.skills[1]).toMatchObject({ _id: ids[1], rating: 0, ratingCount: 0, usageCount: 0 });
        expect(result.skills[SKILL_COUNT - 1]).toMatchObject({ _id: ids[SKILL_COUNT - 1], rating: 5, ratingCount: 1, usageCount: 20 });
        expect([cost.global, cost.byTable.skillStats]).toEqual([2, 1]);
    });

    it("issues no stats query when no skill is displayed", async () => {
        await seedPublicSkills();
        await warmGlobalDb(harness);

        const { cost, result } = await measureDb(async () => await browse({ category: "missing", limit: SKILL_COUNT }));

        expect(result.skills).toEqual([]);
        expect([cost.global, cost.byTable.skillStats ?? 0]).toEqual([1, 0]);
    });
});

describe("searchSkills", () => {
    it("reads stats past 25 results in one query and defaults a missing stats row to zeros", async () => {
        const ids = await seedPublicSkills();

        await warmGlobalDb(harness);

        const { cost, result } = await measureDb(async () => await search({ limit: SKILL_COUNT, query: "Marketplace" }));
        const byName = new Map(result.map((skill) => [skill.name, skill]));

        expect(result).toHaveLength(SKILL_COUNT);
        expect(byName.get("Marketplace Skill 0")).toMatchObject({ _id: ids[0], rating: 4.5, ratingCount: 2, usageCount: 10 });
        expect(byName.get("Marketplace Skill 1")).toMatchObject({ _id: ids[1], rating: 0, ratingCount: 0, usageCount: 0 });
        expect(byName.get(`Marketplace Skill ${String(SKILL_COUNT - 1)}`)).toMatchObject({
            _id: ids[SKILL_COUNT - 1],
            rating: 5,
            ratingCount: 1,
            usageCount: 20,
        });
        expect([cost.global, cost.byTable.skillStats]).toEqual([1, 1]);
    });

    it("issues no stats query when nothing matches", async () => {
        await seedPublicSkills();
        await warmGlobalDb(harness);

        const { cost, result } = await measureDb(async () => await search({ limit: SKILL_COUNT, query: "no-such-skill" }));

        expect(result).toEqual([]);
        expect([cost.global, cost.byTable.skillStats ?? 0]).toEqual([0, 0]);
    });
});
