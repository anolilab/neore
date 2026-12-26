/**
 * Every OAuth first sign-in meets the invite gate — Google, GitHub, Microsoft
 * and the enterprise OIDC provider alike.
 *
 * This drives a REAL better-auth instance built from `buildAuthOptions()`
 * (memory adapter instead of D1) through the real flow: `POST
 * /sign-in/social`, then `GET /callback/:provider` with the state cookie, the
 * provider's token and profile endpoints answered by a stubbed `fetch`. The
 * gate is `inviteOnly()`'s `user.create` hook, which better-auth reaches from
 * the callback — so nothing short of the callback proves a provider is gated.
 * Each refusal has a positive control (same flow, invitation present, user
 * created), so a broken flow cannot pass as a refusal.
 */
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const SITE = "http://localhost:3000";
/** A verify-email link in a queued mail's text. */
const VERIFY_LINK = /https?:\/\/\S+\/verify-email\S+/;
/** A magic-link sign-in link in a queued mail's text. */
const MAGIC_LINK = /https?:\/\/\S+\/magic-link\/verify\S+/;
/** The token in a reset-password mail's link (`/reset-password/<token>?callbackURL=…`). */
const RESET_TOKEN = /\/reset-password\/([\w-]+)/;
const EMAIL = "stranger@example.com";
const MICROSOFT_TENANT = "9188040d-6c67-4c5b-b112-36a304b66dad";

type Provider = "github" | "google" | "microsoft" | "oidc";

/** The configuration of every optional provider, as the deploy would set it. */
const ALL_PROVIDERS_ENV = {
    AUTH_GITHUB_CLIENT_ID: "gh-id",
    AUTH_GITHUB_CLIENT_SECRET: "gh-secret",
    GOOGLE_CLIENT_ID: "google-id",
    GOOGLE_CLIENT_SECRET: "google-secret",
    MICROSOFT_CLIENT_ID: "ms-id",
    MICROSOFT_CLIENT_SECRET: "ms-secret",
    OIDC_BUTTON_LABEL: "Acme SSO",
    OIDC_CLIENT_ID: "oidc-id",
    OIDC_CLIENT_SECRET: "oidc-secret",
    OIDC_ISSUER: "https://idp.example.com/",
    SITE_URL: SITE,
};

const base64url = (value: object): string => Buffer.from(JSON.stringify(value)).toString("base64url");

/**
 * A fake of each provider's token/profile/JWKS endpoints. `nonce` is filled in
 * from the authorization URL, because the OIDC provider binds its id token to it.
 */
const stubProviders = async (profile: { emailVerified: boolean }) => {
    const { privateKey, publicKey } = await generateKeyPair("RS256");
    const jwk = { ...(await exportJWK(publicKey)), alg: "RS256", kid: "k1", use: "sig" };
    const state: { nonce?: string } = {};
    const sign = async (claims: Record<string, unknown>, issuer: string, audience: string): Promise<string> =>
        await new SignJWT({ ...claims, ...(state.nonce && { nonce: state.nonce }) })
            .setProtectedHeader({ alg: "RS256", kid: "k1" })
            .setIssuer(issuer)
            .setAudience(audience)
            .setIssuedAt()
            .setExpirationTime("10m")
            .sign(privateKey);
    const claims = { email: EMAIL, email_verified: profile.emailVerified, name: "Stranger" };

    vi.stubGlobal("fetch", async (input: RequestInfo | URL): Promise<Response> => {
        const url = input instanceof Request ? input.url : String(input);

        switch (url) {
            case `https://login.microsoftonline.com/common/oauth2/v2.0/token`: {
                return Response.json({
                    access_token: "at",
                    expires_in: 3600,
                    id_token: await sign(
                        { ...claims, oid: "ms-1", sub: "ms-1", tid: MICROSOFT_TENANT },
                        `https://login.microsoftonline.com/${MICROSOFT_TENANT}/v2.0`,
                        "ms-id",
                    ),
                    token_type: "Bearer",
                });
            }
            case "https://api.github.com/user": {
                return Response.json({ avatar_url: "", email: null, id: 42, login: "stranger", name: "Stranger" });
            }
            case "https://api.github.com/user/emails": {
                return Response.json([{ email: EMAIL, primary: true, verified: profile.emailVerified, visibility: "public" }]);
            }
            case "https://github.com/login/oauth/access_token": {
                return Response.json({ access_token: "at", scope: "read:user,user:email", token_type: "bearer" });
            }
            case "https://idp.example.com/.well-known/openid-configuration": {
                return Response.json({
                    authorization_endpoint: "https://idp.example.com/authorize",
                    id_token_signing_alg_values_supported: ["RS256"],
                    issuer: "https://idp.example.com",
                    jwks_uri: "https://idp.example.com/jwks",
                    token_endpoint: "https://idp.example.com/token",
                    userinfo_endpoint: "https://idp.example.com/userinfo",
                });
            }
            case "https://idp.example.com/jwks": {
                return Response.json({ keys: [jwk] });
            }
            case "https://idp.example.com/token": {
                return Response.json({
                    access_token: "at",
                    expires_in: 3600,
                    id_token: await sign({ ...claims, sub: "oidc-1" }, "https://idp.example.com", "oidc-id"),
                    token_type: "Bearer",
                });
            }
            case "https://oauth2.googleapis.com/token": {
                return Response.json({
                    access_token: "at",
                    expires_in: 3600,
                    // Google's user info is read from the id token, unverified on this path.
                    id_token: `${base64url({ alg: "none" })}.${base64url({ ...claims, aud: "google-id", iss: "https://accounts.google.com", sub: "google-1" })}.x`,
                    token_type: "Bearer",
                });
            }
            default: {
                throw new Error(`unexpected outbound fetch in test: ${url}`);
            }
        }
    });

    return state;
};

