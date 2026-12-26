/**
 * A deleted organization's teams: each goes with its members and its model settings, another organization's stay, and a long list of
 * teams or members is taken over several runs.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import schema from "../schema";
import { deleteOrganizationTeams } from "./organization-teams-erase";

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

/** A team with `members` members and one settings row. */
const seedTeam = async (organizationId: string, members = 1): Promise<string> =>
    await harness.run(async (ctx: any) => {
        const teamId = (await ctx.db.insert("team", { createdAt: 1, name: "Team", organizationId })) as string;

        for (let index = 0; index < members; index += 1) {
            await ctx.db.insert("teamMember", { teamId, userId: `user-${organizationId}-${String(index)}` });
        }

        await ctx.db.insert("teamSettings", { allowedModels: ["model"], organizationId, teamId });

        return teamId;
    });

const counts = async (): Promise<{ members: number; settings: number; teams: string[] }> =>
    await harness.run(async (ctx: any) => {
        const members = await ctx.db.teamMember.findMany({});
        const settings = await ctx.db.teamSettings.findMany({});
        const teams = await ctx.db.team.findMany({});

        return {
            members: members.page.length,
            settings: settings.page.length,
            teams: teams.page.map((row: { organizationId: string }) => row.organizationId),
        };
    });

/** Runs the job until it schedules no next run, as the queue and the scheduler would; the number of runs. */
const eraseAll = async (organizationId: string): Promise<number> => {
    let runs = 0;

    for (;;) {
        runs += 1;

        const again = await harness.run(async (ctx: any) => {
            let scheduled = false;

            ctx.scheduler.runAfter = async () => {
                scheduled = true;
            };
            await ctx.runMutation(deleteOrganizationTeams, { organizationId });

            return scheduled;
        });

        if (!again) {
            return runs;
        }

        if (runs > 50) {
            throw new Error("the erase did not finish in 50 runs");
        }
    }
};

describe("deleting an organization's teams", () => {
    it("deletes each team with its members and its settings", async () => {
        await seedTeam("org-gone", 3);
        await seedTeam("org-gone", 0);

        await eraseAll("org-gone");

        expect(await counts()).toStrictEqual({ members: 0, settings: 0, teams: [] });
    });

    it("leaves another organization's teams, members and settings alone", async () => {
        await seedTeam("org-gone", 2);
        await seedTeam("org-kept", 2);

        await eraseAll("org-gone");

        expect(await counts()).toStrictEqual({ members: 2, settings: 1, teams: ["org-kept"] });
    });

    it("takes more teams than one run does, and a team with more members than one run deletes", async () => {
        for (let index = 0; index < 7; index += 1) {
            await seedTeam("org-gone", 1);
        }

        await seedTeam("org-gone", 45);
        await seedTeam("org-kept", 1);

        expect(await eraseAll("org-gone")).toBeGreaterThan(2);
        expect(await counts()).toStrictEqual({ members: 1, settings: 1, teams: ["org-kept"] });
    });

    it("deletes the settings of a team that was deleted on its own before", async () => {
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("teamSettings", { allowedModels: ["model"], organizationId: "org-gone", teamId: "team-that-is-gone" });
        });

        await eraseAll("org-gone");

        await expect(counts()).resolves.toMatchObject({ settings: 0 });
    });

    it("does nothing for an organization with no teams", async () => {
        await seedTeam("org-kept", 1);

        await expect(eraseAll("org-without")).resolves.toBe(1);
        await expect(counts()).resolves.toMatchObject({ teams: ["org-kept"] });
    });
});
