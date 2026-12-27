/** The history of a deleted organization: what goes, what stays, and that a later look takes what the rest of the deletion wrote after the first. */
import { lunoraTest } from "@lunora/testing";
import { beforeEach, describe, expect, it } from "vitest";

import { jobsQueueMessages } from "../../test/stubs/cloudflare-workers";
import schema from "../schema";
import { AUDIT_TABLES, HISTORY_GONE_WITH_ORGANIZATION, ORGANIZATION_HISTORY } from "./audit-triggers";
import { eraseHistoryOfOrganization, listUserActivity } from "./document-history";

const ORG = "org-1";
const OTHER_ORG = "org-2";

const byName = (a: string, b: string): number => a.localeCompare(b);

describe("eraseHistoryOfOrganization", () => {
    let t: ReturnType<typeof lunoraTest>;

    const run = async <T>(callback: (ctx: any) => Promise<T>): Promise<T> => await t.run(callback as never);
    const erase = async (args: { look?: number; organizationId: string }) => {
        await run(async (ctx) => await ctx.runMutation(eraseHistoryOfOrganization, args));
    };
    const insert = async (count: number, fields: object = {}) => {
        await run(async (ctx) => {
            for (let index = 0; index < count; index += 1) {
                await ctx.db.insert("documentHistory", {
                    doc: { index },
                    documentId: crypto.randomUUID(),
                    isDeleted: false,
                    organizationId: ORG,
                    tableName: "member",
                    ts: 1000 + index,
                    ...fields,
                });
            }
        });
    };
    const left = async () => {
        const { page } = await run(async (ctx) => await ctx.db.documentHistory.findMany({ where: {} }));

        return page as { documentId: string; organizationId?: string; tableName: string; userId?: string }[];
    };

    beforeEach(() => {
        jobsQueueMessages.length = 0;
        t = lunoraTest(schema);
    });

    it("deletes the entries of what goes with the organization, its own row's included, and no other organization's or person's", async () => {
        await insert(3);
        await insert(1, { doc: { billingAddress: "1 Main Street" }, documentId: ORG, isDeleted: true, tableName: "organization", userId: "user-owner" });
        await insert(2, { organizationId: OTHER_ORG });
        await insert(2, { organizationId: undefined, userId: "user-owner" });

        await erase({ organizationId: ORG });

        const rows = await left();

        expect(rows).toHaveLength(4);
        expect(rows.filter((row) => row.organizationId === OTHER_ORG)).toHaveLength(2);
        expect(rows.filter((row) => row.organizationId === undefined && row.userId === "user-owner")).toHaveLength(2);
        expect(rows.some((row) => row.organizationId === ORG)).toBe(false);
    });

    it("leaves the history of a file or a prompt, which stays its owner's, in that person's export", async () => {
        await insert(2, { tableName: "prompts", userId: "user-member" });
        await insert(2, { tableName: "files", userId: "user-member" });
        await insert(1, { tableName: "member", userId: "user-member" });

        await erase({ organizationId: ORG });

        const activity = await run(async (ctx) => await ctx.runQuery(listUserActivity, { userId: "user-member" }));

        expect((activity as { tableName: string }[]).map((row) => row.tableName).toSorted(byName)).toStrictEqual(["files", "files", "prompts", "prompts"]);
    });

    it("is not stopped by entries that stay, however many come before the ones that go", async () => {
        await insert(25, { tableName: "files", ts: 1, userId: "user-member" });
        await insert(3, { tableName: "member", ts: 2 });

        await erase({ organizationId: ORG });

        const rows = await left();

        expect(rows).toHaveLength(25);
        expect(rows.every((row) => row.tableName === "files")).toBe(true);
    });

    it("has a decision for every audited table that names an organization, and only for those", () => {
        const naming = Object.entries(AUDIT_TABLES)
            .filter(([, attribution]) => attribution.organizationId !== undefined)
            .map(([table]) => table)
            .toSorted(byName);

        expect(Object.keys(ORGANIZATION_HISTORY).toSorted(byName)).toStrictEqual(naming);
        expect(HISTORY_GONE_WITH_ORGANIZATION.toSorted(byName)).toStrictEqual([
            "invitation",
            "member",
            "memberCredits",
            "organization",
            "organizationPolicies",
            "team",
            "teamSettings",
        ]);
    });

    it("deletes a page a call and goes on with the rest, without waiting for a later look", async () => {
        await insert(25);

        await erase({ organizationId: ORG });

        expect(await left()).toHaveLength(5);
        expect(jobsQueueMessages).toHaveLength(0);
    });

    it("looks again after 15 minutes and after 2 hours, then stops", async () => {
        await erase({ organizationId: ORG });

        expect(jobsQueueMessages).toMatchObject([{ body: { args: { look: 1, organizationId: ORG } }, delaySeconds: 900 }]);

        jobsQueueMessages.length = 0;
        await erase({ look: 1, organizationId: ORG });

        expect(jobsQueueMessages).toMatchObject([{ body: { args: { look: 2, organizationId: ORG } }, delaySeconds: 7200 }]);

        jobsQueueMessages.length = 0;
        await erase({ look: 2, organizationId: ORG });

        expect(jobsQueueMessages).toHaveLength(0);
    });

    it("takes what the rest of the deletion wrote after the first look", async () => {
        await erase({ organizationId: ORG });
        await insert(2, { documentId: "policy-1", isDeleted: true, tableName: "organizationPolicies" });

        await erase({ look: 1, organizationId: ORG });

        expect(await left()).toHaveLength(0);
    });
});
