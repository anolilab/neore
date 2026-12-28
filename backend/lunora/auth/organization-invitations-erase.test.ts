/** A deleted organization's invitations: every status goes, each holds the address of the person it asked, and another organization's stay. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import schema from "../schema";
import { deleteOrganizationInvitations } from "./organization-invitations-erase";

const ORG = "org-1";
const OTHER_ORG = "org-2";

describe("deleteOrganizationInvitations", () => {
    let t: ReturnType<typeof lunoraTest>;

    const run = async <T>(callback: (ctx: any) => Promise<T>): Promise<T> => await t.run(callback as never);
    const erase = async (organizationId = ORG) => {
        await run(async (ctx) => await ctx.runMutation(deleteOrganizationInvitations, { organizationId }));
    };
    const invite = async (status: string, organizationId = ORG, expiresAt = Date.now() + 86_400_000) => {
        await run(async (ctx) => {
            await ctx.db.insert("invitation", { email: `${crypto.randomUUID()}@example.com`, expiresAt, inviterId: "user-gone", organizationId, status });
        });
    };
    const left = async (organizationId: string) => {
        const { page } = await run(async (ctx) => await ctx.db.invitation.findMany({ where: { organizationId } }));

        return page as { status: string }[];
    };

    beforeEach(() => {
        t = lunoraTest(schema);
    });

    afterEach(() => {
        t.close();
    });

    it("deletes the invitations of the organization whatever their status, the expired and the canceled included", async () => {
        for (const status of ["pending", "accepted", "canceled", "rejected"]) {
            await invite(status);
        }

        await invite("pending", ORG, Date.now() - 1000);
        await invite("pending", OTHER_ORG);

        await erase();

        expect(await left(ORG)).toHaveLength(0);
        expect(await left(OTHER_ORG)).toHaveLength(1);
    });

    it("deletes a page a call and leaves the rest for the next", async () => {
        for (let index = 0; index < 25; index += 1) {
            await invite("canceled");
        }

        await erase();

        expect(await left(ORG)).toHaveLength(15);
    });
});
