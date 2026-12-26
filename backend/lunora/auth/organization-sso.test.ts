/**
 * An organization's own single sign-on, driven through the real better-auth options: the real routes, the real plugin, an OpenID
 * Connect provider answered by a stubbed `fetch` and a SAML one that signs with `samlify`.
 */
import { inflateRawSync } from "node:zlib";

import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { IdentityProvider as saml_IdentityProvider, SamlLib, ServiceProvider } from "samlify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { selfSigned } from "../../test/self-signed";

const SITE = "http://localhost:3000";
const ISSUER = "https://idp.acme.test";
const ORG = "org-acme";
const PASSWORD = "correct horse battery";
const ENDED_COOKIE = /max-age=0/iu;
const LAST_CHANGE = /^(?:session\.started|sso\.added)$/u;
const REQUEST_ID = /ID="([^"]+)"/u;

interface Row {
    [column: string]: unknown;
    id: string;
}

type Database = Record<string, Row[]>;

interface Person {
    claims?: object;
    email: string;
    sub: string;
}

/** The provider's endpoints. `person` is who signed in there; what it says of them is the test's to choose. */
const stubProvider = async (person: Person, discovery: object = {}) => {
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const jwk = { ...(await exportJWK(publicKey)), alg: "RS256", kid: "k1", use: "sig" };

    vi.stubGlobal("fetch", async (input: RequestInfo | URL): Promise<Response> => {
        const url = input instanceof Request ? input.url : String(input);

        switch (url) {
            case `${ISSUER}/.well-known/openid-configuration`: {
                return Response.json({
                    authorization_endpoint: `${ISSUER}/authorize`,
                    issuer: ISSUER,
                    jwks_uri: "https://keys.acme-cdn.test/jwks",
                    token_endpoint: `${ISSUER}/token`,
                    token_endpoint_auth_methods_supported: ["client_secret_post"],
                    ...discovery,
                });
            }
            case `${ISSUER}/token`: {
                return Response.json({
                    access_token: "at",
                    expires_in: 3600,
                    id_token: await new SignJWT({ email: person.email, name: "Ada", ...person.claims })
                        .setProtectedHeader({ alg: "RS256", kid: "k1" })
                        .setIssuer(ISSUER)
                        .setAudience("client")
                        .setSubject(person.sub)
                        .setIssuedAt()
                        .setExpirationTime("10m")
                        .sign(privateKey),
                    token_type: "Bearer",
                });
            }
            case "https://keys.acme-cdn.test/jwks": {
                return Response.json({ keys: [jwk] });
            }
            default: {
                throw new Error(`unexpected outbound fetch in test: ${url}`);
            }
        }
    });
};

