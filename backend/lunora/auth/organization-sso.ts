/**
 * Single sign-on of one organization: its own OpenID Connect or SAML identity provider, through `@better-auth/sso`.
 *
 * The plugin does the protocols; this wrapper decides who may set a provider up and whom it may sign in:
 *
 * - The plugin's management routes let any organization admin register a provider for any domain, so none of them is served.
 *   {@link organizationSso} serves its own four: an OWNER, their own session, an organization that proved a domain, one provider each.
 * - A provider is trusted for the organization's VERIFIED domains only (`organization-security/domains.ts`), and only for a person who
 *   is in the organization or invited to it ({@link judgeSsoUser}, on every sign-in): an identity provider asserts any address its
 *   administrator types, so without this it could open a stranger's account, or one of somebody who left.
 * - The client secret and the SAML configuration are stored encrypted (`encryptedAtRest`).
 */
import { getCurrentAdapter } from "@better-auth/core/context";
import { isPublicRoutableHost } from "@better-auth/core/utils/host";
import { discoverOIDCConfig, DiscoveryError, sso } from "@better-auth/sso";
import type { BetterAuthPlugin } from "better-auth";
import { APIError, createAuthEndpoint, createAuthMiddleware, sessionMiddleware } from "better-auth/api";
import { decodeJwt } from "jose";
import { IdentityProvider } from "samlify";
import { string, strictObject, url, object } from "zod";

import type { TeamPlanReader } from "../billing/team-plan";
import { isTeamLimitInForce, isTeamPlan } from "../billing/team-plan";
import { decryptKey, encryptKey } from "../lib/encryption";
import { authLogger } from "../lib/logger";
import { MAX_LENGTH } from "../lib/validators";
import { domainOfEmail } from "../organization-security/domain-name";
import { excludedAddressDigest } from "./lib/excluded-address";
import { FRESH_SIGN_IN_REQUIRED, isRecentProof } from "../organization-security/own-session";
import { SSO_PROVIDER_PREFIX } from "../organization-security/sso-provider";
import { teamPlanApiError } from "./team-plan-guard";

/** better-auth's own paths for the two ways an identity provider answers. */
export const SSO_OIDC_CALLBACK_PATH = "/sso/callback/:providerId";
export const SSO_SAML_CALLBACK_PATH = "/sso/saml2/sp/acs/:providerId";

export const SSO_NOT_AVAILABLE = "SSO_NOT_AVAILABLE";
export const SSO_EMAIL_OUTSIDE_DOMAIN = "SSO_EMAIL_OUTSIDE_DOMAIN";
export const SSO_NOT_A_MEMBER = "SSO_NOT_A_MEMBER";
export const SSO_ACCEPT_INVITATION = "SSO_ACCEPT_INVITATION";
export const SSO_JOIN_FIRST = "SSO_JOIN_FIRST";
export const SSO_ADMIN_ACCOUNT = "SSO_ADMIN_ACCOUNT";
export const SSO_EMAIL_UNVERIFIED = "SSO_EMAIL_UNVERIFIED";

/**
 * The browser a SAML sign-in was started in, as its `RelayState`. The plugin does not check it, because its own cookie is not sent with
 * the provider's cross-site POST: without a check, a member could hand their own answer to somebody else's browser and sign it in as
 * themselves. This cookie is sent there, and names nothing but the request.
 */
const SAML_REQUEST_COOKIE = "sso_request";
const SAML_REQUEST_MAX_AGE_SECONDS = 10 * 60;

/** The page a refused answer returns to, which has words for the code. */
export const SSO_PAGE_PATH = "/auth/sso";

interface ProviderRow {
    domain: string;
    domainVerified?: boolean | null;
    id: string;
    issuer: string;
    oidcConfig?: string | null;
    organizationId?: string | null;
    providerId: string;
    samlConfig?: string | null;
    userId: string;
}

interface Condition {
    field: string;
    operator?: "gt" | "in";
    value: unknown;
}

interface SsoAdapter {
    findMany: (input: { limit?: number; model: string; where: Condition[] }) => Promise<unknown[]>;
    findOne: (input: { model: string; where: Condition[] }) => Promise<unknown>;
    update: (input: { model: string; update: Record<string, unknown>; where: Condition[] }) => Promise<unknown>;
    updateMany: (input: { model: string; update: Record<string, unknown>; where: Condition[] }) => Promise<unknown>;
}

const refuse = (code: string, message: string): APIError => new APIError("FORBIDDEN", { code, message });

const readProvider = async (adapter: SsoAdapter, providerId: string): Promise<ProviderRow | null> =>
    (await adapter.findOne({ model: "ssoProvider", where: [{ field: "providerId", value: providerId }] })) as ProviderRow | null;