/** A better-auth instance from OUR options, on an in-memory store; returns the store for inspection. */
const createTestAuth = async (options: { invited?: boolean; onGuestConverted?: (guestId: string, userId: string) => Promise<void> } = {}) => {
    const { buildAuthOptions } = await import("../auth");
    const db: Record<string, Record<string, unknown>[]> = {};
    const auth = betterAuth({
        ...buildAuthOptions({ onGuestConverted: options.onGuestConverted }),
        baseURL: SITE,
        database: memoryAdapter(db),
        secret: "s".repeat(48),
    });
    const context = await auth.$context;

    for (const table of Object.values(context.tables)) {
        db[table.modelName] ??= [];
    }

    if (options.invited) {
        db.signUpInvitation!.push({ acceptedAt: null, createdAt: new Date(), email: EMAIL, expiresAt: new Date(Date.now() + 3_600_000), id: "inv-1" });
    }

    return { auth, db };
};

/** Start the provider's sign-in and follow its callback; returns where better-auth redirected. */
const signInWith = async (auth: Awaited<ReturnType<typeof createTestAuth>>["auth"], provider: Provider, state: { nonce?: string }): Promise<URL> => {
    const start = await auth.handler(
        new Request(`${SITE}/api/auth/sign-in/social`, {
            body: JSON.stringify({ callbackURL: "/chat", errorCallbackURL: "/auth/sign-in", provider }),
            headers: { "content-type": "application/json", origin: SITE },
            method: "POST",
        }),
    );
    const { url } = (await start.json()) as { url: string };
    const authorization = new URL(url);

    state.nonce = authorization.searchParams.get("nonce") ?? undefined;

    const cookie = start.headers
        .getSetCookie()
        .map((value) => value.split(";", 1)[0])
        .join("; ");
    const callback = await auth.handler(
        new Request(`${SITE}/api/auth/callback/${provider}?code=code&state=${authorization.searchParams.get("state") ?? ""}`, { headers: { cookie } }),
    );

    expect(callback.status).toBe(302);

    return new URL(callback.headers.get("location") ?? "", SITE);
};

const PROVIDERS: Provider[] = ["google", "github", "microsoft", "oidc"];

// Each test imports `../auth` cold after stubbing env — the whole auth graph.
describe("OAuth first sign-in under invite-only", { timeout: 30_000 }, () => {
    beforeEach(() => {
        vi.resetModules();

        for (const [key, value] of Object.entries(ALL_PROVIDERS_ENV)) {
            vi.stubEnv(key, value);
        }
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
    });

    it.each(PROVIDERS)("refuses %s without an invitation, and creates no user", async (provider) => {
        expect.assertions(4);

        const state = await stubProviders({ emailVerified: true });
        const { auth, db } = await createTestAuth();
        const location = await signInWith(auth, provider, state);

        expect(location.pathname).toBe("/auth/sign-in");
        expect(location.searchParams.get("error")).toBe("SIGN_UP_INVITE_REQUIRED");
        expect(db.user).toStrictEqual([]);
    });

    it.each(PROVIDERS)("admits %s when the address holds an invitation (control)", async (provider) => {
        expect.assertions(4);

        const state = await stubProviders({ emailVerified: true });
        const { auth, db } = await createTestAuth({ invited: true });
        const location = await signInWith(auth, provider, state);

        expect(location.pathname).toBe("/chat");
        expect(db.user?.map((user) => user.email)).toStrictEqual([EMAIL]);
        expect(db.signUpInvitation?.[0]?.acceptedAt).toBeInstanceOf(Date);
    });

    it.each(["github", "oidc"] as const)("refuses %s when the provider does not vouch for the invited address", async (provider) => {
        expect.assertions(3);

        const state = await stubProviders({ emailVerified: false });
        const { auth, db } = await createTestAuth({ invited: true });
        const location = await signInWith(auth, provider, state);

        // GitHub answers with no verified address at all; the OIDC issuer
        // says `email_verified: false`. Either way no invitation is redeemed.
        expect(location.searchParams.get("error")).toBe("OAUTH_EMAIL_UNVERIFIED");
        expect(db.user).toStrictEqual([]);
    });
});