const createWorld = async () => {
    const { buildAuthOptions } = await import("../auth");
    const db: Database = {};
    const changes: Record<string, unknown>[] = [];
    const auth = betterAuth({
        ...buildAuthOptions({
            auditSink: async (event) => {
                changes.push({ ...event });
            },
        }),
        // better-auth checks no origins under a test runner, unless told to.
        advanced: { cookiePrefix: "neore", disableOriginCheck: false },
        baseURL: SITE,
        database: memoryAdapter(db),
        rateLimit: { enabled: false },
        secret: "s".repeat(48),
    });
    const context = await auth.$context;

    for (const table of Object.values(context.tables)) {
        db[table.modelName] ??= [];
    }

    const cookies = new Map<string, string>();

    const send = async (
        path: string,
        body?: object,
        { form = false }: { form?: boolean } = {},
    ): Promise<{ body: any; location: URL | null; status: number }> => {
        const response = await auth.handler(
            new Request(path.startsWith("http") ? path : `${SITE}/api/auth${path}`, {
                headers: {
                    cookie: [...cookies].map(([name, value]) => `${name}=${value}`).join("; "),
                    origin: form ? "https://idp.acme.test" : SITE,
                    ...(body && { "content-type": form ? "application/x-www-form-urlencoded" : "application/json" }),
                },
                method: body ? "POST" : "GET",
                ...(body && { body: form ? new URLSearchParams(body as Record<string, string>).toString() : JSON.stringify(body) }),
            }),
        );

        for (const cookie of response.headers.getSetCookie()) {
            const [pair = ""] = cookie.split(";", 1);
            const at = pair.indexOf("=");

            if (ENDED_COOKIE.test(cookie)) {
                cookies.delete(pair.slice(0, at));
            } else {
                cookies.set(pair.slice(0, at), pair.slice(at + 1));
            }
        }

        const text = await response.text();
        const location = response.headers.get("location");

        return {
            body: response.headers.get("content-type")?.includes("json") && text !== "" ? JSON.parse(text) : text,
            location: location === null ? null : new URL(location, SITE),
            status: response.status,
        };
    };

    const addUser = async (email: string, role?: string): Promise<string> => {
        // Written past the routes: the invite gate would refuse a user it did not invite.
        const id = `u-${email}`;
        const at = new Date();

        db.user!.push({ createdAt: at, email, emailVerified: true, id, name: email.split("@", 1)[0], role: "user", updatedAt: at });
        db.account!.push({
            accountId: id,
            createdAt: at,
            id: `a-${id}`,
            password: await context.password.hash(PASSWORD),
            providerId: "credential",
            updatedAt: at,
            userId: id,
        });

        if (role) {
            db.member!.push({ createdAt: new Date(), id: `m-${id}`, organizationId: ORG, role, userId: id });
        }

        return id;
    };

    db.organization!.push({ createdAt: new Date(), id: ORG, name: "Acme", slug: "acme" });

    return {
        addUser,
        changes,
        cookies,
        db,
        send,
        signIn: async (email: string) => {
            cookies.clear();
            await expect(send("/sign-in/email", { email, password: PASSWORD })).resolves.toMatchObject({ status: 200 });
        },
        verifyDomain: (domain: string, organizationId = ORG) => {
            db.organizationDomains!.push({ domain, id: `d-${domain}`, organizationId, verifiedDomain: domain });
        },
    };
};

type World = Awaited<ReturnType<typeof createWorld>>;

const OIDC = { clientId: "client", clientSecret: "the-client-secret", issuer: ISSUER };

/** Acme with an owner, a proved domain and its provider connected; signed out. */
const connectedWorld = async (person: Person) => {
    await stubProvider(person);

    const world = await createWorld();

    await world.addUser("owner@acme.com", "owner");
    world.verifyDomain("acme.com");
    await world.signIn("owner@acme.com");

    const connected = await world.send("/organization-sso/connect", { oidc: OIDC, organizationId: ORG });

    expect(connected.status).toBe(200);
    world.cookies.clear();

    return { ...world, providerId: `org-sso-${ORG}` };
};

/** Signs in at the provider with an address and follows its answer; where the browser ends up. */
const signInThrough = async (world: World, providerId: string): Promise<URL> => {
    const start = await world.send("/sign-in/sso", { callbackURL: "/chat", email: "someone@acme.com", errorCallbackURL: "/auth/sign-in" });

    expect(start.status).toBe(200);

    const state = new URL(start.body.url).searchParams.get("state") ?? "";
    const { location } = await world.send(`/sso/callback/${providerId}?code=code&state=${state}`);

    return location!;
};

