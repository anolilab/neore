/**
 * An organization's single sign-on needs Team to be set up, and to have what it reads from the provider's answers changed. Repairing the one that
 * is there (a new secret, a new metadata document) never does: an expired certificate must not lock an organization out of its own sign-in. The
 * feature is asked first, so nobody is told to buy Team for what is closed to them anyway.
 */
import { IdentityProvider as saml_IdentityProvider } from "samlify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createWorld, OIDC, ORG, signInThrough, stubProvider } from "../../test/auth-world";
import { selfSigned } from "../../test/self-signed";

const feature = vi.hoisted(() => {
    return { on: true };
});

// The feature is a switch a test can close after a connection was made.
vi.mock("../organization-security/features", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../organization-security/features")>()), isSecurityFeatureOn: async () => feature.on };
});

const PLAN_CODE = /^TEAM_PLAN_REQUIRED$/u;
const NEEDS_TEAM = { body: { code: "TEAM_PLAN_REQUIRED", organizationId: ORG }, status: 403 };

/** Before the auth graph is imported: the settings are read once, when it is. */
const limitOn = () => {
    vi.stubEnv("TEAM_PLAN_LIMITS", "true");
    vi.stubEnv("CREEM_API_KEY", "creem_key");
    vi.stubEnv("CREEM_PRODUCT_TEAM", "prod_team");
};