describe("GET /api/auth/sign-in-methods", { timeout: 30_000 }, () => {
    beforeEach(() => {
        vi.resetModules();
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
    });

    const readMethods = async () => {
        const { auth } = await createTestAuth();
        const response = await auth.handler(new Request(`${SITE}/api/auth/sign-in-methods`));

        return (await response.json()) as unknown;
    };

    it("lists exactly the configured providers", async () => {
        expect.assertions(1);

        for (const [key, value] of Object.entries(ALL_PROVIDERS_ENV)) {
            vi.stubEnv(key, value);
        }

        await stubProviders({ emailVerified: true });

        expect(await readMethods()).toStrictEqual({
            inviteOnly: true,
            oidc: { label: "Acme SSO", providerId: "oidc" },
            organizationSso: false,
            passkey: true,
            social: ["google", "github", "microsoft"],
        });
    });

    it("lists no provider whose id or secret is missing", async () => {
        expect.assertions(1);

        vi.stubEnv("SITE_URL", SITE);
        vi.stubEnv("GOOGLE_CLIENT_ID", "only-an-id");
        vi.stubEnv("GOOGLE_CLIENT_SECRET", "");
        vi.stubEnv("AUTH_GITHUB_CLIENT_ID", "");
        vi.stubEnv("MICROSOFT_CLIENT_ID", "");
        vi.stubEnv("OIDC_ISSUER", "https://idp.example.com");
        vi.stubEnv("OIDC_CLIENT_ID", "");

        expect(await readMethods()).toStrictEqual({ inviteOnly: true, oidc: null, organizationSso: false, passkey: true, social: [] });
    });

    it.each([
        ["unset", undefined, true],
        ["false", "false", false],
        ["0", "0", false],
    ])("reports inviteOnly when SIGNUP_INVITE_ONLY is %s", async (_label, value, expected) => {
        expect.assertions(1);

        vi.stubEnv("SITE_URL", SITE);

        if (value !== undefined) {
            vi.stubEnv("SIGNUP_INVITE_ONLY", value);
        }

        expect(await readMethods()).toMatchObject({ inviteOnly: expected });
    });
});

describe("guest sign-in", { timeout: 30_000 }, () => {
    beforeEach(() => {
        vi.resetModules();
        vi.stubEnv("SITE_URL", SITE);
    });

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    const signInAsGuest = async () => {
        const { auth, db } = await createTestAuth();
        const response = await auth.handler(new Request(`${SITE}/api/auth/sign-in/anonymous`, { headers: { origin: SITE }, method: "POST" }));

        return { db, response };
    };

    it("is refused while registration is invite-only, and creates no user", async () => {
        expect.assertions(3);

        const { db, response } = await signInAsGuest();

        expect(response.status).toBe(403);
        expect(((await response.json()) as { code?: string }).code).toBe("GUEST_SIGN_IN_DISABLED");
        expect(db.user).toStrictEqual([]);
    });

    it("still works when registration is open", async () => {
        expect.assertions(2);

        vi.stubEnv("SIGNUP_INVITE_ONLY", "false");

        const { db, response } = await signInAsGuest();

        expect(response.status).toBe(200);
        expect(db.user?.map((user) => user.isAnonymous)).toStrictEqual([true]);
    });
});

describe("OIDC issuer hardening", { timeout: 30_000 }, () => {
    beforeEach(() => {
        vi.resetModules();

        for (const [key, value] of Object.entries(ALL_PROVIDERS_ENV)) {
            vi.stubEnv(key, value);
        }
    });

    afterEach(() => {
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
    });

    const readOidc = async (): Promise<unknown> => {
        const { auth } = await createTestAuth();
        const response = await auth.handler(new Request(`${SITE}/api/auth/sign-in-methods`));

        return ((await response.json()) as { oidc: unknown }).oidc;
    };

    it.each([
        // eslint-disable-next-line unicorn/prefer-https -- a plain-http issuer is the case under test
        ["plain http", "http://idp.example.com/"],
        ["no scheme", "idp.example.com"],
        ["credentials in the URL", "https://user:pass@idp.example.com/"],
    ])("switches OIDC off for an issuer with %s", async (_label, issuer) => {
        expect.assertions(1);

        vi.stubEnv("OIDC_ISSUER", issuer);
        await stubProviders({ emailVerified: true });

        expect(await readOidc()).toBeNull();
    });

    it("keeps email sign-up working when the issuer is malformed", async () => {
        expect.assertions(2);

        vi.stubEnv("OIDC_ISSUER", "::not a url::");
        vi.stubEnv("SIGNUP_INVITE_ONLY", "false");

        const { auth, db } = await createTestAuth();
        const signUp = await auth.handler(
            new Request(`${SITE}/api/auth/sign-up/email`, {
                body: JSON.stringify({ email: EMAIL, name: "Member", password: "a-long-enough-password" }), // secret-scanner:allow
                headers: { "content-type": "application/json", origin: SITE },
                method: "POST",
            }),
        );

        expect(signUp.status).toBe(200);
        expect(db.user?.map((user) => user.email)).toStrictEqual([EMAIL]);
    });

    it("skips the provider when discovery names no JWKS, instead of trusting an unverified id token", async () => {
        expect.assertions(3);

        const state = await stubProviders({ emailVerified: true });
        const providers = fetch;

        // Discovery without `jwks_uri`: better-auth would otherwise DECODE the
        // id token unverified; an attacker-signed token must not create a user.
        vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
            const url = input instanceof Request ? input.url : String(input);

            if (url === "https://idp.example.com/.well-known/openid-configuration") {
                return Response.json({
                    authorization_endpoint: "https://idp.example.com/authorize",
                    issuer: "https://idp.example.com",
                    token_endpoint: "https://idp.example.com/token",
                    userinfo_endpoint: "https://idp.example.com/userinfo",
                });
            }

            return await providers(input, init);
        });

        const { auth, db } = await createTestAuth({ invited: true });
        const start = await auth.handler(
            new Request(`${SITE}/api/auth/sign-in/social`, {
                body: JSON.stringify({ callbackURL: "/chat", provider: "oidc" }),
                headers: { "content-type": "application/json", origin: SITE },
                method: "POST",
            }),
        );

        expect(state.nonce).toBeUndefined();
        expect(start.status).toBeGreaterThanOrEqual(400);
        expect(db.user).toStrictEqual([]);
    });
});