/** The organization whose identity provider this is, for the session it starts; `undefined` for a provider that is gone. */
export const organizationOfProvider = async (adapter: unknown, providerId: string): Promise<string | undefined> => {
    const provider = await readProvider(adapter as SsoAdapter, providerId);

    return provider?.organizationId ?? undefined;
};

/** The organization that lets a person with this address join (`domain-join.ts`). */
type DomainJoin = (address: string) => Promise<string | undefined>;

interface SsoPerson {
    email: string;
    /** An administrator of the installation. */
    isAdmin: boolean;
    /** The account this sign-in found, or `undefined` for one it creates. */
    userId?: string;
}

/**
 * Whether an organization's provider may sign this person in. An account that was there before has to be a MEMBER's: an owner can invite any
 * address of their domain alone, so an invitation nobody accepted must not open the account behind it. It is enough to create one.
 */
const judgeSsoUser = async (
    adapter: SsoAdapter,
    providerId: string,
    person: SsoPerson,
    joins: DomainJoin | undefined,
    teamPlan: TeamPlanReader | undefined,
): Promise<APIError | undefined> => {
    const provider = await readProvider(adapter, providerId);

    if (!provider?.organizationId || provider.domainVerified !== true) {
        return refuse(SSO_NOT_AVAILABLE, "This single sign-on is not available any more.");
    }

    // What an administrator may do reaches past any organization, so no organization's provider opens their account.
    if (person.isAdmin) {
        return refuse(SSO_ADMIN_ACCOUNT, "An administrator's account cannot be opened through an organization's single sign-on.");
    }

    const { domain, organizationId } = provider;
    const emailDomain = domainOfEmail(person.email);

    if (emailDomain === undefined || !domain.split(",").includes(emailDomain)) {
        return refuse(SSO_EMAIL_OUTSIDE_DOMAIN, "Your identity provider sent an address outside your organization's domains.");
    }

    const where = [{ field: "organizationId", value: organizationId }];

    if (person.userId !== undefined && (await adapter.findOne({ model: "member", where: [{ field: "userId", value: person.userId }, ...where] })) !== null) {
        return undefined;
    }

    // Nobody new joins an organization that is not on Team, so no account is made for them (and one that is there is not sent to join first, which
    // would be refused too). A plan that cannot be read throws: the sign-in fails and can be tried again.
    if (teamPlan && isTeamLimitInForce()) {
        const facts = await teamPlan(organizationId);

        if (facts !== null && !isTeamPlan(facts)) {
            return teamPlanApiError(organizationId);
        }
    }

    const isOpenToDomain =
        (await joins?.(person.email)) === organizationId &&
        (await adapter.findOne({
            model: "organizationExclusions",
            where: [...where, { field: "addressDigest", value: await excludedAddressDigest(person.email) }],
        })) === null;

    if (isOpenToDomain) {
        return person.userId === undefined ? undefined : refuse(SSO_JOIN_FIRST, "Join the organization in your settings first.");
    }

    const invitation = await adapter.findOne({
        model: "invitation",
        where: [
            ...where,
            { field: "email", value: person.email.toLowerCase() },
            { field: "status", value: "pending" },
            { field: "expiresAt", operator: "gt", value: new Date() },
        ],
    });

    if (invitation === null) {
        return refuse(SSO_NOT_A_MEMBER, "You are not in this organization. Ask one of its owners to invite you.");
    }

    return person.userId === undefined ? undefined : refuse(SSO_ACCEPT_INVITATION, "Accept the organization's invitation first.");
};

type HookContext = { context: { adapter: unknown }; params?: unknown; path?: string } | null | undefined;

/** The provider whose answer is being handled, or `undefined` on any other route. */
export const ssoProviderOf = (ctx: HookContext): string | undefined => {
    if (ctx?.path !== SSO_OIDC_CALLBACK_PATH && ctx?.path !== SSO_SAML_CALLBACK_PATH) {
        return undefined;
    }

    const { providerId } = (ctx.params ?? {}) as { providerId?: unknown };

    // The path says so, and a route without its parameter is not one to let anybody through.
    return typeof providerId === "string" ? providerId : "";
};

/** The accounts a sign-in is creating, by its request's context: their link and session are written before anyone could be a member. */
const creating = new WeakMap<object, string>();

/**
 * Judged at each row an identity provider's answer writes (the account it creates, the link it adds, the session it starts), so there is
 * no way through that a changed library route could open: better-auth reads the refusal's code and shows it.
 */
