/**
 * The real better-auth options over an in-memory store, with one organization in it, for tests of a whole sign-in: the real routes and
 * plugins, an OpenID Connect provider answered by a stubbed `fetch`. Reset the modules and stub `SITE_URL` before each world.
 */
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { expect, vi } from "vitest";

export const SITE = "http://localhost:3000";
export const ISSUER = "https://idp.acme.test";
export const ORG = "org-acme";
const PASSWORD = "correct horse battery";
const ENDED_COOKIE = /max-age=0/iu;

interface Row {
    [column: string]: unknown;
    id: string;
}

type Database = Record<string, Row[]>;

export interface Person {
    claims?: object;
    email: string;
    sub: string;
}

/** The provider's endpoints. `person` is who signed in there; what it says of them is the test's to choose. */
export const stubProvider = async (person: Person, discovery: object = {}) => {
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

export const createWorld = async () => {
    const { buildAuthOptions } = await import("../lunora/auth");
    const db: Database = {};
    const changes: Record<string, unknown>[] = [];
    /** The domains whose people may join, by organization (`auth/domain-join.ts`). */
    const openDomains = new Map<string, string>();
    /** Set `fails` to make the plan reader throw, as an unreachable database does. */
    const planRead = { fails: false };
    const auth = betterAuth({
        ...buildAuthOptions({
            auditSink: async (event) => {
                changes.push({ ...event });
            },
            domainJoinReader: async (address) => openDomains.get(address.slice(address.lastIndexOf("@") + 1).toLowerCase()),
            // What the Worker reads raw from D1 (`billing/team-plan.ts`), read here from the same rows.
            teamPlanReader: async (organizationId, userId) => {
                if (planRead.fails) {
                    throw new Error("the plan could not be read");
                }

                const organization = db.organization!.find((row) => row.id === organizationId);
                const members = db.member!.filter((row) => row.organizationId === organizationId);

                return organization
                    ? {
                          baseTier: (organization.baseTier as null | string | undefined) ?? null,
                          members: members.length,
                          role: (members.find((row) => row.userId === userId)?.role as string | undefined) ?? null,
                      }
                    : null;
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
        openDomains,
        planRead,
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

export type World = Awaited<ReturnType<typeof createWorld>>;

export const OIDC = { clientId: "client", clientSecret: "the-client-secret", issuer: ISSUER };

/** Acme with an owner, a proved domain and its provider connected; signed out. */
export const connectedWorld = async (person: Person) => {
    await stubProvider(person);

    const world = await createWorld();

    await world.addUser("owner@acme.com", "owner");
    world.verifyDomain("acme.com");
    await world.signIn("owner@acme.com");

    // Connecting needs Team while that is asked (`billing/team-plan.ts`); what a test then does without it starts from a connection that is there.
    const organization = world.db.organization!.find((row) => row.id === ORG)!;
    const { baseTier } = organization;

    organization.baseTier = "pro";

    const connected = await world.send("/organization-sso/connect", { oidc: OIDC, organizationId: ORG });

    if (baseTier === undefined) {
        delete organization.baseTier;
    } else {
        organization.baseTier = baseTier;
    }

    expect(connected.status).toBe(200);
    world.cookies.clear();

    return { ...world, providerId: `org-sso-${ORG}` };
};

/** Signs in at the provider with an address and follows its answer; where the browser ends up. */
export const signInThrough = async (world: World, providerId: string): Promise<URL> => {
    const start = await world.send("/sign-in/sso", { callbackURL: "/chat", email: "someone@acme.com", errorCallbackURL: "/auth/sign-in" });

    expect(start.status).toBe(200);

    const state = new URL(start.body.url).searchParams.get("state") ?? "";
    const { location } = await world.send(`/sso/callback/${providerId}?code=code&state=${state}`);

    return location!;
};