describe("verified-email rule under invite-only", { timeout: 30_000 }, () => {
    beforeEach(() => {
        vi.resetModules();
        vi.stubEnv("SITE_URL", SITE);
    });

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it("refuses an unverified user created outside the listed paths (fails closed)", async () => {
        expect.assertions(2);

        const { auth, db } = await createTestAuth({ invited: true });
        const context = await auth.$context;

        // A server-side creation outside any request: no endpoint path at all.
        await expect(
            context.internalAdapter.createUser({ email: EMAIL, emailVerified: false, name: "Stranger" }, { method: "email" } as never),
        ).rejects.toMatchObject({
            body: { code: "OAUTH_EMAIL_UNVERIFIED" },
        });
        expect(db.user).toStrictEqual([]);
    });
});

describe("passkeys", { timeout: 30_000 }, () => {
    beforeEach(() => {
        vi.resetModules();
        vi.stubEnv("SITE_URL", SITE);
    });

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    it("refuses to register one for a guest session", async () => {
        expect.assertions(2);

        // Guests exist only while registration is open.
        vi.stubEnv("SIGNUP_INVITE_ONLY", "false");

        const { auth } = await createTestAuth();
        const guest = await auth.handler(new Request(`${SITE}/api/auth/sign-in/anonymous`, { headers: { origin: SITE }, method: "POST" }));

        expect(guest.status).toBe(200);

        const cookie = guest.headers
            .getSetCookie()
            .map((value) => value.split(";", 1)[0])
            .join("; ");
        const register = await auth.handler(new Request(`${SITE}/api/auth/passkey/generate-register-options`, { headers: { cookie, origin: SITE } }));

        expect(register.status).toBe(403);
    });

    it("offers registration to a signed-in account", async () => {
        expect.assertions(2);

        vi.stubEnv("SIGNUP_INVITE_ONLY", "false");

        // No mail binding: a password sign-up gets its session at once (`deliversMail`).
        const { auth } = await createTestAuth();
        const signUp = await auth.handler(
            new Request(`${SITE}/api/auth/sign-up/email`, {
                body: JSON.stringify({ email: EMAIL, name: "Member", password: "a-long-enough-password" }), // secret-scanner:allow
                headers: { "content-type": "application/json", origin: SITE },
                method: "POST",
            }),
        );
        const cookie = signUp.headers
            .getSetCookie()
            .map((value) => value.split(";", 1)[0])
            .join("; ");
        const register = await auth.handler(new Request(`${SITE}/api/auth/passkey/generate-register-options`, { headers: { cookie, origin: SITE } }));

        expect(register.status).toBe(200);
        expect(((await register.json()) as { rp?: { id?: string } }).rp?.id).toBe("localhost");
    });
});

describe("credentials while impersonating", { timeout: 30_000 }, () => {
    beforeEach(() => {
        vi.resetModules();
        vi.stubEnv("SITE_URL", SITE);
        vi.stubEnv("SIGNUP_INVITE_ONLY", "false");
    });

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    /** A signed-in account's cookie, its session marked as an admin's impersonation when asked. */
    const signedIn = async (impersonatedBy: string | null) => {
        const { auth, db } = await createTestAuth();
        const signUp = await auth.handler(
            new Request(`${SITE}/api/auth/sign-up/email`, {
                body: JSON.stringify({ email: EMAIL, name: "Member", password: "a-long-enough-password" }), // secret-scanner:allow
                headers: { "content-type": "application/json", origin: SITE },
                method: "POST",
            }),
        );

        db.session![0]!.impersonatedBy = impersonatedBy;

        const cookie = signUp.headers
            .getSetCookie()
            .map((value) => value.split(";", 1)[0])
            .join("; ");

        return { auth, cookie, db };
    };

    const createKey = async ({ auth, cookie }: Awaited<ReturnType<typeof signedIn>>) =>
        await auth.handler(
            new Request(`${SITE}/api/auth/api-key/create`, {
                body: JSON.stringify({ name: "CI" }),
                headers: { "content-type": "application/json", cookie, origin: SITE },
                method: "POST",
            }),
        );

    it("refuses an API key and a passkey to an impersonated session", async () => {
        expect.assertions(3);

        const account = await signedIn("admin-1");
        const created = await createKey(account);

        expect(created.status).toBe(403);
        expect(account.db.apikey).toStrictEqual([]);

        const register = await account.auth.handler(
            new Request(`${SITE}/api/auth/passkey/generate-register-options`, { headers: { cookie: account.cookie, origin: SITE } }),
        );

        expect(register.status).toBe(403);
    });

    it("still mints a key for the account's own session", async () => {
        expect.assertions(2);

        const account = await signedIn(null);
        const created = await createKey(account);

        expect(created.status).toBe(200);
        expect(account.db.apikey).toHaveLength(1);
    });
});