const assertSsoUser = async (
    ctx: HookContext,
    person: { email?: unknown; userId?: unknown },
    joins: DomainJoin | undefined,
    teamPlan: TeamPlanReader | undefined,
): Promise<void> => {
    const providerId = ssoProviderOf(ctx);

    if (providerId === undefined || !ctx) {
        return;
    }

    // Where the store has transactions, the user this sign-in just created is only visible inside its own.
    const adapter = (await getCurrentAdapter(ctx.context.adapter as never)) as unknown as SsoAdapter;
    const known =
        typeof person.userId === "string"
            ? ((await adapter.findOne({ model: "user", where: [{ field: "id", value: person.userId }] })) as {
                  email: string;
                  id: string;
                  role?: string | null;
              } | null)
            : null;
    const email = known?.email ?? (typeof person.email === "string" ? person.email : "");
    const isNew = known === null || creating.get(ctx.context) === email.toLowerCase();
    const refusal = await judgeSsoUser(adapter, providerId, { email, isAdmin: known?.role === "admin", ...(!isNew && { userId: known.id }) }, joins, teamPlan);

    if (refusal) {
        throw refusal;
    }

    if (known === null) {
        creating.set(ctx.context, email.toLowerCase());
    }
};

/**
 * The link an answer writes or refreshes, before it is stored. The provider's tokens are for reading a profile Neore already has, so none is
 * kept. And an address the provider itself calls unverified is nobody's: on an issuer that others share, anybody could have typed it.
 */
const judgeSsoLink = async (ctx: HookContext, link: { idToken?: unknown }): Promise<{ data: Record<string, null> } | undefined> => {
    const providerId = ssoProviderOf(ctx);

    if (providerId === undefined || !ctx) {
        return undefined;
    }

    if (ctx.path === SSO_OIDC_CALLBACK_PATH) {
        // The callback checked the token's signature; only what it says is read here. Some providers send the claim as text.
        const claims = typeof link.idToken === "string" ? decodeJwt(link.idToken) : undefined;

        if (claims === undefined || String(claims.email_verified) === "false") {
            throw refuse(SSO_EMAIL_UNVERIFIED, "Your identity provider has not verified your email address.");
        }

        // The account keeps the address it has. One the provider now gives another address, outside the domains, is not signed in any more.
        const provider = await readProvider((await getCurrentAdapter(ctx.context.adapter as never)) as unknown as SsoAdapter, providerId);
        const { mapping } = JSON.parse(provider?.oidcConfig ?? "{}") as { mapping?: { email?: string } };
        const address = claims[mapping?.email ?? "email"];

        if (typeof address === "string" && provider?.domain.split(",").includes(domainOfEmail(address) ?? "") !== true) {
            throw refuse(SSO_EMAIL_OUTSIDE_DOMAIN, "Your identity provider sent an address outside your organization's domains.");
        }
    }

    return {
        data: { accessToken: null, accessTokenExpiresAt: null, idToken: null, refreshToken: null, refreshTokenExpiresAt: null },
    };
};

/** Both configurations hold secrets, or could. Encrypted as they are written and read, so better-auth sees them as it stored them. */
const encryptedAtRest = {
    input: async (value: unknown) => (typeof value === "string" ? await encryptKey(value, "organization-sso") : value),
    output: async (value: unknown) => (typeof value === "string" ? await decryptKey(value, "organization-sso") : value),
};

/** Where an identity provider keeps the address, when not in `email`: a claim's or an attribute's name, which can be a URI. */
const emailFieldSchema = string().trim().min(1).max(200).optional();

const oidcInputSchema = strictObject({
    clientId: string().trim().min(1).max(MAX_LENGTH.short),
    clientSecret: string().trim().min(1).max(2000),
    emailField: emailFieldSchema,
    issuer: url({ protocol: /^https?$/u }).max(MAX_LENGTH.url),
});

const samlInputSchema = strictObject({
    emailField: emailFieldSchema,
    /** The identity provider's metadata document. */
    metadata: string().trim().min(1).max(100_000),
});

const connectInputSchema = strictObject({
    oidc: oidcInputSchema.optional(),
    organizationId: string().min(1).max(MAX_LENGTH.id),
    saml: samlInputSchema.optional(),
});

/** `issuer` stays: changing whose identity provider it is needs a new connection, and better-auth refuses it while accounts are linked. */
const updateInputSchema = strictObject({
    oidc: oidcInputSchema.omit({ issuer: true }).partial().optional(),
    organizationId: string().min(1).max(MAX_LENGTH.id),
    saml: samlInputSchema.partial().optional(),
});

export interface OrganizationSsoOptions {
    /** Whether the person may set single sign-on up for the organization (`organization-security/features.ts`). */
    isFeatureOn: (caller: { organizationId: string; userId: string }) => Promise<boolean>;
    joins?: DomainJoin;
    /** Told of a change that was made, for the audit log. */
    onChanged?: (change: { actorId: string; kind: "sso.added" | "sso.changed" | "sso.removed"; organizationId: string; protocol?: string }) => Promise<void>;
    siteUrl: string;
    /** The plan of an organization: a person who is not a member yet is refused with `TEAM_PLAN_REQUIRED` while it is not on Team. Unset: nobody is. */
    teamPlan?: TeamPlanReader;
}

