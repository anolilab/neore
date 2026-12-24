/**
 * Starting an OAuth flow against a remote MCP server — shared by catalogue
 * connectors (`startConnectorOAuth`) and the user's own servers
 * (`startMcpServerOAuth`). Discovers the authorization server, picks a client
 * (operator env, else the person's own saved client, else dynamic registration, else the
 * app's hosted client metadata document when the server accepts one, else — for a user's
 * own server — the answer `needs_client`), stores the single-use state
 * with the encrypted PKCE verifier, and returns the URL to send the browser to.
 *
 * For a user's own server whose authorization server lives on another site, it
 * stops BEFORE registering a client and asks for confirmation instead
 * (`authorization-server-site.ts`).
 */
import { LunoraError } from "lunorash/server";

import { internal } from "../../_generated/internal";
import type { ActionCtx } from "../../_generated/server";
import { SITE_URL } from "../../env";
import { connectorRedirectUri } from "./client-config";
import { connectorClientMetadataUrl } from "./client-metadata";
import type { EnvOAuthClient } from "./client-config";
import { foreignAuthorizationServerHosts, isTrusted } from "./authorization-server-site";
import type { OAuthClient, TokenEndpointAuthMethod } from "./mcp-oauth";
import { buildAuthorizationUrl, chooseTokenEndpointAuthMethod, discoverOAuth, OAuthError, registerClient } from "./mcp-oauth";
import { OAUTH_STATE_TTL_MS } from "./oauth-state";
import { codeChallengeS256, generateCodeVerifier, generateOAuthState, hashOAuthState } from "./pkce";
import { encryptConnectorSecret } from "./token-crypto";
import type { OAuthTarget } from "./validators";

/** An OAuth `error` code is a short ASCII token by spec; anything else a provider sends in its place is not shown. */
const OAUTH_ERROR_CODE = /^[\w.-]{1,64}$/u;

/**
 * Provider errors are shown to the user, so they carry only text we wrote and
 * the spec's error code — never the provider's free-form `error_description`.
 */
export const providerFailure = (step: string, error: unknown): LunoraError => {
    if (!(error instanceof OAuthError)) {
        return new LunoraError("BAD_REQUEST", `${step} failed (the provider could not be reached)`);
    }

    const code = OAUTH_ERROR_CODE.test(error.code) ? error.code : "provider_error";

    return new LunoraError("BAD_REQUEST", `${step} failed (${`${code}: ${error.message}`.slice(0, 200)})`);
};

/**
 * The person chose their client's method when they registered it and we are never told which, so take the one every server
 * must accept for a client with a password (RFC 6749 §2.3.1); `post` only when the server lists it and not `basic`.
 */
const ownClientAuthMethod = (supported: string[] | undefined, hasSecret: boolean): TokenEndpointAuthMethod => {
    if (!hasSecret) {
        return "none";
    }

    return supported && !supported.includes("client_secret_basic") && supported.includes("client_secret_post") ? "client_secret_post" : "client_secret_basic";
};

const requireRedirectUri = (): string => {
    if (!SITE_URL) {
        throw new LunoraError("INTERNAL", "SITE_URL is not configured, so connectors cannot receive an OAuth callback");
    }

    return connectorRedirectUri(SITE_URL);
};

export interface BeginOAuthFlowOptions {
    authorizeParams: { key: string; value: string }[];
    /** A pre-registered client, or `null` to use the person's own client, register one dynamically, or use the hosted metadata document. */
    envClient: (EnvOAuthClient & { prefix: string }) | null;
    mcpUrl: string;
    /**
     * `mcp` targets only: the client the person registered themselves for this server (`mcp-oauth-clients.ts`), its secret still
     * encrypted. Used ahead of registration; the secret is copied into the flow as it is, never decrypted here.
     */
    ownClient?: { clientId: string; encryptedClientSecret?: string } | null;
    /** A chat path (`lib/return-to.ts`) the callback page returns to; the caller has already judged it. */
    returnTo?: string;
    /** Scopes to request; empty means "whatever the server advertises". */
    scopes: string[];
    /** What completion stores the grant against. */
    target: OAuthTarget;
    /**
     * `mcp` targets only: authorization-server hosts on another site that the
     * user trusts — just confirmed, or recorded on their earlier grant.
     */
    trustedAuthorizationServerHosts?: ReadonlyArray<string>;
}

/**
 * `needs_client`: a user's own server whose authorization server offers no registration and no hosted document, and for which
 * the person has saved no client. `redirectUri` is the address they must register; it is the app's fixed callback.
 */
export type BeginOAuthFlowResult =
    | { authorizationServerHost: string; kind: "needs_client"; redirectUri: string }
    | { authorizationServerHosts: string[]; kind: "confirm"; mcpServerHost: string }
    | { kind: "redirect"; url: string };