describe("email verification where mail is delivered", { timeout: 30_000 }, () => {
    const PASSWORD = "a-long-enough-password"; // secret-scanner:allow
    const OWNER_PASSWORD = "the-real-owners-password"; // secret-scanner:allow

    beforeEach(async () => {
        vi.resetModules();
        vi.stubEnv("SITE_URL", SITE);
        vi.stubEnv("SIGNUP_INVITE_ONLY", "false");

        const { env: stubEnv } = await import("cloudflare:workers");

        (stubEnv as { EMAIL?: unknown }).EMAIL = { send: vi.fn() };
    });

    afterEach(() => {
        vi.unstubAllEnvs();
    });

    /** The verification links queued for delivery since the test began (`email/mailer.ts` → `deliverEmail`). */
    const queuedVerificationLinks = async (): Promise<string[]> => {
        const { jobsQueueMessages } = (await import("cloudflare:workers")) as unknown as {
            jobsQueueMessages: { body: { args?: { message?: { subject?: string; text?: string } } } }[];
        };

        return jobsQueueMessages
            .map((queued) => queued.body.args?.message)
            .filter((message) => message?.subject === "Verify your email address")
            .flatMap((message) => VERIFY_LINK.exec(message?.text ?? "")?.[0] ?? []);
    };

    const post = (path: string, body: object, cookie?: string) =>
        new Request(`${SITE}/api/auth${path}`, {
            body: JSON.stringify(body),
            headers: { "content-type": "application/json", origin: SITE, ...(cookie && { cookie }) },
            method: "POST",
        });

    const cookieOf = (response: Response): string =>
        response.headers
            .getSetCookie()
            .map((value) => value.split(";", 1)[0])
            .join("; ");

    it("gives a password sign-up no session and sends the verification mail", async () => {
        expect.assertions(3);

        const { auth } = await createTestAuth();
        const signUp = await auth.handler(post("/sign-up/email", { email: EMAIL, name: "Member", password: PASSWORD }));

        expect(signUp.status).toBe(200);
        expect(((await signUp.json()) as { token?: string | null }).token).toBeNull();
        await expect(queuedVerificationLinks()).resolves.toHaveLength(1);
    });

    it("sends an account created before verification was required a link at its next sign-in", async () => {
        expect.assertions(4);

        const { auth, db } = await createTestAuth();
        const context = await auth.$context;
        const user = await context.internalAdapter.createUser({ email: EMAIL, emailVerified: false, name: "Earlier member" }, { method: "email" } as never);

        await context.internalAdapter.linkAccount({
            accountId: user.id,
            password: await context.password.hash(PASSWORD),
            providerId: "credential",
            userId: user.id,
        });

        const signIn = await auth.handler(post("/sign-in/email", { email: EMAIL, password: PASSWORD }));

        expect(signIn.status).toBe(403);
        expect(((await signIn.json()) as { code?: string }).code).toBe("EMAIL_NOT_VERIFIED");
        expect(db.user).toHaveLength(1);
        await queuedVerificationLinks().then((links) => expect(links.length).toBeGreaterThan(0));
    });

    it("hands a converted guest's data over when the link is opened in another browser", async () => {
        expect.assertions(3);

        const onGuestConverted = vi.fn(async () => undefined);
        const { auth, db } = await createTestAuth({ onGuestConverted });
        const guest = await auth.handler(post("/sign-in/anonymous", {}));
        const guestId = ((await guest.json()) as { user: { id: string } }).user.id;

        await auth.handler(post("/sign-up/email", { email: EMAIL, name: "Member", password: PASSWORD }, cookieOf(guest)));

        const [link] = await queuedVerificationLinks();
        // No cookie: the link is opened somewhere the guest's session is not.
        const verified = await auth.handler(new Request(link!, { headers: { origin: SITE } }));
        const member = db.user!.find((row) => row.email === EMAIL);

        expect(verified.status).toBeLessThan(400);
        expect(onGuestConverted).toHaveBeenCalledExactlyOnceWith(guestId, member?.id);
        expect(db.verification!.some((row) => String(row.identifier).startsWith("guest-conversion:"))).toBe(false);
    });

    it("signs the guest's browser out once its data is handed over from another browser", async () => {
        expect.assertions(3);

        const { auth, db } = await createTestAuth({ onGuestConverted: async () => undefined });
        const guest = await auth.handler(post("/sign-in/anonymous", {}));
        const guestId = ((await guest.json()) as { user: { id: string } }).user.id;
        const guestCookie = cookieOf(guest)
            .split("; ")
            .filter((cookie) => !cookie.includes("session_data"))
            .join("; ");

        await auth.handler(post("/sign-up/email", { email: EMAIL, name: "Member", password: PASSWORD }, cookieOf(guest)));

        const [link] = await queuedVerificationLinks();
        const verified = await auth.handler(new Request(link!, { headers: { origin: SITE } }));
        const session = await auth.handler(new Request(`${SITE}/api/auth/get-session`, { headers: { cookie: guestCookie, origin: SITE } }));

        expect(verified.status).toBeLessThan(400);
        expect(await session.json()).toBeNull();
        expect(db.session!.some((row) => row.userId === guestId)).toBe(false);
    });

    it("keeps the guest when queueing the move fails, and hands it over at the next sign-in", async () => {
        expect.assertions(4);

        const onGuestConverted = vi.fn<(guestId: string, userId: string) => Promise<void>>().mockRejectedValueOnce(new Error("queue down"));
        const { auth, db } = await createTestAuth({ onGuestConverted });
        const guest = await auth.handler(post("/sign-in/anonymous", {}));
        const guestId = ((await guest.json()) as { user: { id: string } }).user.id;

        await auth.handler(post("/sign-up/email", { email: EMAIL, name: "Member", password: PASSWORD }, cookieOf(guest)));

        const [link] = await queuedVerificationLinks();
        const verified = await auth.handler(new Request(link!, { headers: { origin: SITE } }));
        const pendingRows = () => db.verification!.filter((row) => String(row.identifier).startsWith("guest-conversion:"));

        expect(verified.status).toBeLessThan(400);
        expect(pendingRows()).toHaveLength(1);

        await auth.handler(post("/sign-in/email", { email: EMAIL, password: PASSWORD }));

        expect(onGuestConverted).toHaveBeenLastCalledWith(guestId, db.user!.find((row) => row.email === EMAIL)?.id);
        expect(pendingRows()).toHaveLength(0);
    });

    it("keeps a pending hand-over for a password sign-in when the next session comes from a magic link", async () => {
        expect.assertions(3);

        const onGuestConverted = vi.fn<(guestId: string, userId: string) => Promise<void>>().mockRejectedValueOnce(new Error("queue down"));
        const { auth, db } = await createTestAuth({ onGuestConverted });
        const guest = await auth.handler(post("/sign-in/anonymous", {}));

        await auth.handler(post("/sign-up/email", { email: EMAIL, name: "Member", password: PASSWORD }, cookieOf(guest)));

        const [link] = await queuedVerificationLinks();

        await auth.handler(new Request(link!, { headers: { origin: SITE } }));

        const pendingRows = () => db.verification!.filter((row) => String(row.identifier).startsWith("guest-conversion:"));

        expect(pendingRows()).toHaveLength(1);

        await auth.handler(post("/sign-in/magic-link", { callbackURL: "/", email: EMAIL }));

        const { jobsQueueMessages } = (await import("cloudflare:workers")) as unknown as {
            jobsQueueMessages: { body: { args?: { message?: { subject?: string; text?: string } } } }[];
        };
        const magicLink = jobsQueueMessages
            .map((queued) => queued.body.args?.message)
            .filter((message) => message?.subject === "Sign in to your account")
            .flatMap((message) => MAGIC_LINK.exec(message?.text ?? "")?.[0] ?? [])
            .at(-1);

        await auth.handler(new Request(magicLink!, { headers: { origin: SITE } }));

        // A magic link proves the address, not whoever signed up with the guest's session: no merge, record kept.
        expect(onGuestConverted).toHaveBeenCalledTimes(1);
        expect(pendingRows()).toHaveLength(1);
    });

    it("moves nothing when the guest cannot be recorded at sign-up, even after the owner resets and verifies", async () => {
        expect.assertions(5);

        const onGuestConverted = vi.fn(async () => undefined);
        const { auth, db } = await createTestAuth({ onGuestConverted });
        const { internalAdapter } = await auth.$context;
        const create = internalAdapter.createVerificationValue.bind(internalAdapter);

        vi.spyOn(internalAdapter, "createVerificationValue").mockImplementation(async (data) => {
            if (String(data.identifier).startsWith("guest-conversion:")) {
                throw new Error("store down");
            }

            return create(data);
        });

        // A stranger signs up with the owner's address from a guest session; the record cannot be written.
        const guest = await auth.handler(post("/sign-in/anonymous", {}));
        const signUp = await auth.handler(post("/sign-up/email", { email: EMAIL, name: "Stranger", password: PASSWORD }, cookieOf(guest)));

        expect(signUp.status).toBe(200);
        // No password binding, so no move: not at sign-up, and not after the owner takes the address back.
        expect(onGuestConverted).not.toHaveBeenCalled();

        await auth.handler(post("/request-password-reset", { email: EMAIL, redirectTo: "/auth/reset-password" }));

        const [token] = await queuedResetTokens();

        await auth.handler(post("/reset-password", { newPassword: OWNER_PASSWORD, token: token! }));
        await auth.handler(post("/sign-in/email", { email: EMAIL, password: OWNER_PASSWORD }));

        const links = await queuedVerificationLinks();
        const verified = await auth.handler(new Request(links.at(-1)!, { headers: { origin: SITE } }));

        expect(verified.status).toBeLessThan(400);
        expect(onGuestConverted).not.toHaveBeenCalled();
        expect(db.verification!.some((row) => String(row.identifier).startsWith("guest-conversion:"))).toBe(false);
    });

    it("keeps the recorded guest when renewing it fails", async () => {
        expect.assertions(4);

        const onGuestConverted = vi.fn(async () => undefined);
        const { auth, db } = await createTestAuth({ onGuestConverted });
        const guest = await auth.handler(post("/sign-in/anonymous", {}));
        const guestId = ((await guest.json()) as { user: { id: string } }).user.id;

        await auth.handler(post("/sign-up/email", { email: EMAIL, name: "Member", password: PASSWORD }, cookieOf(guest)));

        const { internalAdapter } = await auth.$context;
        const create = internalAdapter.createVerificationValue.bind(internalAdapter);

        // Every write that would replace the recorded guest fails; the record must survive that.
        vi.spyOn(internalAdapter, "updateVerificationByIdentifier").mockRejectedValue(new Error("store down"));
        vi.spyOn(internalAdapter, "createVerificationValue").mockImplementation(async (data) => {
            if (String(data.identifier).startsWith("guest-conversion:")) {
                throw new Error("store down");
            }

            return create(data);
        });

        const signIn = await auth.handler(post("/sign-in/email", { email: EMAIL, password: PASSWORD }));
        const pending = db.verification!.find((row) => String(row.identifier).startsWith("guest-conversion:"));

        expect(signIn.status).toBe(403);
        expect(JSON.parse(String(pending?.value))).toMatchObject({ guest: guestId });

        const [, link] = await queuedVerificationLinks();
        const verified = await auth.handler(new Request(link!, { headers: { origin: SITE } }));

        expect(verified.status).toBeLessThan(400);
        expect(onGuestConverted).toHaveBeenCalledExactlyOnceWith(guestId, db.user!.find((row) => row.email === EMAIL)?.id);
    });

    it("renews the recorded guest when an unverified sign-in mails a new link, never on a wrong password", async () => {
        expect.assertions(4);

        const { auth, db } = await createTestAuth({ onGuestConverted: async () => undefined });
        const guest = await auth.handler(post("/sign-in/anonymous", {}));

        await auth.handler(post("/sign-up/email", { email: EMAIL, name: "Member", password: PASSWORD }, cookieOf(guest)));

        const pending = () => db.verification!.find((row) => String(row.identifier).startsWith("guest-conversion:"));
        const nearlyExpired = new Date(Date.now() + 60_000);

        pending()!.expiresAt = nearlyExpired;

        const wrongPassword = await auth.handler(post("/sign-in/email", { email: EMAIL, password: "not-the-password" })); // secret-scanner:allow

        expect(wrongPassword.status).toBe(401);
        expect((pending()!.expiresAt as Date).getTime()).toBe(nearlyExpired.getTime());

        const signIn = await auth.handler(post("/sign-in/email", { email: EMAIL, password: PASSWORD }));

        expect(signIn.status).toBe(403);
        expect((pending()!.expiresAt as Date).getTime()).toBeGreaterThan(nearlyExpired.getTime() + 24 * 60 * 60 * 1000);
    });

    /** The password-reset tokens queued for delivery since the test began. */
    const queuedResetTokens = async (): Promise<string[]> => {
        const { jobsQueueMessages } = (await import("cloudflare:workers")) as unknown as {
            jobsQueueMessages: { body: { args?: { message?: { subject?: string; text?: string } } } }[];
        };

        return jobsQueueMessages.map((queued) => queued.body.args?.message?.text ?? "").flatMap((text) => RESET_TOKEN.exec(text)?.[1] ?? []);
    };

    it("does not hand a stranger's guest over to the owner who reset the password", async () => {
        expect.assertions(4);

        const onGuestConverted = vi.fn(async () => undefined);
        const { auth, db } = await createTestAuth({ onGuestConverted });

        // A stranger signs up, from a guest session, with the owner's address.
        const guest = await auth.handler(post("/sign-in/anonymous", {}));

        await auth.handler(post("/sign-up/email", { email: EMAIL, name: "Stranger", password: PASSWORD }, cookieOf(guest)));

        // The owner resets the password, signs in (mailing a new verification link) and verifies.
        await auth.handler(post("/request-password-reset", { email: EMAIL, redirectTo: "/auth/reset-password" }));

        const [token] = await queuedResetTokens();
        const reset = await auth.handler(post("/reset-password", { newPassword: OWNER_PASSWORD, token: token! }));

        expect(reset.status).toBe(200);

        await auth.handler(post("/sign-in/email", { email: EMAIL, password: OWNER_PASSWORD }));

        const links = await queuedVerificationLinks();
        const verified = await auth.handler(new Request(links.at(-1)!, { headers: { origin: SITE } }));

        expect(verified.status).toBeLessThan(400);
        expect(onGuestConverted).not.toHaveBeenCalled();
        expect(db.verification!.some((row) => String(row.identifier).startsWith("guest-conversion:"))).toBe(false);
    });

    it("ends every sign-in of the account when its password is reset, as a change in the settings does", async () => {
        expect.assertions(3);

        const { auth, db } = await createTestAuth();

        await auth.handler(post("/sign-up/email", { email: EMAIL, name: "Owner", password: PASSWORD }));

        const userId = String(db.user![0]!.id);

        // A sign-in made before the reset (a browser, or a desktop, phone or extension grant: all are `session` rows).
        db.session!.push({
            createdAt: new Date(),
            expiresAt: new Date(Date.now() + 3_600_000),
            id: "old-session",
            token: "old-token",
            updatedAt: new Date(),
            userId,
        });

        await auth.handler(post("/request-password-reset", { email: EMAIL, redirectTo: "/auth/reset-password" }));

        const [token] = await queuedResetTokens();
        const reset = await auth.handler(post("/reset-password", { newPassword: OWNER_PASSWORD, token: token! }));

        expect(token).toBeDefined();
        expect(reset.status).toBe(200);
        expect(db.session!.filter((row) => row.userId === userId)).toStrictEqual([]);
    });

    /** Makes every read of a guest-conversion record fail, as a D1 error would; other verification reads still work. */
    const failGuestRecordReads = async (auth: Awaited<ReturnType<typeof createTestAuth>>["auth"]) => {
        const { internalAdapter } = await auth.$context;
        const find = internalAdapter.findVerificationValue.bind(internalAdapter);

        return vi.spyOn(internalAdapter, "findVerificationValue").mockImplementation(async (identifier) => {
            if (identifier.startsWith("guest-conversion:")) {
                throw new Error("D1 unavailable");
            }

            return find(identifier);
        });
    };

    it("still verifies and signs in when the guest record cannot be read, and keeps the record", async () => {
        expect.assertions(4);

        const onGuestConverted = vi.fn(async () => undefined);
        const { auth, db } = await createTestAuth({ onGuestConverted });
        const guest = await auth.handler(post("/sign-in/anonymous", {}));

        await auth.handler(post("/sign-up/email", { email: EMAIL, name: "Member", password: PASSWORD }, cookieOf(guest)));
        await failGuestRecordReads(auth);

        const [link] = await queuedVerificationLinks();
        const verified = await auth.handler(new Request(link!, { headers: { origin: SITE } }));
        const signIn = await auth.handler(post("/sign-in/email", { email: EMAIL, password: PASSWORD }));

        expect(verified.status).toBeLessThan(400);
        expect(signIn.status).toBe(200);
        expect(onGuestConverted).not.toHaveBeenCalled();
        expect(db.verification!.some((row) => String(row.identifier).startsWith("guest-conversion:"))).toBe(true);
    });

    it("still refuses an unverified sign-in with EMAIL_NOT_VERIFIED when the guest record cannot be read", async () => {
        expect.assertions(2);

        const { auth } = await createTestAuth({ onGuestConverted: async () => undefined });
        const guest = await auth.handler(post("/sign-in/anonymous", {}));

        await auth.handler(post("/sign-up/email", { email: EMAIL, name: "Member", password: PASSWORD }, cookieOf(guest)));
        await failGuestRecordReads(auth);

        const signIn = await auth.handler(post("/sign-in/email", { email: EMAIL, password: PASSWORD }));

        expect(signIn.status).toBe(403);
        expect(((await signIn.json()) as { code?: string }).code).toBe("EMAIL_NOT_VERIFIED");
    });

    it("still answers a guest's sign-up when its session cannot be read", async () => {
        expect.assertions(3);

        const { auth, db } = await createTestAuth({ onGuestConverted: async () => undefined });
        const guest = await auth.handler(post("/sign-in/anonymous", {}));
        const { internalAdapter } = await auth.$context;
        let reads = 0;

        // The only session read in a sign-up is the guest-conversion hook's, after the account exists.
        vi.spyOn(internalAdapter, "findSession").mockImplementation(async () => {
            reads += 1;

            throw new Error("D1 unavailable");
        });

        // Without the signed session cache, so every session read goes to the store.
        const tokenOnly = cookieOf(guest)
            .split("; ")
            .filter((cookie) => !cookie.includes("session_data"))
            .join("; ");
        const signUp = await auth.handler(post("/sign-up/email", { email: EMAIL, name: "Member", password: PASSWORD }, tokenOnly));

        expect(signUp.status).toBe(200);
        expect(db.user!.some((row) => row.email === EMAIL)).toBe(true);
        expect(reads).toBe(1);
    });
});
