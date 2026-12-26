/** Team features through better-auth's real organization routes: refused on a free organization with `TEAM_PLAN_REQUIRED`, passing on Team, and what is never refused. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { World } from "../../test/auth-world";
import { createWorld, ORG, SITE } from "../../test/auth-world";

vi.mock("../email/functions", async (importOriginal) => {
    const names = Object.keys(await importOriginal<object>());

    return Object.fromEntries(names.map((name) => [name, async () => {}]));
});

const REFUSED = { body: { code: "TEAM_PLAN_REQUIRED", organizationId: ORG }, status: 403 };
const INVITEE = "ada@acme.com";

const setTier = (world: World, baseTier?: string): void => {
    Object.assign(world.db.organization![0]!, { baseTier });
};

const pendingInvitation = (world: World, id = "i-1") => {
    world.db.invitation!.push({
        email: INVITEE,
        expiresAt: new Date(Date.now() + 86_400_000),
        id,
        inviterId: "u-owner@acme.com",
        organizationId: ORG,
        role: "member",
        status: "pending",
    });
};

const team = (world: World, id = "t-1") => {
    world.db.team!.push({ createdAt: new Date(), id, name: "Red", organizationId: ORG, updatedAt: new Date() });
};

/** An organization with an owner and one member, and the owner signed in. */
const organization = async (world: World) => {
    await world.addUser("owner@acme.com", "owner");
    await world.addUser("bob@acme.com", "member");
    await world.addUser(INVITEE);
    await world.signIn("owner@acme.com");
};

/** What Team opens, as the owner asks for it. */
const entries: Record<string, (world: World) => Promise<{ body: any; status: number }>> = {
    "accepting an invitation": async (world) => {
        pendingInvitation(world);
        await world.signIn(INVITEE);

        return await world.send("/organization/accept-invitation", { invitationId: "i-1" });
    },
    "adding someone to a team": async (world) => {
        team(world);
        await world.send("/organization/set-active", { organizationId: ORG });

        return await world.send("/organization/add-team-member", { teamId: "t-1", userId: "u-bob@acme.com" });
    },
    "creating a team": async (world) => await world.send("/organization/create-team", { name: "Blue", organizationId: ORG }),
    inviting: async (world) => await world.send("/organization/invite-member", { email: "new@acme.com", organizationId: ORG, role: "member" }),
    "resending an invitation": async (world) => {
        pendingInvitation(world);

        return await world.send("/organization/invite-member", { email: INVITEE, organizationId: ORG, resend: true, role: "member" });
    },
};