describe("an organization's single sign-on on the Team plan", { timeout: 30_000 }, () => {
    beforeEach(() => {
        vi.resetModules();
        vi.stubEnv("SITE_URL", "https://neore.test");
        vi.stubEnv("ORGANIZATION_SECURITY_FEATURES", "sso");
        vi.stubEnv("ENCRYPTION_KEY", "a".repeat(64));
        limitOn();
        feature.on = true;
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
    });

    const setTier = (world: Awaited<ReturnType<typeof createWorld>>, baseTier: string | undefined) => {
        const organization = world.db.organization!.find((row) => row.id === ORG)!;

        if (baseTier === undefined) {
            delete organization.baseTier;
        } else {
            organization.baseTier = baseTier;
        }
    };

    const prepared = async () => {
        await stubProvider({ email: "ada@acme.com", sub: "ada" });

        const world = await createWorld();

        await world.addUser("owner@acme.com", "owner");
        world.verifyDomain("acme.com");
        await world.signIn("owner@acme.com");

        return world;
    };

    it.each([undefined, "free"])("refuses setting it up on tier %s, and stores nothing", async (baseTier) => {
        const world = await prepared();

        setTier(world, baseTier);
        await expect(world.send("/organization-sso/connect", { oidc: OIDC, organizationId: ORG })).resolves.toMatchObject(NEEDS_TEAM);
        expect(world.db.ssoProvider).toStrictEqual([]);
    });

    it.each(["pro", "enterprise"])("sets it up on %s", async (baseTier) => {
        const world = await prepared();

        setTier(world, baseTier);
        await expect(world.send("/organization-sso/connect", { oidc: OIDC, organizationId: ORG })).resolves.toMatchObject({ status: 200 });
    });

    it("asks the feature before the plan, on Team and without it", async () => {
        const world = await prepared();

        feature.on = false;

        for (const baseTier of ["free", "pro"]) {
            setTier(world, baseTier);

            const answer = await world.send("/organization-sso/connect", { oidc: OIDC, organizationId: ORG });

            expect(answer.status).toBe(403);
            expect(answer.body.code).not.toBe("TEAM_PLAN_REQUIRED");
        }
    });

    it("tells a member who may not set it up the ordinary refusal, never the plan", async () => {
        const world = await prepared();

        await world.addUser("admin@acme.com", "admin");
        await world.signIn("admin@acme.com");

        const answer = await world.send("/organization-sso/connect", { oidc: OIDC, organizationId: ORG });

        expect(answer.status).toBe(403);
        expect(answer.body.code).not.toBe("TEAM_PLAN_REQUIRED");
    });

    it("refuses when Team ends while the provider's address is being looked up", async () => {
        const world = await prepared();

        setTier(world, "pro");

        const fetched = fetch;

        vi.stubGlobal("fetch", async (...input: Parameters<typeof fetch>) => {
            setTier(world, "free");

            return await fetched(...input);
        });
        await expect(world.send("/organization-sso/connect", { oidc: OIDC, organizationId: ORG })).resolves.toMatchObject(NEEDS_TEAM);
        expect(world.db.ssoProvider).toStrictEqual([]);
    });

    describe("a connection that is there", () => {
        /** Set up while the organization was on Team, which has ended since. */
        const connected = async (connection?: Record<string, unknown>) => {
            await stubProvider({ email: "ada@acme.com", sub: "ada" });

            const world = await createWorld();

            await world.addUser("owner@acme.com", "owner");
            await world.addUser("ada@acme.com", "member");
            world.verifyDomain("acme.com");
            setTier(world, "pro");
            await world.signIn("owner@acme.com");
            await expect(world.send("/organization-sso/connect", { ...(connection ?? { oidc: OIDC }), organizationId: ORG })).resolves.toMatchObject({
                status: 200,
            });
            world.cookies.clear();
            await world.signIn("owner@acme.com");
            setTier(world, "free");

            return { ...world, providerId: `org-sso-${ORG}` };
        };

        it("is repaired without Team: a new secret, a new client id", async () => {
            const world = await connected();

            await expect(world.send("/organization-sso/update", { oidc: { clientSecret: "another" }, organizationId: ORG })).resolves.toMatchObject({
                status: 200,
            });
            await expect(
                world.send("/organization-sso/update", { oidc: { clientId: "other", clientSecret: "again" }, organizationId: ORG }),
            ).resolves.toMatchObject({
                status: 200,
            });
        });

        it("is changed in what it reads from the answers only on Team, and a request that mixes a repair with it is refused whole", async () => {
            const world = await connected();
            const before = JSON.stringify(world.db.ssoProvider);

            await expect(world.send("/organization-sso/update", { oidc: { emailField: "mail" }, organizationId: ORG })).resolves.toMatchObject(NEEDS_TEAM);
            await expect(
                world.send("/organization-sso/update", { oidc: { clientSecret: "x", emailField: "mail" }, organizationId: ORG }),
            ).resolves.toMatchObject(NEEDS_TEAM);
            expect(JSON.stringify(world.db.ssoProvider)).toBe(before);

            setTier(world, "pro");
            await expect(world.send("/organization-sso/update", { oidc: { emailField: "mail" }, organizationId: ORG })).resolves.toMatchObject({ status: 200 });
        });

        it("takes the form's own body: a new secret with the address field it already has, also with the feature closed", async () => {
            const world = await connected({ oidc: { ...OIDC, emailField: "mail" } });

            feature.on = false;
            await expect(
                world.send("/organization-sso/update", { oidc: { clientId: "client", clientSecret: "rotated", emailField: "mail" }, organizationId: ORG }),
            ).resolves.toMatchObject({ status: 200 });
            // Not stored as a field, the default is `email`.
            await expect(
                world.send("/organization-sso/update", { oidc: { clientSecret: "again", emailField: "other" }, organizationId: ORG }),
            ).resolves.toMatchObject({ body: { code: expect.not.stringMatching(PLAN_CODE) }, status: 403 });
        });

        it("takes the default address field sent back by the form when none is stored", async () => {
            const world = await connected();

            await expect(
                world.send("/organization-sso/update", { oidc: { clientSecret: "rotated", emailField: "email" }, organizationId: ORG }),
            ).resolves.toMatchObject({ status: 200 });
        });

        it("asks nothing of the feature or the plan while the limit is off", async () => {
            vi.stubEnv("TEAM_PLAN_LIMITS", "false");

            const world = await connected();

            feature.on = false;
            await expect(world.send("/organization-sso/update", { oidc: { emailField: "mail" }, organizationId: ORG })).resolves.toMatchObject({ status: 200 });
        });

        describe("SAML", () => {
            const identityProvider = (entityID: string) => {
                const { certificate, privateKey } = selfSigned();

                return saml_IdentityProvider({
                    entityID,
                    privateKey,
                    signingCert: certificate,
                    singleSignOnService: [{ Binding: "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect", Location: `${entityID}/login` }],
                } as never).getMetadata();
            };

            it("repairs with a new certificate of the same provider on free, and needs Team for another provider", async () => {
                const entity = "https://idp.acme.test/saml";
                const world = await connected({ saml: { metadata: identityProvider(entity) } });

                await expect(
                    world.send("/organization-sso/update", { organizationId: ORG, saml: { metadata: identityProvider(entity) } }),
                ).resolves.toMatchObject({
                    status: 200,
                });
                await expect(
                    world.send("/organization-sso/update", { organizationId: ORG, saml: { emailField: "email", metadata: identityProvider(entity) } }),
                ).resolves.toMatchObject({ status: 200 });
                await expect(
                    world.send("/organization-sso/update", { organizationId: ORG, saml: { metadata: identityProvider("https://other.test/saml") } }),
                ).resolves.toMatchObject(NEEDS_TEAM);

                setTier(world, "pro");
                await expect(
                    world.send("/organization-sso/update", { organizationId: ORG, saml: { metadata: identityProvider("https://other.test/saml") } }),
                ).resolves.toMatchObject({ status: 200 });
            });
        });

        it("is removed, read, and signed in through, without Team", async () => {
            const world = await connected();

            await expect(world.send(`/organization-sso/get?organizationId=${ORG}`)).resolves.toMatchObject({ body: { isTeamPlan: false }, status: 200 });
            world.cookies.clear();
            await expect(signInThrough(world, world.providerId)).resolves.toMatchObject({ pathname: "/chat" });
            await world.signIn("owner@acme.com");
            await expect(world.send("/organization-sso/remove", { organizationId: ORG })).resolves.toMatchObject({ body: { removed: true }, status: 200 });
        });

        it("says it may be set up on Team", async () => {
            const world = await connected();

            setTier(world, "pro");
            await expect(world.send(`/organization-sso/get?organizationId=${ORG}`)).resolves.toMatchObject({ body: { isTeamPlan: true } });
        });
    });
});