const emailMapping = (field: string | undefined): object => (field === undefined ? {} : { mapping: { email: field } });

/** What the service provider calls itself in SAML, one per connection: the audience an assertion must name. */
const samlEntityId = (siteUrl: string, providerId: string): string => new URL(`/api/auth/sso/saml2/sp/metadata?providerId=${providerId}`, siteUrl).href;

const protocolOf = (provider: ProviderRow): "oidc" | "saml" => (provider.samlConfig ? "saml" : "oidc");

/** One connection an organization, so its id is known, and with it the addresses an owner has to enter at their provider BEFORE connecting it. */
const providerIdOf = (organizationId: string): string => `${SSO_PROVIDER_PREFIX}${organizationId}`;

/** What the identity provider is told about Neore. */
const setupOf = (organizationId: string, siteUrl: string) => {
    const providerId = providerIdOf(organizationId);
    const at = (path: string) => new URL(`/api/auth${path}`, siteUrl).href;

    return {
        assertionUrl: at(`/sso/saml2/sp/acs/${providerId}`),
        entityId: samlEntityId(siteUrl, providerId),
        redirectUrl: at(`/sso/callback/${providerId}`),
    };
};

/** What an owner sees of a connection: never the secret, only that there is one. */
const describe = (provider: ProviderRow) => {
    const oidc = provider.oidcConfig ? (JSON.parse(provider.oidcConfig) as { clientId?: string; mapping?: { email?: string } }) : undefined;
    const saml = provider.samlConfig ? (JSON.parse(provider.samlConfig) as { mapping?: { email?: string } }) : undefined;

    return {
        clientId: oidc?.clientId ?? null,
        domains: provider.domainVerified === true ? provider.domain.split(",") : [],
        emailField: oidc?.mapping?.email ?? saml?.mapping?.email ?? null,
        issuer: oidc ? provider.issuer : null,
        protocol: protocolOf(provider),
    };
};

interface EndpointContext {
    body: { organizationId: string };
    context: { adapter: unknown; session: { session: Record<string, unknown>; user: { id: string; isAnonymous?: boolean | null } } };
}

/**
 * The caller is an owner of the named organization, in a sign-in of their own. Their role is read now, not from the session, and so is the
 * session itself (`isChange`): better-auth's may be a minute old, and a code confirmed since would be missing from it.
 */
const requireOwner = async (ctx: EndpointContext, organizationId: string, { isChange }: { isChange: boolean }): Promise<string> => {
    const { session, user } = ctx.context.session;

    // A guest's account ends when they sign up, and the connection would go on naming it.
    if (user.isAnonymous === true) {
        throw refuse("FORBIDDEN", "Create an account to set up single sign-on.");
    }

    if (session.impersonatedBy) {
        throw refuse("FORBIDDEN", "Single sign-on cannot be changed while impersonating.");
    }

    const member = (await (ctx.context.adapter as SsoAdapter).findOne({
        model: "member",
        where: [
            { field: "userId", value: user.id },
            { field: "organizationId", value: organizationId },
        ],
    })) as { role: string } | null;

    if (member?.role !== "owner") {
        throw refuse("FORBIDDEN", "Only organization owners can manage single sign-on.");
    }

    if (isChange) {
        const current = (await (ctx.context.adapter as SsoAdapter).findOne({ model: "session", where: [{ field: "id", value: session.id }] })) as {
            authenticatedAt?: number | null;
            clientGrant?: string | null;
            secondFactorAt?: number | null;
        } | null;

        if (current === null || (current.clientGrant && current.clientGrant !== "desktop")) {
            throw refuse("FORBIDDEN", "Open Neore in your browser to change single sign-on.");
        }

        if (!isRecentProof(current, Date.now())) {
            throw refuse(FRESH_SIGN_IN_REQUIRED, "Confirm that it is you first.");
        }
    }

    return user.id;
};

const providerOf = async (adapter: unknown, organizationId: string): Promise<ProviderRow | null> =>
    (await (adapter as SsoAdapter).findOne({ model: "ssoProvider", where: [{ field: "organizationId", value: organizationId }] })) as ProviderRow | null;

const requireProvider = async (adapter: unknown, organizationId: string): Promise<ProviderRow> => {
    const provider = await providerOf(adapter, organizationId);

    if (!provider) {
        throw new APIError("NOT_FOUND", { code: SSO_NOT_AVAILABLE, message: "This organization has no single sign-on." });
    }

    return provider;
};