describe("Team features of an organization", { timeout: 30_000 }, () => {
    beforeEach(() => {
        vi.resetModules();
        vi.stubEnv("SITE_URL", SITE);
        vi.stubEnv("ENCRYPTION_KEY", "a".repeat(64));
        vi.stubEnv("TEAM_PLAN_LIMITS", "true");
        vi.stubEnv("CREEM_API_KEY", "creem_key");
        vi.stubEnv("CREEM_PRODUCT_TEAM", "prod_team");
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
    });

    describe.each(Object.entries(entries))("%s", (_name, enter) => {
        it.each([undefined, "free"])("is refused with the code on tier %s", async (tier) => {
            const world = await createWorld();

            await organization(world);
            setTier(world, tier);
            await expect(enter(world)).resolves.toMatchObject(REFUSED);
        });

        it.each(["pro", "enterprise"])("passes on %s", async (tier) => {
            const world = await createWorld();

            await organization(world);
            setTier(world, tier);
            await expect(enter(world)).resolves.toMatchObject({ status: 200 });
        });

        it("passes with the limit off", async () => {
            vi.stubEnv("TEAM_PLAN_LIMITS", "");

            const world = await createWorld();

            await organization(world);
            await expect(enter(world)).resolves.toMatchObject({ status: 200 });
        });

        it("passes where no Team product is configured", async () => {
            vi.stubEnv("CREEM_PRODUCT_TEAM", "");

            const world = await createWorld();

            await organization(world);
            await expect(enter(world)).resolves.toMatchObject({ status: 200 });
        });

        it("is refused where only a yearly Team product is configured and yearly checkout is open", async () => {
            vi.stubEnv("CREEM_PRODUCT_TEAM", "");
            vi.stubEnv("CREEM_PRODUCT_TEAM_YEARLY", "prod_team_year");
            vi.stubEnv("CREEM_YEARLY_CHECKOUT", "true");

            const world = await createWorld();

            await organization(world);
            await expect(enter(world)).resolves.toMatchObject(REFUSED);
        });

        it("passes where only a yearly Team product is configured and yearly checkout is closed", async () => {
            vi.stubEnv("CREEM_PRODUCT_TEAM", "");
            vi.stubEnv("CREEM_PRODUCT_TEAM_YEARLY", "prod_team_year");

            const world = await createWorld();

            await organization(world);
            await expect(enter(world)).resolves.toMatchObject({ status: 200 });
        });

        it("passes where there is no Creem key", async () => {
            vi.stubEnv("CREEM_API_KEY", "");

            const world = await createWorld();

            await organization(world);
            await expect(enter(world)).resolves.toMatchObject({ status: 200 });
        });

        it("is not helped by the Pro of a person", async () => {
            const world = await createWorld();

            await organization(world);

            for (const user of world.db.user!) {
                Object.assign(user, { baseTier: "pro" });
            }

            await expect(enter(world)).resolves.toMatchObject(REFUSED);
        });
    });

    it("refuses an invitation that was open when Team ended, keeps it pending, and takes it after paying", async () => {
        const world = await createWorld();

        await organization(world);
        setTier(world, "pro");
        pendingInvitation(world);
        setTier(world, "free");
        await world.signIn(INVITEE);
        await expect(world.send("/organization/accept-invitation", { invitationId: "i-1" })).resolves.toMatchObject(REFUSED);
        expect(world.db.invitation).toMatchObject([{ id: "i-1", status: "pending" }]);
        expect(world.db.member!.some((row) => row.userId === `u-${INVITEE}`)).toBe(false);

        setTier(world, "pro");
        await expect(world.send("/organization/accept-invitation", { invitationId: "i-1" })).resolves.toMatchObject({ status: 200 });
        expect(world.db.invitation).toMatchObject([{ status: "accepted" }]);
        expect(world.db.member!.some((row) => row.userId === `u-${INVITEE}`)).toBe(true);
    });

    it("tells a stranger nothing of an organization's plan", async () => {
        const world = await createWorld();

        await organization(world);
        await world.addUser("eve@elsewhere.com");
        await world.signIn("eve@elsewhere.com");
        await expect(world.send("/organization/create-team", { name: "Blue", organizationId: ORG })).resolves.not.toMatchObject({
            body: { code: "TEAM_PLAN_REQUIRED" },
        });
        await expect(
            world.send("/organization/invite-member", { email: "x@acme.com", organizationId: ORG, resend: true, role: "member" }),
        ).resolves.not.toMatchObject({
            body: { code: "TEAM_PLAN_REQUIRED" },
        });
    });

    it("gives a plain member who may do neither the ordinary refusal, not the plan's", async () => {
        const world = await createWorld();

        await organization(world);
        pendingInvitation(world);
        await world.signIn("bob@acme.com");

        const created = await world.send("/organization/create-team", { name: "Blue", organizationId: ORG });
        const resend = await world.send("/organization/invite-member", { email: INVITEE, organizationId: ORG, resend: true, role: "member" });

        for (const answer of [created, resend]) {
            expect(answer.status).toBe(403);
            expect(answer.body.code).not.toBe("TEAM_PLAN_REQUIRED");
        }
    });

    describe("on a free organization with the limit on, none of this is refused", () => {
        it("creating an organization: its owner is the first member and its default team is made", async () => {
            const world = await createWorld();

            await organization(world);
            await world.signIn(INVITEE);

            const created = await world.send("/organization/create", { name: "Mine", slug: "mine" });

            expect(created.status).toBe(200);
            expect(world.db.member!.filter((row) => row.organizationId === created.body.id)).toMatchObject([{ role: "owner", userId: `u-${INVITEE}` }]);
            expect(world.db.team!.filter((row) => row.organizationId === created.body.id)).toHaveLength(1);
        });

        it("removing a member, lowering a role, leaving, revoking an invitation, removing a team", async () => {
            const world = await createWorld();

            await organization(world);
            // Better-auth keeps the last team of an organization.
            team(world);
            team(world, "t-2");
            pendingInvitation(world);
            await world.addUser("cy@acme.com", "admin");

            const cy = world.db.member!.find((row) => row.userId === "u-cy@acme.com")!;

            await expect(world.send("/organization/update-member-role", { memberId: cy.id, organizationId: ORG, role: "member" })).resolves.toMatchObject({
                status: 200,
            });
            await expect(world.send("/organization/cancel-invitation", { invitationId: "i-1" })).resolves.toMatchObject({ status: 200 });
            expect(world.db.invitation).toMatchObject([{ status: "canceled" }]);
            await expect(world.send("/organization/remove-team", { organizationId: ORG, teamId: "t-1" })).resolves.toMatchObject({ status: 200 });
            await expect(world.send("/organization/remove-member", { memberIdOrEmail: "bob@acme.com", organizationId: ORG })).resolves.toMatchObject({
                status: 200,
            });

            await world.signIn("cy@acme.com");
            await expect(world.send("/organization/leave", { organizationId: ORG })).resolves.toMatchObject({ status: 200 });
        });
    });
});
