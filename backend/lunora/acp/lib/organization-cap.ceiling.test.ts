/**
 * A coding agent on a paired computer approves its own tools out of the backend's reach, so an organization allows one only at the
 * `auto` cap with no `supervised` thread mode ceiling. A policy that no longer parses allows none, as does a person who left.
 */
import { lunoraTest } from "@lunora/testing";
import { beforeEach, describe, expect, it } from "vitest";

import schema from "../../schema";
import { hostOrganizationRefusal, hostOrganizationRefusalCode } from "./organization-cap";

const USER = "user-1";
const ORG = "org-1";

let harness: ReturnType<typeof lunoraTest>;

const refusalFor = async (organizationId: string | null | undefined, userId = USER) =>
    await harness.run(async (ctx: any) => await hostOrganizationRefusalCode(ctx, organizationId, userId));

const setPolicy = async (document: string | object, member = true): Promise<void> => {
    await harness.run(async (ctx: any) => {
        await ctx.db.insert("organizationPolicies", {
            document: typeof document === "string" ? document : JSON.stringify({ schemaVersion: 1, ...document }),
            organizationId: ORG,
            revision: 1,
            schemaVersion: 1,
            updatedAt: 1,
        });

        if (member) {
            await ctx.db.insert("member", { createdAt: 0, organizationId: ORG, role: "member", userId: USER });
        }
    });
};

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

describe("hostOrganizationRefusalCode", () => {
    it("refuses under a supervised thread mode ceiling, though the cap is auto", async () => {
        await setPolicy({ maxThreadMode: "supervised", permissionCap: "auto" });

        expect(await refusalFor(ORG)).toBe("not_allowed");
        expect(await harness.run(async (ctx: any) => await hostOrganizationRefusal(ctx, ORG, USER))).toBe(
            "Your organization does not allow agents on your computer.",
        );
    });

    it("allows under an auto ceiling, no ceiling and no policy", async () => {
        await setPolicy({ maxThreadMode: "auto" });
        expect(await refusalFor(ORG)).toBeNull();
        expect(await refusalFor(null)).toBeNull();
    });

    it("allows a policy that sets no ceiling", async () => {
        await setPolicy({ permissionCap: "auto" });

        expect(await refusalFor(ORG)).toBeNull();
    });

    it("keeps refusing under a cap below auto, whatever the ceiling", async () => {
        await setPolicy({ maxThreadMode: "auto", permissionCap: "ask" });

        expect(await refusalFor(ORG)).toBe("not_allowed");
    });

    it("fails closed: a policy that no longer parses allows none", async () => {
        await setPolicy("{ not a policy");

        expect(await refusalFor(ORG)).toBe("not_allowed");
    });

    it("says a person who left the organization has left it, before the policy", async () => {
        await setPolicy({ maxThreadMode: "supervised" }, false);

        expect(await refusalFor(ORG)).toBe("left_organization");
    });
});