/** What a failed discovery is called for the page, which has words for each. Any other: the address cannot be used. */
const DISCOVERY_CODES: Readonly<Record<string, string>> = {
    discovery_incomplete: "SSO_ISSUER_INCOMPLETE",
    discovery_not_found: "SSO_ISSUER_NOT_FOUND",
    discovery_timeout: "SSO_ISSUER_TIMEOUT",
    issuer_mismatch: "SSO_ISSUER_MISMATCH",
    unsupported_token_auth_method: "SSO_ISSUER_INCOMPLETE",
};

/**
 * Refuses a metadata document that signs nobody in: the plugin stores any text, and it would fail on the members' next sign-in instead. It has
 * to name the provider, a certificate its answers are checked with, and an https page to send people to.
 */
const assertUsableMetadata = (metadata: string): void => {
    try {
        const { entityMeta } = IdentityProvider({ metadata });
        const signInPage: unknown = entityMeta.getSingleSignOnService("redirect");

        if (
            typeof entityMeta.getEntityID() === "string" &&
            entityMeta.getX509Certificate("signing") &&
            typeof signInPage === "string" &&
            URL.canParse(signInPage) &&
            new URL(signInPage).protocol === "https:"
        ) {
            return;
        }
    } catch (error) {
        // The parser's message can quote the document.
        authLogger.warn("[auth] a SAML metadata document could not be read", { error: error instanceof Error ? error.name : "unknown" });
    }

    throw new APIError("BAD_REQUEST", { code: "SSO_METADATA_INVALID", message: "Neore cannot use this metadata document." });
};

/**
 * Where an issuer's endpoints are, asked once while connecting and stored. The plugin would do it itself, but only for issuers the
 * operator listed as trusted origins, and these are the owners' own. Every address it names must be public and https instead; the plugin
 * asks the same of the host again before each request (`trusted`: an address the operator did list, such as a provider inside a company network).
 */
const discover = async (issuer: string, isTrusted: (url: string) => boolean) => {
    const isAllowed = (address: string): boolean => {
        if (!URL.canParse(address)) {
            return false;
        }

        const { hostname, protocol } = new URL(address);

        return isTrusted(address) || (protocol === "https:" && isPublicRoutableHost(hostname));
    };

    try {
        const config = await discoverOIDCConfig({ issuer, isTrustedOrigin: isAllowed });

        return {
            authorizationEndpoint: config.authorizationEndpoint,
            discoveryEndpoint: config.discoveryEndpoint,
            issuer: config.issuer,
            jwksEndpoint: config.jwksEndpoint,
            tokenEndpoint: config.tokenEndpoint,
            tokenEndpointAuthentication: config.tokenEndpointAuthentication,
            ...(config.userInfoEndpoint && { userInfoEndpoint: config.userInfoEndpoint }),
        };
    } catch (error) {
        if (error instanceof DiscoveryError) {
            throw new APIError("BAD_REQUEST", { code: DISCOVERY_CODES[error.code] ?? "SSO_ISSUER_UNUSABLE", message: "Neore cannot use this issuer address." });
        }

        throw error;
    }
};

const provedDomains = async (adapter: SsoAdapter, organizationId: string): Promise<string[]> => {
    const rows = (await adapter.findMany({ model: "organizationDomains", where: [{ field: "organizationId", value: organizationId }] })) as {
        domain: string;
        verifiedDomain?: string | null;
    }[];

    return rows.filter((row) => row.verifiedDomain).map((row) => row.domain);
};

/**
 * Refuses with `TEAM_PLAN_REQUIRED` unless the organization is on Team. Asked after the owner and the feature, so nobody is told to buy Team for
 * what is closed to them anyway. A plan that cannot be read throws: a change is refused rather than guessed. Nothing is asked while no reader is wired.
 */
const requireTeam = async (teamPlan: TeamPlanReader | undefined, organizationId: string): Promise<void> => {
    if (!teamPlan || !isTeamLimitInForce()) {
        return;
    }

    const facts = await teamPlan(organizationId);

    if (facts !== null && !isTeamPlan(facts)) {
        throw teamPlanApiError(organizationId);
    }
};

/** The entity id an identity provider's metadata names; `undefined` when it cannot be read, which is never the stored one. */
const entityIdOf = (metadata: string | undefined): string | undefined => {
    try {
        return metadata === undefined ? undefined : IdentityProvider({ metadata }).entityMeta.getEntityID();
    } catch {
        return undefined;
    }
};

/** The metadata document stored for a SAML connection. */
const storedMetadata = (provider: ProviderRow): string | undefined => {
    try {
        return (JSON.parse(provider.samlConfig ?? "{}") as { idpMetadata?: { metadata?: string } }).idpMetadata?.metadata;
    } catch {
        return undefined;
    }
};

const pairOf = <T>(oidc: T | undefined, saml: T | undefined): boolean => (oidc === undefined) === (saml === undefined);

