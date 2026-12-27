/** Who a proved company domain lets in, through the real sign-in routes with registration by invitation only. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { World } from "../../test/auth-world";
import { createSqliteD1 } from "../../test/sqlite-d1";
import { connectedWorld, createWorld, ORG, signInThrough, SITE } from "../../test/auth-world";

vi.mock("../email/functions", async (importOriginal) => {
    const names = Object.keys(await importOriginal<object>());

    return Object.fromEntries(names.map((name) => [name, async () => {}]));
});

const { seats } = vi.hoisted(() => {
    return { seats: [] as string[] };
});

vi.mock("../billing/seats", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../billing/seats")>()),
        queueSeatSync: async (organizationId: string) => {
            seats.push(organizationId);
        },
    };
});

const NEW = "new@acme.com";
const DIGEST = /^[\da-f]{64}$/u;

/** Signs in with the code mailed to an address, which is read from the store here. */
const signInByCode = async (world: World, email: string) => {
    await expect(world.send("/email-otp/send-verification-otp", { email, type: "sign-in" })).resolves.toMatchObject({ status: 200 });

    const code = world.db.verification!.find((row) => String(row.identifier).includes(email));
    const [otp] = String(code?.value).split(":", 1);

    return await world.send("/sign-in/email-otp", { email, otp });
};

const memberOf = (world: World, email: string) => {
    const user = world.db.user!.find((row) => row.email === email);

    return user && world.db.member!.find((row) => row.userId === user.id);
};

describe("the reader of open domains", () => {
    it("asks for a proved domain of an organization that lets people join, and answers nobody when it cannot read", async () => {
        const { createDomainJoinReader } = await import("./domain-join");
        const database = createSqliteD1(`
CREATE TABLE "organization" ("id" TEXT PRIMARY KEY);
CREATE TABLE "organizationDomains" ("id" TEXT PRIMARY KEY, "organizationId" TEXT, "domain" TEXT, "verifiedDomain" TEXT);
CREATE TABLE "organizationSecurity" ("_id" TEXT PRIMARY KEY, "organizationId" TEXT, "domainJoin" INTEGER);
CREATE TABLE "scimUsers" ("_id" TEXT PRIMARY KEY, "organizationId" TEXT, "address" TEXT, "active" INTEGER);
INSERT INTO "organization" VALUES ('open'), ('closed'), ('listed'), ('bare');
INSERT INTO "organizationDomains" VALUES ('1', 'open', 'open.com', 'open.com'), ('2', 'closed', 'closed.com', 'closed.com'), ('3', 'listed', 'listed.com', NULL), ('4', 'gone', 'gone.com', 'gone.com'), ('5', 'bare', 'bare.com', 'bare.com');
INSERT INTO "organizationSecurity" VALUES ('1', 'open', 1), ('2', 'closed', NULL), ('3', 'listed', 1), ('4', 'gone', 1);
INSERT INTO "scimUsers" VALUES ('1', 'open', 'left@open.com', 0), ('2', 'closed', 'ada@closed.com', 1), ('3', 'bare', 'ada@bare.com', 1), ('4', 'open', 'ada@closed.com', 0);
`);
        const read = createDomainJoinReader(database);

        await expect(read("ada@open.com")).resolves.toBe("open");

        for (const address of ["x@closed.com", "x@listed.com", "x@gone.com", "x@mail.open.com", "x@bare.com", "open.com"]) {
            await expect(read(address)).resolves.toBeUndefined();
        }

        // What the organization's directory says of an address comes before the switch, both ways.
        await expect(read("Left@open.com")).resolves.toBeUndefined();
        await expect(read("ada@closed.com")).resolves.toBe("closed");
        await expect(read("ada@bare.com")).resolves.toBe("bare");

        database.sqlite.exec(`DROP TABLE "organizationSecurity"`);
        await expect(read("ada@open.com")).resolves.toBeUndefined();
    });
});