// Each test imports `../auth` cold after stubbing env: the whole auth graph.
describe("an organization's single sign-on", { timeout: 30_000 }, () => {
    beforeEach(() => {
        vi.resetModules();
        vi.stubEnv("SITE_URL", SITE);
        vi.stubEnv("ORGANIZATION_SECURITY_FEATURES", "sso");
        vi.stubEnv("ENCRYPTION_KEY", "a".repeat(64));
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
    });

    describe("OpenID Connect", () => {
        it("signs a member in, links the provider and records whose it was", async () => {
            const world = await connectedWorld({ email: "Ada@Acme.com", sub: "ada" });
            const ada = await world.addUser("ada@acme.com", "member");
            const location = await signInThrough(world, world.providerId);

            expect(location.pathname).toBe("/chat");
            expect(world.db.account!.filter((row) => row.userId === ada).map((row) => row.providerId)).toStrictEqual(["credential", world.providerId]);
            expect(world.db.session!.find((row) => row.userId === ada)).toMatchObject({ signInMethod: "sso", ssoOrganizationId: ORG });
        });

        it.each([
            ["someone who left the organization, with the account still there", "ada@acme.com", "SSO_NOT_A_MEMBER"],
            ["an address outside the proved domains", "ada@gmail.com", "account not linked"],
            ["an address of a subdomain that was not proved", "ada@mail.acme.com", "SSO_EMAIL_OUTSIDE_DOMAIN"],
        ])("refuses %s", async (_name, email, code) => {
            const world = await connectedWorld({ email, sub: "ada" });
            const ada = await world.addUser(email);
            const location = await signInThrough(world, world.providerId);

            expect(location.pathname).toBe("/auth/sign-in");
            expect(location.searchParams.get("error")).toBe(code);
            expect(world.db.session!.filter((row) => row.userId === ada)).toStrictEqual([]);
            expect(world.db.account!.filter((row) => row.userId === ada)).toHaveLength(1);
        });

        it("opens no account that was there before by an invitation its owner did not accept", async () => {
            const world = await connectedWorld({ email: "victim@acme.com", sub: "victim" });
            const victim = await world.addUser("victim@acme.com");

            world.db.invitation!.push({
                email: "victim@acme.com",
                expiresAt: new Date(Date.now() + 60_000),
                id: "i-1",
                organizationId: ORG,
                role: "member",
                status: "pending",
            });

            const location = await signInThrough(world, world.providerId);

            expect(location.searchParams.get("error")).toBe("SSO_ACCEPT_INVITATION");
            expect(world.db.session!.filter((row) => row.userId === victim)).toStrictEqual([]);
            expect(world.db.account!.filter((row) => row.userId === victim)).toHaveLength(1);
            expect(world.db.user!.find((row) => row.id === victim)!.name).toBe("victim");
        });

        it("never opens an installation administrator's account", async () => {
            const world = await connectedWorld({ email: "admin@acme.com", sub: "admin" });
            const admin = await world.addUser("admin@acme.com", "member");

            world.db.user!.find((row) => row.id === admin)!.role = "admin";

            const location = await signInThrough(world, world.providerId);

            expect(location.searchParams.get("error")).toBe("SSO_ADMIN_ACCOUNT");
            expect(world.db.session!.filter((row) => row.userId === admin)).toStrictEqual([]);
        });

        it("refuses an address the provider calls unverified, on the first sign-in and on a later one", async () => {
            const person: Person = { email: "ada@acme.com", sub: "ada" };
            const world = await connectedWorld(person);
            const ada = await world.addUser("ada@acme.com", "member");

            person.claims = { email_verified: false };
            await expect(signInThrough(world, world.providerId)).resolves.toMatchObject({ search: expect.stringContaining("SSO_EMAIL_UNVERIFIED") });
            expect(world.db.account!.filter((row) => row.userId === ada)).toHaveLength(1);

            person.claims = { email_verified: true };
            world.cookies.clear();
            await expect(signInThrough(world, world.providerId)).resolves.toMatchObject({ pathname: "/chat" });

            person.claims = { email_verified: "false" };
            world.db.session = [];
            world.cookies.clear();
            await expect(signInThrough(world, world.providerId)).resolves.toMatchObject({ search: expect.stringContaining("SSO_EMAIL_UNVERIFIED") });
            expect(world.db.session).toStrictEqual([]);
        });

        it("refuses a linked person whom the provider now gives an address outside the domains", async () => {
            const person: Person = { email: "ada@acme.com", sub: "ada" };
            const world = await connectedWorld(person);

            await world.addUser("ada@acme.com", "member");
            await expect(signInThrough(world, world.providerId)).resolves.toMatchObject({ pathname: "/chat" });

            person.email = "ada@elsewhere.com";
            world.db.session = [];
            world.cookies.clear();
            await expect(signInThrough(world, world.providerId)).resolves.toMatchObject({ search: expect.stringContaining("SSO_EMAIL_OUTSIDE_DOMAIN") });
            expect(world.db.session).toStrictEqual([]);
        });

        it("keeps none of the provider's tokens", async () => {
            const world = await connectedWorld({ email: "ada@acme.com", sub: "ada" });

            await world.addUser("ada@acme.com", "member");

            await signInThrough(world, world.providerId);
            world.cookies.clear();
            // The second one refreshes the link the first one wrote.
            await signInThrough(world, world.providerId);
            expect(world.db.session!.filter((row) => row.signInMethod === "sso")).toHaveLength(2);
            expect(world.db.account!.find((row) => row.providerId === world.providerId)).toMatchObject({
                accessToken: null,
                idToken: null,
                refreshToken: null,
            });
        });

        it("refuses a linked person as soon as they are no member any more", async () => {
            const world = await connectedWorld({ email: "ada@acme.com", sub: "ada" });
            const ada = await world.addUser("ada@acme.com", "member");

            await signInThrough(world, world.providerId);
            world.db.member = world.db.member!.filter((row) => row.userId !== ada);
            world.db.session = [];
            world.cookies.clear();

            const location = await signInThrough(world, world.providerId);

            expect(location.searchParams.get("error")).toBe("SSO_NOT_A_MEMBER");
            expect(world.db.session).toStrictEqual([]);
        });

        it("creates no account for a stranger, nor for an invited one the installation did not invite", async () => {
            const world = await connectedWorld({ email: "new@acme.com", sub: "new" });

            await expect(signInThrough(world, world.providerId)).resolves.toMatchObject({ search: expect.stringContaining("SSO_NOT_A_MEMBER") });

            world.db.invitation!.push({
                email: "new@acme.com",
                expiresAt: new Date(Date.now() + 60_000),
                id: "i-1",
                organizationId: ORG,
                role: "member",
                status: "pending",
            });
            world.cookies.clear();
            await expect(signInThrough(world, world.providerId)).resolves.toMatchObject({ search: expect.stringContaining("SIGN_UP_INVITE_REQUIRED") });
            expect(world.db.user!.some((row) => row.email === "new@acme.com")).toBe(false);

            world.db.signUpInvitation!.push({
                acceptedAt: null,
                createdAt: new Date(),
                email: "new@acme.com",
                expiresAt: new Date(Date.now() + 60_000),
                id: "s-1",
            });
            world.cookies.clear();
            await expect(signInThrough(world, world.providerId)).resolves.toMatchObject({ pathname: "/chat" });
            expect(world.db.user!.find((row) => row.email === "new@acme.com")).toMatchObject({ emailVerified: true });
        });

        it("signs nobody in once the domain is not proved any more", async () => {
            const world = await connectedWorld({ email: "ada@acme.com", sub: "ada" });

            await world.addUser("ada@acme.com", "member");
            world.db.ssoProvider![0]!.domainVerified = false;

            await expect(world.send("/sign-in/sso", { callbackURL: "/chat", email: "ada@acme.com" })).resolves.toMatchObject({ status: 401 });
        });

        it("finds the provider by a proved domain only, and takes no scopes or parameters from the caller", async () => {
            const world = await connectedWorld({ email: "ada@acme.com", sub: "ada" });

            world.db.organizationDomains!.push({ domain: "claimed.com", id: "d-2", organizationId: ORG, verifiedDomain: null });

            await expect(world.send("/sign-in/sso", { callbackURL: "/chat", email: "ada@claimed.com" })).resolves.toMatchObject({ status: 404 });
            await expect(world.send("/sign-in/sso", { callbackURL: "/chat", email: "ada@mail.acme.com" })).resolves.toMatchObject({ status: 404 });
            await expect(world.send("/sign-in/sso", { callbackURL: "/chat", email: "ada@acme.com", scopes: ["admin"] })).resolves.toMatchObject({
                status: 400,
            });
            await expect(
                world.send("/sign-in/sso", { additionalParams: { prompt: "none" }, callbackURL: "/chat", email: "ada@acme.com" }),
            ).resolves.toMatchObject({ status: 400 });
            await expect(world.send("/sign-in/sso", { callbackURL: "https://evil.test", email: "ada@acme.com" })).resolves.toMatchObject({ status: 403 });
        });
    });

    describe("the owner's connection", () => {
        it("stores the secret encrypted and never shows it", async () => {
            const world = await connectedWorld({ email: "ada@acme.com", sub: "ada" });
            const [row] = world.db.ssoProvider!;

            expect(JSON.stringify(row)).not.toContain(OIDC.clientSecret);
            expect(row).toMatchObject({ domain: "acme.com", domainVerified: true, organizationId: ORG });

            await world.signIn("owner@acme.com");

            const { body } = await world.send(`/organization-sso/get?organizationId=${ORG}`);

            expect(body.connection).toStrictEqual({ clientId: "client", domains: ["acme.com"], emailField: null, issuer: ISSUER, protocol: "oidc" });
            expect(body.setup.redirectUrl).toBe(`${SITE}/api/auth/sso/callback/${world.providerId}`);
            expect(world.changes.at(-1)).toMatchObject({ kind: expect.stringMatching(LAST_CHANGE) });
        });

        it("is an owner's alone, and never support's", async () => {
            const world = await connectedWorld({ email: "ada@acme.com", sub: "ada" });

            await world.addUser("admin@acme.com", "admin");
            await world.signIn("admin@acme.com");

            for (const [path, body] of [
                ["/organization-sso/connect", { oidc: OIDC, organizationId: ORG }],
                ["/organization-sso/update", { oidc: { clientId: "x" }, organizationId: ORG }],
                ["/organization-sso/remove", { organizationId: ORG }],
            ] as const) {
                await expect(world.send(path, body)).resolves.toMatchObject({ status: 403 });
            }

            await expect(world.send(`/organization-sso/get?organizationId=${ORG}`)).resolves.toMatchObject({ status: 403 });

            await world.signIn("owner@acme.com");
            world.db.session!.at(-1)!.impersonatedBy = "support";
            await expect(world.send("/organization-sso/remove", { organizationId: ORG })).resolves.toMatchObject({ status: 403 });
        });

        it("takes a change from a recent sign-in only, or after a code", async () => {
            const world = await connectedWorld({ email: "ada@acme.com", sub: "ada" });

            await world.signIn("owner@acme.com");

            const session = world.db.session!.at(-1)!;

            session.authenticatedAt = Date.now() - 16 * 60 * 1000;

            for (const [path, body] of [
                ["/organization-sso/update", { oidc: { clientId: "x" }, organizationId: ORG }],
                ["/organization-sso/remove", { organizationId: ORG }],
            ] as const) {
                await expect(world.send(path, body)).resolves.toMatchObject({ body: { code: "FRESH_SIGN_IN_REQUIRED" }, status: 403 });
            }

            await expect(world.send(`/organization-sso/get?organizationId=${ORG}`)).resolves.toMatchObject({ status: 200 });

            session.secondFactorAt = Date.now();
            await expect(world.send("/organization-sso/remove", { organizationId: ORG })).resolves.toMatchObject({ status: 200 });
        });

        it("is not changed by an app's sign-in", async () => {
            const world = await connectedWorld({ email: "ada@acme.com", sub: "ada" });

            await world.signIn("owner@acme.com");
            world.db.session!.at(-1)!.clientGrant = "mobile";
            await expect(world.send("/organization-sso/remove", { organizationId: ORG })).resolves.toMatchObject({ status: 403 });
        });

        it.each(["/sso/register", "/sso/update-provider", "/sso/delete-provider", "/sso/request-domain-verification", "/sso/verify-domain"])(
            "does not serve the plugin's own %s",
            async (path) => {
                const world = await connectedWorld({ email: "ada@acme.com", sub: "ada" });

                await world.signIn("owner@acme.com");
                await expect(world.send(path, { providerId: world.providerId })).resolves.toMatchObject({ status: 404 });
            },
        );

        it("needs the feature and a proved domain, and is one per organization", async () => {
            await stubProvider({ email: "ada@acme.com", sub: "ada" });

            const world = await createWorld();

            await world.addUser("owner@acme.com", "owner");
            await world.signIn("owner@acme.com");
            await expect(world.send("/organization-sso/connect", { oidc: OIDC, organizationId: ORG })).resolves.toMatchObject({
                body: { code: "SSO_NEEDS_A_DOMAIN" },
                status: 400,
            });
            world.verifyDomain("acme.com");
            await expect(world.send("/organization-sso/connect", { oidc: OIDC, organizationId: ORG })).resolves.toMatchObject({ status: 200 });
            await expect(world.send("/organization-sso/connect", { oidc: OIDC, organizationId: ORG })).resolves.toMatchObject({ status: 409 });
        });

        it("is refused while the feature is off", async () => {
            vi.stubEnv("ORGANIZATION_SECURITY_FEATURES", "");
            await stubProvider({ email: "ada@acme.com", sub: "ada" });

            const world = await createWorld();

            await world.addUser("owner@acme.com", "owner");
            world.verifyDomain("acme.com");
            await world.signIn("owner@acme.com");
            await expect(world.send("/organization-sso/connect", { oidc: OIDC, organizationId: ORG })).resolves.toMatchObject({ status: 403 });
        });

        it.each([
            ["a private address", { token_endpoint: "https://10.0.0.8/token" }, "SSO_ISSUER_UNUSABLE"],
            ["the cloud's metadata address", { jwks_uri: "https://169.254.169.254/latest" }, "SSO_ISSUER_UNUSABLE"],
            // Built, not written: the linter turns a plain address into https.
            ["plain http", { token_endpoint: `${ISSUER.replace("https:", "http:")}/token` }, "SSO_ISSUER_UNUSABLE"],
            ["another issuer", { issuer: "https://other.test" }, "SSO_ISSUER_MISMATCH"],
        ])("refuses a provider that names %s", async (_name, discovery, code) => {
            await stubProvider({ email: "ada@acme.com", sub: "ada" }, discovery);

            const world = await createWorld();

            await world.addUser("owner@acme.com", "owner");
            world.verifyDomain("acme.com");
            await world.signIn("owner@acme.com");
            await expect(world.send("/organization-sso/connect", { oidc: OIDC, organizationId: ORG })).resolves.toMatchObject({
                body: { code },
                status: 400,
            });
            expect(world.db.ssoProvider).toStrictEqual([]);
        });

        it("takes a new secret, and removes the links and what they proved", async () => {
            const world = await connectedWorld({ email: "ada@acme.com", sub: "ada" });
            const ada = await world.addUser("ada@acme.com", "member");

            await signInThrough(world, world.providerId);
            await world.signIn("owner@acme.com");
            await expect(world.send("/organization-sso/update", { oidc: { clientSecret: "another" }, organizationId: ORG })).resolves.toMatchObject({
                status: 200,
            });
            await expect(world.send("/organization-sso/update", { organizationId: ORG, saml: { metadata: "<x/>" } })).resolves.toMatchObject({ status: 400 });
            await expect(world.send("/organization-sso/remove", { organizationId: ORG })).resolves.toMatchObject({ body: { removed: true }, status: 200 });
            expect(world.db.ssoProvider).toStrictEqual([]);
            expect(world.db.account!.filter((row) => row.userId === ada).map((row) => row.providerId)).toStrictEqual(["credential"]);
            expect(world.db.session!.find((row) => row.userId === ada)?.ssoOrganizationId ?? null).toBeNull();
            expect(world.changes.map((change) => change.kind)).toStrictEqual(expect.arrayContaining(["sso.added", "sso.changed", "sso.removed"]));
        });
    });

    describe("SAML", () => {
        const ENTITY = "https://idp.acme.test/saml";

        /** An identity provider with a key pair and a certificate of its own. */
        const createIdentityProvider = () => {
            const { certificate, privateKey } = selfSigned();

            return saml_IdentityProvider({
                entityID: ENTITY,
                isAssertionEncrypted: false,
                loginResponseTemplate: { ...SamlLib.defaultLoginResponseTemplate, attributes: [] },
                messageSigningOrder: "encrypt-then-sign",
                privateKey,
                signingCert: certificate,
                singleSignOnService: [{ Binding: "urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect", Location: `${ENTITY}/login` }],
                wantAuthnRequestsSigned: false,
            } as never);
        };

        type Provider = ReturnType<typeof createIdentityProvider>;

        const answer = async (idp: Provider, connection: { assertionUrl: string; metadata: string }, requestId: string, email: string): Promise<string> => {
            const sp = ServiceProvider({ metadata: connection.metadata });
            const now = new Date();
            const later = new Date(now.getTime() + 300_000);
            const { context } = (await idp.createLoginResponse(
                sp,
                { extract: { request: { id: requestId } } } as never,
                "post",
                { email },
                (template: string) => {
                    const id = `_${crypto.randomUUID()}`;
                    const values: Record<string, string> = {
                        AssertionConsumerServiceURL: connection.assertionUrl,
                        AssertionID: `_${crypto.randomUUID()}`,
                        AttributeStatement: "",
                        Audience: sp.entityMeta.getEntityID(),
                        AuthnStatement: "",
                        ConditionsNotBefore: now.toISOString(),
                        ConditionsNotOnOrAfter: later.toISOString(),
                        Destination: connection.assertionUrl,
                        ID: id,
                        InResponseTo: requestId,
                        IssueInstant: now.toISOString(),
                        Issuer: ENTITY,
                        NameID: email,
                        NameIDFormat: "urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress",
                        StatusCode: "urn:oasis:names:tc:SAML:2.0:status:Success",
                        SubjectConfirmationDataNotOnOrAfter: later.toISOString(),
                        SubjectRecipient: connection.assertionUrl,
                    };

                    return { context: SamlLib.replaceTagsByValue(template, values), id };
                },
            )) as { context: string };

            return context;
        };

        const connect = async (idp: Provider) => {
            const world = await createWorld();

            await world.addUser("owner@acme.com", "owner");
            world.verifyDomain("acme.com");
            await world.signIn("owner@acme.com");

            const state = await world.send(`/organization-sso/get?organizationId=${ORG}`);
            const { setup } = state.body;

            await expect(world.send("/organization-sso/connect", { organizationId: ORG, saml: { metadata: idp.getMetadata() } })).resolves.toMatchObject({
                status: 200,
            });
            world.cookies.clear();

            // The entity id is the address of the metadata document as well.
            const metadata = await world.send(setup.entityId);

            return {
                ...world,
                connection: { assertionUrl: setup.assertionUrl as string, metadata: String(metadata.body) },
                entityId: setup.entityId as string,
            };
        };

        /** The request the provider is sent, by its id, and the state that comes back with its answer. */
        const start = async (world: World) => {
            const { body } = await world.send("/sign-in/sso", { callbackURL: "/chat", email: "ada@acme.com", errorCallbackURL: "/auth/sign-in" });
            const url = new URL(body.url);
            const request = inflateRawSync(Buffer.from(url.searchParams.get("SAMLRequest") ?? "", "base64")).toString();

            return { relayState: url.searchParams.get("RelayState") ?? "", requestId: REQUEST_ID.exec(request)?.[1] ?? "" };
        };

        it.each(["not xml", "<EntityDescriptor/>", `<?xml version="1.0"?><a><b></a>`])("refuses a document that is no metadata: %s", async (metadata) => {
            const world = await createWorld();

            await world.addUser("owner@acme.com", "owner");
            world.verifyDomain("acme.com");
            await world.signIn("owner@acme.com");
            await expect(world.send("/organization-sso/connect", { organizationId: ORG, saml: { metadata } })).resolves.toMatchObject({
                body: { code: "SSO_METADATA_INVALID" },
                status: 400,
            });
            expect(world.db.ssoProvider).toStrictEqual([]);
        });

        it("signs a member in with a signed assertion, once", async () => {
            const idp = createIdentityProvider();
            const world = await connect(idp);
            const ada = await world.addUser("ada@acme.com", "member");

            expect(world.connection.metadata).toContain(world.entityId.replaceAll("&", "&amp;"));

            const { relayState, requestId } = await start(world);
            const SAMLResponse = await answer(idp, world.connection, requestId, "ada@acme.com");
            const first = await world.send(world.connection.assertionUrl, { RelayState: relayState, SAMLResponse }, { form: true });

            expect(first.location?.href).toBe(`${SITE}/chat`);
            expect(world.db.session!.find((row) => row.userId === ada)).toMatchObject({ signInMethod: "sso", ssoOrganizationId: ORG });

            world.db.session = [];

            const second = await world.send(world.connection.assertionUrl, { RelayState: relayState, SAMLResponse }, { form: true });

            expect(second.location?.searchParams.get("error")).toBeTruthy();
            expect(world.db.session).toStrictEqual([]);
        });

        it("refuses an answer nobody asked for, one signed by another provider and one that was changed", async () => {
            const idp = createIdentityProvider();
            const stranger = createIdentityProvider();
            const world = await connect(idp);

            await world.addUser("ada@acme.com", "member");
            await world.addUser("eve@acme.com", "member");

            const unasked = await answer(idp, world.connection, "_never-asked", "ada@acme.com");

            await world.send(world.connection.assertionUrl, { SAMLResponse: unasked }, { form: true });

            const { relayState, requestId } = await start(world);
            const forged = await answer(stranger, world.connection, requestId, "ada@acme.com");

            await world.send(world.connection.assertionUrl, { RelayState: relayState, SAMLResponse: forged }, { form: true });

            // A request of its own, so nothing but the changed text can be the reason.
            const next = await start(world);
            const genuine = await answer(idp, world.connection, next.requestId, "eve@acme.com");
            const changed = Buffer.from(Buffer.from(genuine, "base64").toString().replaceAll("eve@acme.com", "ada@acme.com")).toString("base64");

            await world.send(world.connection.assertionUrl, { RelayState: next.relayState, SAMLResponse: changed }, { form: true });

            expect(world.db.session!.filter((row) => row.signInMethod === "sso")).toStrictEqual([]);
        });

        it("refuses an answer brought to another browser than the one that asked", async () => {
            const idp = createIdentityProvider();
            const world = await connect(idp);

            await world.addUser("ada@acme.com", "member");

            const { relayState, requestId } = await start(world);
            const SAMLResponse = await answer(idp, world.connection, requestId, "ada@acme.com");

            world.cookies.clear();

            const { location } = await world.send(world.connection.assertionUrl, { RelayState: relayState, SAMLResponse }, { form: true });

            expect(location?.href).toBe(`${SITE}/auth/sso?error=SSO_OTHER_BROWSER`);
            expect(world.db.session!.filter((row) => row.signInMethod === "sso")).toStrictEqual([]);
        });

        it("refuses a person who is not in the organization", async () => {
            const idp = createIdentityProvider();
            const world = await connect(idp);
            const ada = await world.addUser("ada@acme.com");
            const { relayState, requestId } = await start(world);
            const SAMLResponse = await answer(idp, world.connection, requestId, "ada@acme.com");
            const { location } = await world.send(world.connection.assertionUrl, { RelayState: relayState, SAMLResponse }, { form: true });

            expect(location?.searchParams.get("error")).toBe("SSO_NOT_A_MEMBER");
            expect(world.db.session!.filter((row) => row.userId === ada)).toStrictEqual([]);
        });
    });
});