export const organizationSso = (options: OrganizationSsoOptions) => {
    const { isFeatureOn, joins, onChanged, siteUrl, teamPlan } = options;
    const base = sso({
        // Nobody becomes a member by signing in here; joining by domain is the organization's own switch (`organization-security/domains.ts`).
        domainVerification: { enabled: true },
        organizationProvisioning: { disabled: true },
        saml: {
            algorithms: { onDeprecated: "reject" },
            allowIdpInitiated: false,
            enableInResponseToValidation: true,
            requireTimestamps: true,
        },
    });
    const { acsEndpoint, callbackSSO, deleteSSOProvider, registerSSOProvider, signInSSO, spMetadata, updateSSOProvider } = base.endpoints;
    const { fields } = base.schema.ssoProvider as { fields: Record<string, object> };

    fields.oidcConfig = { ...fields.oidcConfig, transform: encryptedAtRest };
    fields.samlConfig = { ...fields.samlConfig, transform: encryptedAtRest };

    /** Runs one of the plugin's own routes, which this one stands in front of, with a body made here. */
    const call = async (endpoint: (input: never) => Promise<unknown>, ctx: object, body: object): Promise<unknown> =>
        await endpoint({ ...ctx, asResponse: false, body, returnHeaders: false, returnStatus: false } as never);

    return {
        endpoints: {
            acsEndpoint,
            callbackSSO,
            connectOrganizationSso: createAuthEndpoint(
                "/organization-sso/connect",
                { body: connectInputSchema, method: "POST", use: [sessionMiddleware] },
                async (ctx) => {
                    const { oidc, organizationId, saml } = ctx.body;
                    const userId = await requireOwner(ctx as never, organizationId, { isChange: true });

                    if (!(await isFeatureOn({ organizationId, userId }))) {
                        throw refuse("FORBIDDEN", "Single sign-on is not available for your organization.");
                    }

                    await requireTeam(teamPlan, organizationId);

                    if (pairOf<unknown>(oidc, saml)) {
                        throw new APIError("BAD_REQUEST", { message: "Send either an OpenID Connect or a SAML configuration." });
                    }

                    if (await providerOf(ctx.context.adapter, organizationId)) {
                        throw new APIError("CONFLICT", { message: "This organization has single sign-on already. Remove it first." });
                    }

                    const adapter = ctx.context.adapter as unknown as SsoAdapter;
                    const verified = await provedDomains(adapter, organizationId);

                    if (verified.length === 0) {
                        throw new APIError("BAD_REQUEST", { code: "SSO_NEEDS_A_DOMAIN", message: "Verify a domain of your organization first." });
                    }

                    const discovered = oidc && (await discover(oidc.issuer, (address) => ctx.context.isTrustedOrigin(address, { allowRelativePaths: false })));
                    const providerId = providerIdOf(organizationId);

                    if (saml) {
                        assertUsableMetadata(saml.metadata);
                    }

                    // Again: discovery above went out to another server, and Team may have ended while it answered. Nothing is stored yet.
                    await requireTeam(teamPlan, organizationId);

                    await call(registerSSOProvider as never, ctx, {
                        domain: verified.join(","),
                        issuer: discovered?.issuer ?? samlEntityId(siteUrl, providerId),
                        organizationId,
                        providerId,
                        ...(oidc && {
                            oidcConfig: {
                                ...discovered,
                                clientId: oidc.clientId,
                                clientSecret: oidc.clientSecret,
                                pkce: true,
                                scopes: ["openid", "email", "profile"],
                                skipDiscovery: true,
                                ...emailMapping(oidc.emailField),
                            },
                        }),
                        ...(saml && {
                            samlConfig: {
                                // Asked for by the plugin's schema, and not read when there is a metadata document.
                                entryPoint: siteUrl,
                                idpMetadata: { metadata: saml.metadata },
                                wantAssertionsSigned: true,
                                ...emailMapping(saml.emailField),
                            },
                        }),
                    });

                    // The domains were proved by the organization itself, so this provider needs no proof of its own. Twice: a domain taken
                    // back between the read and the write of the first would stay on the provider.
                    for (let round = 0; round < 2; round += 1) {
                        const current = await provedDomains(adapter, organizationId);

                        await adapter.update({
                            model: "ssoProvider",
                            update: current.length === 0 ? { domainVerified: false } : { domain: current.join(","), domainVerified: true },
                            where: [{ field: "providerId", value: providerId }],
                        });
                    }

                    await onChanged?.({ actorId: userId, kind: "sso.added", organizationId, protocol: oidc ? "oidc" : "saml" });

                    return ctx.json({ connection: describe(await requireProvider(adapter, organizationId)) });
                },
            ),
            getOrganizationSso: createAuthEndpoint(
                "/organization-sso/get",
                { method: "GET", query: object({ organizationId: string().min(1).max(MAX_LENGTH.id) }), use: [sessionMiddleware] },
                async (ctx) => {
                    await requireOwner(ctx as never, ctx.query.organizationId, { isChange: false });

                    const provider = await providerOf(ctx.context.adapter, ctx.query.organizationId);

                    // Whether a connection may be set up or its address field changed; repairing one is open either way (`updateOrganizationSso`).
                    const facts = teamPlan && isTeamLimitInForce() ? await teamPlan(ctx.query.organizationId) : null;

                    return ctx.json({
                        connection: provider && describe(provider),
                        isTeamPlan: facts === null || isTeamPlan(facts),
                        setup: setupOf(ctx.query.organizationId, siteUrl),
                    });
                },
            ),
            removeOrganizationSso: createAuthEndpoint(
                "/organization-sso/remove",
                { body: strictObject({ organizationId: string().min(1).max(MAX_LENGTH.id) }), method: "POST", use: [sessionMiddleware] },
                async (ctx) => {
                    const { organizationId } = ctx.body;
                    const userId = await requireOwner(ctx as never, organizationId, { isChange: true });
                    const { providerId } = await requireProvider(ctx.context.adapter, organizationId);

                    await call(deleteSSOProvider as never, ctx, { providerId });
                    // What it signed in stays signed in, but proves nothing to the organization's rule any more.
                    await (ctx.context.adapter as unknown as SsoAdapter).updateMany({
                        model: "session",
                        update: { ssoOrganizationId: null },
                        where: [{ field: "ssoOrganizationId", value: organizationId }],
                    });
                    await onChanged?.({ actorId: userId, kind: "sso.removed", organizationId });

                    return ctx.json({ removed: true });
                },
            ),
            signInSSO,
            spMetadata,
            updateOrganizationSso: createAuthEndpoint(
                "/organization-sso/update",
                { body: updateInputSchema, method: "POST", use: [sessionMiddleware] },
                async (ctx) => {
                    const { oidc, organizationId, saml } = ctx.body;
                    const userId = await requireOwner(ctx as never, organizationId, { isChange: true });
                    const provider = await requireProvider(ctx.context.adapter, organizationId);

                    if (pairOf<unknown>(oidc, saml) || (protocolOf(provider) === "oidc") !== (oidc !== undefined)) {
                        throw new APIError("BAD_REQUEST", { message: "This organization signs in with the other protocol." });
                    }

                    // Replacing a client secret, a client id or a metadata document of the SAME identity provider REPAIRS the connection that is there: its issuer,
                    // domains, organization and protocol cannot change here, so it signs in the same people. A repair asks neither the feature (an owner can mend a
                    // provider after the feature closed, which is why this route never asked) nor the plan: an expired certificate must not lock an organization
                    // out of its own sign-in. Two things are changes, not repairs, and need both: an address field that differs from the stored one (the form sends
                    // the stored one back on every save, which is no change), and metadata whose entity id is not the stored one, which is another identity
                    // provider. A request that mixes a repair with a change is refused whole. Nothing here runs while the limit is not in force.
                    if (isTeamLimitInForce()) {
                        const stored = describe(provider);
                        const sentField = (oidc ?? saml)?.emailField;
                        const isOtherProvider = saml?.metadata !== undefined && entityIdOf(saml.metadata) !== entityIdOf(storedMetadata(provider));

                        if ((sentField !== undefined && sentField !== (stored.emailField ?? "email")) || isOtherProvider) {
                            if (!(await isFeatureOn({ organizationId, userId }))) {
                                throw refuse("FORBIDDEN", "Single sign-on is not available for your organization.");
                            }

                            await requireTeam(teamPlan, organizationId);
                        }
                    }

                    if (saml?.metadata !== undefined) {
                        assertUsableMetadata(saml.metadata);
                    }

                    await call(updateSSOProvider as never, ctx, {
                        providerId: provider.providerId,
                        ...(oidc && {
                            oidcConfig: {
                                ...(oidc.clientId !== undefined && { clientId: oidc.clientId }),
                                ...(oidc.clientSecret !== undefined && { clientSecret: oidc.clientSecret }),
                                ...emailMapping(oidc.emailField),
                            },
                        }),
                        ...(saml && {
                            samlConfig: {
                                ...(saml.metadata !== undefined && { idpMetadata: { metadata: saml.metadata } }),
                                ...emailMapping(saml.emailField),
                            },
                        }),
                    });
                    await onChanged?.({ actorId: userId, kind: "sso.changed", organizationId });

                    return ctx.json({ connection: describe(await requireProvider(ctx.context.adapter, organizationId)) });
                },
            ),
        },
        hooks: {
            after: [
                {
                    handler: createAuthMiddleware(async (ctx) => {
                        const { returned } = ctx.context;
                        const target = returned instanceof Error ? undefined : (returned as { url?: unknown } | undefined)?.url;
                        const relayState = typeof target === "string" && URL.canParse(target) ? new URL(target).searchParams.get("RelayState") : null;

                        if (relayState !== null) {
                            const cookie = ctx.context.createAuthCookie(SAML_REQUEST_COOKIE, {
                                httpOnly: true,
                                maxAge: SAML_REQUEST_MAX_AGE_SECONDS,
                                sameSite: "none",
                                secure: true,
                            });

                            await ctx.setSignedCookie(cookie.name, relayState, ctx.context.secret, cookie.attributes);
                        }
                    }),
                    matcher: (ctx) => ctx.path === "/sign-in/sso",
                },
            ],
            before: [
                {
                    handler: createAuthMiddleware(async (ctx) => {
                        const cookie = ctx.context.createAuthCookie(SAML_REQUEST_COOKIE);
                        const expected = await ctx.getSignedCookie(cookie.name, ctx.context.secret);
                        const { RelayState } = (ctx.body ?? {}) as { RelayState?: unknown };

                        if (typeof expected !== "string" || expected !== RelayState) {
                            throw ctx.redirect(new URL(`${SSO_PAGE_PATH}?error=SSO_OTHER_BROWSER`, siteUrl).href);
                        }
                    }),
                    matcher: (ctx) => ctx.path === SSO_SAML_CALLBACK_PATH || ctx.path?.startsWith("/sso/saml2/sp/acs/") === true,
                },
                {
                    // The plugin would read every provider of the installation to match a domain, and pass a caller's scopes and
                    // parameters on to the identity provider: here an address finds its organization by the verified domain alone.
                    handler: createAuthMiddleware(async (ctx) => {
                        const body = (ctx.body ?? {}) as Record<string, unknown>;
                        const adapter = ctx.context.adapter as unknown as SsoAdapter;
                        const notFound = new APIError("NOT_FOUND", { code: SSO_NOT_AVAILABLE, message: "There is no single sign-on for this address." });

                        if (
                            body.additionalParams !== undefined ||
                            body.scopes !== undefined ||
                            body.domain !== undefined ||
                            body.organizationSlug !== undefined
                        ) {
                            throw new APIError("BAD_REQUEST", { message: "Send an address or a provider id." });
                        }

                        if (typeof body.providerId === "string") {
                            return undefined;
                        }

                        const domain = typeof body.email === "string" ? domainOfEmail(body.email) : undefined;
                        const row =
                            domain &&
                            ((await adapter.findOne({ model: "organizationDomains", where: [{ field: "verifiedDomain", value: domain }] })) as {
                                organizationId: string;
                            } | null);
                        const provider = row && (await providerOf(adapter, row.organizationId));

                        if (!provider) {
                            throw notFound;
                        }

                        return { context: { body: { providerId: provider.providerId } } };
                    }),
                    matcher: (ctx) => ctx.path === "/sign-in/sso",
                },
            ],
        },
        id: "sso",
        init: (context) => {
            // Its type leaves `init` out: what it adds is the origin exemption of the SAML answer, which comes from the identity provider's page.
            const inherited = (base as unknown as { init: (context: unknown) => { context?: { skipOriginCheck?: string[] } } }).init(context);

            return {
                ...(inherited.context && { context: inherited.context }),
                options: {
                    databaseHooks: {
                        account: {
                            create: {
                                before: async (account, ctx) => {
                                    await assertSsoUser(ctx, { userId: account.userId }, joins, teamPlan);

                                    return (await judgeSsoLink(ctx, account)) as undefined;
                                },
                            },
                            update: {
                                before: async (account, ctx) => {
                                    const link = await judgeSsoLink(ctx, account);

                                    return link as undefined;
                                },
                            },
                        },
                        session: {
                            create: {
                                before: async (session, ctx) => {
                                    await assertSsoUser(ctx, { userId: session.userId }, joins, teamPlan);
                                },
                            },
                        },
                        user: {
                            create: {
                                // Ahead of the invite gate, which admits an address only when it is verified: the organization proved the domain.
                                before: async (user, ctx) => {
                                    await assertSsoUser(ctx, { email: user.email }, joins, teamPlan);

                                    return ssoProviderOf(ctx) === undefined ? undefined : { data: { ...user, emailVerified: true } };
                                },
                            },
                        },
                    },
                },
            };
        },
        schema: {
            ...base.schema,
            /** Read by the routes above through better-auth's adapter; written by `organization-security/domains.ts`. */
            organizationDomains: {
                fields: {
                    createdAt: { required: false, type: "number" },
                    domain: { required: true, type: "string" },
                    organizationId: { required: true, type: "string" },
                    proofMissingSince: { required: false, type: "number" },
                    token: { required: false, returned: false, type: "string" },
                    verifiedDomain: { required: false, type: "string" },
                },
            },
        },
    } satisfies BetterAuthPlugin;
};