describe("joining by a company address", { timeout: 30_000 }, () => {
    beforeEach(() => {
        vi.resetModules();
        seats.length = 0;
        vi.stubEnv("SITE_URL", SITE);
        vi.stubEnv("ORGANIZATION_SECURITY_FEATURES", "all");
        vi.stubEnv("ENCRYPTION_KEY", "a".repeat(64));
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
    });

    it("creates an account for a proved address and makes it a member, in the organization from the first session", async () => {
        const world = await createWorld();

        world.openDomains.set("acme.com", ORG);
        await expect(signInByCode(world, NEW)).resolves.toMatchObject({ status: 200 });

        expect(memberOf(world, NEW)).toMatchObject({ organizationId: ORG, role: "member" });
        expect(world.db.session![0]).toMatchObject({ activeOrganizationId: ORG });
        expect(seats).toStrictEqual([ORG]);
        expect(world.changes).toContainEqual(expect.objectContaining({ kind: "member.joined", organizationId: ORG, to: "member" }));
        // The invitation it was let in with is used up.
        expect(world.db.signUpInvitation).toMatchObject([{ acceptedAt: expect.any(Date), email: NEW }]);
    });

    it("lets nobody in while it is off, nor with another address", async () => {
        const world = await createWorld();

        await expect(signInByCode(world, NEW)).resolves.toMatchObject({ body: { code: "SIGN_UP_INVITE_REQUIRED" } });

        world.openDomains.set("acme.com", ORG);
        await expect(signInByCode(world, "new@acme.com.evil.test")).resolves.toMatchObject({ body: { code: "SIGN_UP_INVITE_REQUIRED" } });
        await expect(signInByCode(world, "new@mail.acme.com")).resolves.toMatchObject({ body: { code: "SIGN_UP_INVITE_REQUIRED" } });
        expect(world.db.user).toStrictEqual([]);
        expect(world.db.member).toStrictEqual([]);
    });

    it("takes no password sign-up without an invitation: it proves no address", async () => {
        const world = await createWorld();

        world.openDomains.set("acme.com", ORG);
        await expect(world.send("/sign-up/email", { email: NEW, name: "New", password: "correct horse battery" })).resolves.toMatchObject({
            body: { code: "SIGN_UP_INVITE_INVALID" },
        });
        expect(world.db.user).toStrictEqual([]);
        expect(world.db.signUpInvitation).toStrictEqual([]);
    });

    it("joins no account that was there before", async () => {
        const world = await createWorld();

        await world.addUser("ada@acme.com");
        world.openDomains.set("acme.com", ORG);
        await expect(signInByCode(world, "ada@acme.com")).resolves.toMatchObject({ status: 200 });
        expect(world.db.member).toStrictEqual([]);
    });

    it("leaves an administrator's own invitation as it was sent", async () => {
        const world = await createWorld();
        const expiresAt = new Date(Date.now() + 86_400_000);

        world.openDomains.set("acme.com", ORG);
        world.db.signUpInvitation!.push({ acceptedAt: null, createdAt: new Date(), email: NEW, expiresAt, id: "i-1", tokenHash: "kept" });
        await signInByCode(world, NEW);
        expect(world.db.signUpInvitation).toMatchObject([{ expiresAt, tokenHash: "kept" }]);
    });

    it("gives the role of an invitation that is still open, and uses it up", async () => {
        const world = await createWorld();

        world.openDomains.set("acme.com", ORG);
        world.db.invitation!.push({
            email: NEW,
            expiresAt: new Date(Date.now() + 60_000),
            id: "i-1",
            organizationId: ORG,
            role: "admin",
            status: "pending",
        });
        await signInByCode(world, NEW);
        expect(memberOf(world, NEW)).toMatchObject({ role: "admin" });
        expect(world.db.invitation).toMatchObject([{ status: "accepted" }]);
    });

    it("creates the account of a full organization without joining it", async () => {
        const world = await createWorld();

        world.openDomains.set("acme.com", ORG);

        for (let index = 0; index < 100; index += 1) {
            world.db.member!.push({ createdAt: new Date(), id: `m-${String(index)}`, organizationId: ORG, role: "member", userId: `u-${String(index)}` });
        }

        await expect(signInByCode(world, NEW)).resolves.toMatchObject({ status: 200 });
        expect(memberOf(world, NEW)).toBeUndefined();
    });

    describe("while joining needs the Team plan", () => {
        beforeEach(() => {
            vi.stubEnv("TEAM_PLAN_LIMITS", "true");
            vi.stubEnv("CREEM_API_KEY", "creem_key");
            vi.stubEnv("CREEM_PRODUCT_TEAM", "prod_team");
        });

        it("creates the account of a free organization, signs it in and does not join it", async () => {
            const world = await createWorld();

            world.openDomains.set("acme.com", ORG);
            await expect(signInByCode(world, NEW)).resolves.toMatchObject({ status: 200 });

            expect(world.db.user!.some((row) => row.email === NEW)).toBe(true);
            expect(world.db.session).toHaveLength(1);
            expect(world.db.session![0]).not.toHaveProperty("activeOrganizationId", ORG);
            expect(memberOf(world, NEW)).toBeUndefined();
            expect(seats).toStrictEqual([]);
            expect(world.changes).not.toContainEqual(expect.objectContaining({ kind: "member.joined" }));
        });

        it("signs in by mailed code without adding anyone, and writes no half row, when the plan cannot be read", async () => {
            const world = await createWorld();

            world.openDomains.set("acme.com", ORG);
            world.planRead.fails = true;

            const failed = await signInByCode(world, NEW);

            // Signed in, not added: the account stays, with no membership.
            expect(failed.status).toBe(200);
            expect(memberOf(world, NEW)).toBeUndefined();
            expect(world.db.member).toStrictEqual([]);
        });

        describe("through the organization's single sign-on", () => {
            it("refuses a new person before an account exists", async () => {
                const world = await connectedWorld({ email: NEW, sub: "new" });

                world.openDomains.set("acme.com", ORG);
                await expect(signInThrough(world, world.providerId)).resolves.toMatchObject({ search: expect.stringContaining("TEAM_PLAN_REQUIRED") });
                expect(world.db.user!.some((row) => row.email === NEW)).toBe(false);
                expect(world.db.member!.some((row) => row.userId !== "u-owner@acme.com")).toBe(false);
                expect(world.db.account!.some((row) => row.accountId === "new")).toBe(false);
            });

            it("lets a person who is a member already sign in, also on free", async () => {
                const world = await connectedWorld({ email: "ada@acme.com", sub: "ada" });
                const ada = await world.addUser("ada@acme.com", "member");

                await expect(signInThrough(world, world.providerId)).resolves.toMatchObject({ pathname: "/chat" });
                expect(world.db.session!.some((row) => row.userId === ada)).toBe(true);
            });

            it("tells a person with an account and no membership that the organization needs Team, not to join first", async () => {
                const world = await connectedWorld({ email: "ada@acme.com", sub: "ada" });
                const ada = await world.addUser("ada@acme.com");

                world.openDomains.set("acme.com", ORG);
                await expect(signInThrough(world, world.providerId)).resolves.toMatchObject({ search: expect.stringContaining("TEAM_PLAN_REQUIRED") });
                expect(world.db.session!.filter((row) => row.userId === ada)).toStrictEqual([]);
            });

            it.each(["pro", "enterprise"])("takes a new person of an organization on %s", async (baseTier) => {
                const world = await connectedWorld({ email: NEW, sub: "new" });

                Object.assign(world.db.organization![0]!, { baseTier });
                world.openDomains.set("acme.com", ORG);
                await expect(signInThrough(world, world.providerId)).resolves.toMatchObject({ pathname: "/chat" });
                expect(memberOf(world, NEW)).toMatchObject({ organizationId: ORG });
            });

            it("fails the sign-in of a new person when the plan cannot be read, so it can be tried again", async () => {
                const world = await connectedWorld({ email: NEW, sub: "new" });

                world.openDomains.set("acme.com", ORG);
                Object.assign(world.db.organization![0]!, { baseTier: "pro" });
                world.planRead.fails = true;

                const failed = await signInThrough(world, world.providerId);

                expect(failed.pathname).not.toBe("/chat");
                expect(world.db.user!.some((row) => row.email === NEW)).toBe(false);

                world.planRead.fails = false;
                world.cookies.clear();
                await expect(signInThrough(world, world.providerId)).resolves.toMatchObject({ pathname: "/chat" });
                expect(memberOf(world, NEW)).toMatchObject({ organizationId: ORG });
            });
        });

        it.each(["pro", "enterprise"])("joins an organization on %s", async (baseTier) => {
            const world = await createWorld();

            Object.assign(world.db.organization![0]!, { baseTier });
            world.openDomains.set("acme.com", ORG);
            await expect(signInByCode(world, NEW)).resolves.toMatchObject({ status: 200 });
            expect(memberOf(world, NEW)).toMatchObject({ organizationId: ORG, role: "member" });
        });
    });

    it("remembers whom an owner removed, until they accept an invitation", async () => {
        const world = await createWorld();

        await world.addUser("owner@acme.com", "owner");

        const ada = await world.addUser("ada@acme.com", "member");

        await world.signIn("ada@acme.com");
        // A refused request writes nothing: anybody could keep anybody out otherwise.
        await world.send("/organization/remove-member", { memberIdOrEmail: "owner@acme.com", organizationId: ORG });
        expect(world.db.organizationExclusions).toStrictEqual([]);

        await world.signIn("owner@acme.com");
        await expect(world.send("/organization/remove-member", { memberIdOrEmail: "ada@acme.com", organizationId: ORG })).resolves.toMatchObject({
            status: 200,
        });
        expect(world.db.organizationExclusions).toMatchObject([{ addressDigest: expect.stringMatching(DIGEST), organizationId: ORG, userId: ada }]);

        const invited = await world.send("/organization/invite-member", { email: "ada@acme.com", organizationId: ORG, role: "member" });

        await world.signIn("ada@acme.com");
        await expect(world.send("/organization/accept-invitation", { invitationId: invited.body.id })).resolves.toMatchObject({ status: 200 });
        expect(world.db.organizationExclusions).toStrictEqual([]);
    });

    it("keeps a removed person out with a new account too, whatever they add to the address, until they are invited", async () => {
        const world = await createWorld();

        await world.addUser("owner@acme.com", "owner");

        const ada = await world.addUser("ada@acme.com", "member");

        await world.signIn("owner@acme.com");
        await world.send("/organization/remove-member", { memberIdOrEmail: "ada@acme.com", organizationId: ORG });
        world.openDomains.set("acme.com", ORG);
        // They erase their account, which only takes the account's id off the row.
        world.db.user = world.db.user!.filter((row) => row.id !== ada);
        world.db.account = world.db.account!.filter((row) => row.userId !== ada);

        for (const email of ["ada@acme.com", "ada+again@acme.com"]) {
            world.cookies.clear();
            await expect(signInByCode(world, email)).resolves.toMatchObject({ body: { code: "SIGN_UP_INVITE_REQUIRED" } });
        }

        world.db.invitation!.push({
            email: "ada@acme.com",
            expiresAt: new Date(Date.now() + 60_000),
            id: "i-1",
            organizationId: ORG,
            role: "member",
            status: "pending",
        });
        await expect(signInByCode(world, "ada@acme.com")).resolves.toMatchObject({ status: 200 });
        expect(memberOf(world, "ada@acme.com")).toMatchObject({ role: "member" });
        expect(world.db.organizationExclusions).toStrictEqual([]);
    });

    it("ends an invitation from before the removal: it would bring them back with its old role", async () => {
        const world = await createWorld();

        await world.addUser("owner@acme.com", "owner");
        await world.addUser("ada@acme.com", "member");
        world.db.invitation!.push({
            email: "ada@acme.com",
            expiresAt: new Date(Date.now() + 60_000),
            id: "i-old",
            organizationId: ORG,
            role: "admin",
            status: "pending",
        });
        await world.signIn("owner@acme.com");
        await world.send("/organization/remove-member", { memberIdOrEmail: "ada@acme.com", organizationId: ORG });
        await world.signIn("ada@acme.com");

        const { status } = await world.send("/organization/accept-invitation", { invitationId: "i-old" });

        expect(status).toBeGreaterThanOrEqual(400);
        expect(memberOf(world, "ada@acme.com")).toBeUndefined();
        expect(world.db.organizationExclusions).toHaveLength(1);
    });

    describe("through the organization's single sign-on", () => {
        it("creates the account and the membership in one step", async () => {
            const world = await connectedWorld({ email: NEW, sub: "new" });

            await expect(signInThrough(world, world.providerId)).resolves.toMatchObject({ search: expect.stringContaining("SSO_NOT_A_MEMBER") });
            world.openDomains.set("acme.com", ORG);
            world.cookies.clear();
            await expect(signInThrough(world, world.providerId)).resolves.toMatchObject({ pathname: "/chat" });
            expect(memberOf(world, NEW)).toMatchObject({ organizationId: ORG, role: "member" });
            expect(world.db.session!.at(-1)).toMatchObject({ activeOrganizationId: ORG, ssoOrganizationId: ORG });

            // And again: now by the membership.
            world.cookies.clear();
            await expect(signInThrough(world, world.providerId)).resolves.toMatchObject({ pathname: "/chat" });
        });

        it("creates none for a person the organization removed", async () => {
            const world = await connectedWorld({ email: NEW, sub: "new" });
            const { excludedAddressDigest } = await import("./lib/excluded-address");

            world.openDomains.set("acme.com", ORG);
            world.db.organizationExclusions!.push({ addressDigest: await excludedAddressDigest(NEW), createdAt: 1, id: "x-1", organizationId: ORG });
            await expect(signInThrough(world, world.providerId)).resolves.toMatchObject({ search: expect.stringContaining("SSO_NOT_A_MEMBER") });
            expect(world.db.user!.some((row) => row.email === NEW)).toBe(false);
        });

        it("opens no account that was there before: its holder joins first", async () => {
            const world = await connectedWorld({ email: "ada@acme.com", sub: "ada" });
            const ada = await world.addUser("ada@acme.com");

            world.openDomains.set("acme.com", ORG);
            await expect(signInThrough(world, world.providerId)).resolves.toMatchObject({ search: expect.stringContaining("SSO_JOIN_FIRST") });
            expect(world.db.session!.filter((row) => row.userId === ada)).toStrictEqual([]);
        });

        it("makes an invited person a member at once, with joining off", async () => {
            const world = await connectedWorld({ email: NEW, sub: "new" });
            const expiresAt = new Date(Date.now() + 60_000);

            world.db.invitation!.push({ email: NEW, expiresAt, id: "i-1", organizationId: ORG, role: "member", status: "pending" });
            world.db.signUpInvitation!.push({ acceptedAt: null, createdAt: new Date(), email: NEW, expiresAt, id: "s-1" });
            await expect(signInThrough(world, world.providerId)).resolves.toMatchObject({ pathname: "/chat" });
            expect(memberOf(world, NEW)).toMatchObject({ role: "member" });
            expect(world.db.invitation).toMatchObject([{ status: "accepted" }]);
        });
    });
});