export const beginOAuthFlow = async (
    ctx: Pick<ActionCtx, "log" | "runMutation"> & { user: { userId: string } },
    options: BeginOAuthFlowOptions,
): Promise<BeginOAuthFlowResult> => {
    const redirectUri = requireRedirectUri();

    let discovery: Awaited<ReturnType<typeof discoverOAuth>>;

    try {
        discovery = await discoverOAuth(options.mcpUrl);
    } catch (error) {
        throw providerFailure("OAuth discovery", error);
    }

    const { authorizationServer } = discovery;

    // Counted so the `resource` we send can be tightened later on evidence; nothing changes for the flow.
    if (discovery.resourceMismatch) {
        ctx.log.event("connectors.prm_resource_mismatch", { kind: discovery.resourceMismatch });
    }

    let { target } = options;

    if (target.kind === "mcp") {
        const foreignHosts = foreignAuthorizationServerHosts(options.mcpUrl, authorizationServer);

        if (!isTrusted(foreignHosts, options.trustedAuthorizationServerHosts)) {
            return { authorizationServerHosts: foreignHosts, kind: "confirm", mcpServerHost: new URL(options.mcpUrl).hostname };
        }

        // Record exactly the hosts in play, so the grant's trust never widens past what the user saw.
        target = { kind: "mcp", name: target.name, url: target.url, ...(foreignHosts.length > 0 && { trustedAuthorizationServerHosts: foreignHosts }) };
    }

    const scopes = options.scopes.length > 0 ? options.scopes : (discovery.scopesSupported ?? []);
    const { envClient } = options;
    // Only a user's own server has one; a catalogue connector's clients come from the operator.
    const ownClient = target.kind === "mcp" ? (options.ownClient ?? null) : null;

    let client: OAuthClient;
    let clientSource: "dcr" | "env" | "metadata" | "own" = "dcr";

    // A server that offers registration keeps using it: the hosted document is only for one that does not.
    const metadataClientId =
        !envClient && !authorizationServer.registrationEndpoint && authorizationServer.clientIdMetadataDocumentSupported
            ? connectorClientMetadataUrl(SITE_URL)
            : null;

    if (envClient) {
        clientSource = "env";
        client = {
            clientId: envClient.clientId,
            ...(envClient.clientSecret && { clientSecret: envClient.clientSecret }),
            tokenEndpointAuthMethod: chooseTokenEndpointAuthMethod(authorizationServer.tokenEndpointAuthMethodsSupported, Boolean(envClient.clientSecret)),
        };
    } else if (ownClient) {
        // The person's own client wins over registration: they saved it for this server on purpose.
        clientSource = "own";
        client = {
            clientId: ownClient.clientId,
            tokenEndpointAuthMethod: ownClientAuthMethod(authorizationServer.tokenEndpointAuthMethodsSupported, Boolean(ownClient.encryptedClientSecret)),
        };
    } else if (metadataClientId) {
        // A public client: the server reads the redirect URI from the document, and there is no secret.
        clientSource = "metadata";
        client = { clientId: metadataClientId, tokenEndpointAuthMethod: "none" };
    } else if (target.kind === "mcp" && !authorizationServer.registrationEndpoint) {
        // Nothing left to try: the person registers a client themselves and tells us its id.
        return { authorizationServerHost: new URL(authorizationServer.issuer).host, kind: "needs_client", redirectUri };
    } else {
        try {
            client = await registerClient(authorizationServer, {
                clientName: process.env["APP_NAME"]?.trim() || "Neore",
                redirectUri,
                ...(scopes.length > 0 && { scope: scopes.join(" ") }),
            });
        } catch (error) {
            throw providerFailure("Client registration", error);
        }
    }

    const codeVerifier = generateCodeVerifier();
    const state = generateOAuthState();

    await ctx.runMutation(internal.connectors.store.createOAuthState, {
        authorizationResponseIssParameterSupported: authorizationServer.authorizationResponseIssParameterSupported === true,
        expiresAt: Date.now() + OAUTH_STATE_TTL_MS,
        flow: {
            ...(envClient && { clientEnvPrefix: envClient.prefix }),
            clientId: client.clientId,
            clientSource,
            // An env client's secret stays in env and a metadata client has none; a DCR-issued one is encrypted here, an own client's already is.
            ...(ownClient?.encryptedClientSecret && { encryptedClientSecret: ownClient.encryptedClientSecret }),
            ...(!envClient && client.clientSecret && { encryptedClientSecret: await encryptConnectorSecret(client.clientSecret) }),
            encryptedCodeVerifier: await encryptConnectorSecret(codeVerifier),
            issuer: authorizationServer.issuer,
            redirectUri,
            resource: discovery.resource,
            ...(authorizationServer.revocationEndpoint && { revocationEndpoint: authorizationServer.revocationEndpoint }),
            scopes,
            tokenEndpoint: authorizationServer.tokenEndpoint,
            tokenEndpointAuthMethod: client.tokenEndpointAuthMethod,
        },
        ...(options.returnTo !== undefined && { returnTo: options.returnTo }),
        stateHash: await hashOAuthState(state),
        target,
        userId: ctx.user.userId,
    });

    const url = buildAuthorizationUrl({
        authorizationEndpoint: authorizationServer.authorizationEndpoint,
        clientId: client.clientId,
        codeChallenge: await codeChallengeS256(codeVerifier),
        extraParams: options.authorizeParams,
        redirectUri,
        resource: discovery.resource,
        scopes,
        state,
    });

    return { kind: "redirect", url };
};
