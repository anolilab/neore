/** Who gets the mail that Team has ended, and in which language: the job itself, on real rows. */
import { lunoraTest } from "@lunora/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import schema from "../schema";
import { notifyOwners, readTeamEndedFacts } from "./team-ended";

const { asked, languages, mails } = vi.hoisted(() => {
    return {
        /** What was asked of which shard: a person's settings are on their own. */
        asked: [] as object[],
        /** The language stored for each person (`userSettings.appLanguage`), by user id. */
        languages: new Map<string, string | null>(),
        mails: [] as { locale: string; members: number; organizationName: string; to: string }[],
    };
});
const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));
vi.mock("../lib/cross-shard", () => {
    return {
        callOnShard: async (_reference: unknown, { userId }: { userId: string }, options: object) => {
            asked.push({ ...options, userId });

            return languages.get(userId) ?? null;
        },
    };
});
vi.mock("../email/functions", () => {
    return {
        sendTeamEnded: async (mail: (typeof mails)[number]) => {
            mails.push(mail);
        },
    };
});

registerModule(registry, "billing_team_ended", { notifyOwners, readTeamEndedFacts });

describe("notifyOwners", () => {
    let t: ReturnType<typeof lunoraTest>;
    let organizationId: string;
    const users = new Map<string, string>();

    const run = async () => await t.action(async (ctx: any) => await ctx.runAction(notifyOwners, { organizationId }));

    beforeEach(async () => {
        asked.length = 0;
        mails.length = 0;
        languages.clear();
        users.clear();
        t = lunoraTest(schema);
        await t.run(async (ctx: any) => {
            organizationId = String(await ctx.db.insert("organization", { baseTier: "free", createdAt: Date.now(), name: "Acme", slug: "acme" }));

            for (const [name, role, banned] of [
                ["ada", "owner", false],
                ["grace", "admin,owner", false],
                ["alan", "member", false],
                ["mallory", "owner", true],
            ] as const) {
                const userId = String(
                    await ctx.db.insert("user", { banned, createdAt: Date.now(), email: `${name}@ex.test`, emailVerified: true, name, updatedAt: Date.now() }),
                );

                users.set(name, userId);
                await ctx.db.insert("member", { createdAt: Date.now(), organizationId, role, userId });
            }
        });
    });

    it("writes to each owner in the language stored for them, read on their own shard, and in English when none is", async () => {
        languages.set(users.get("ada")!, "de");
        await run();

        expect(mails).toHaveLength(2);
        expect(Object.fromEntries(mails.map(({ locale, to }) => [to, locale]))).toStrictEqual({ "ada@ex.test": "de", "grace@ex.test": "en" });
        expect(mails[0]).toMatchObject({ members: 4, organizationName: "Acme" });
        expect(asked).toContainEqual({ shardKey: users.get("ada"), userId: users.get("ada") });
    });

    it("writes to nobody when Team is back by the time it runs", async () => {
        await t.run(async (ctx: any) => {
            await ctx.db.patch("organization", organizationId, { baseTier: "pro" });
        });
        await run();

        expect(mails).toStrictEqual([]);
    });
});
