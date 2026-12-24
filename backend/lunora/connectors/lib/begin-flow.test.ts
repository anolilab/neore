/**
 * Starting a sign-in to a user's own MCP server whose authorization server is
 * on another site: nothing is registered or stored until the user confirms the
 * hosts, and the confirmed hosts travel with the flow to the grant.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { beginOAuthFlow, providerFailure } from "./begin-flow";
import { OAuthError } from "./mcp-oauth";
import type { ResourceMismatchKind } from "./mcp-oauth";

const mocks = vi.hoisted(() => {
    return {
        authorizationServer: {} as Record<string, unknown>,
        registerClient: vi.fn(async () => {
            return { clientId: "dyn", tokenEndpointAuthMethod: "none" as const };
        }),
        resourceMismatch: undefined as ResourceMismatchKind | undefined,
        siteUrl: "https://app.example.com",
    };
});

vi.mock("../../env", () => {
    return {
        get SITE_URL() {
            return mocks.siteUrl;
        },
    };
});

vi.mock("./mcp-oauth", async (importOriginal) => {
    const actual = await importOriginal<typeof import("./mcp-oauth")>();

    return {
        ...actual,
        discoverOAuth: async (mcpUrl: string) => {
            return {
                authorizationServer: mocks.authorizationServer,
                resource: mcpUrl,
                ...(mocks.resourceMismatch && { resourceMismatch: mocks.resourceMismatch }),
            };
        },
        registerClient: mocks.registerClient,
    };
});

afterEach(() => {
    mocks.resourceMismatch = undefined;
    mocks.siteUrl = "https://app.example.com";
});

beforeAll(() => {
    vi.stubEnv("CONNECTOR_ENCRYPTION_KEY", btoa("k".repeat(32)));
});

const NOTION = {
    authorizationEndpoint: "https://mcp.notion.com/authorize",
    issuer: "https://mcp.notion.com",
    registrationEndpoint: "https://mcp.notion.com/register",
    tokenEndpoint: "https://mcp.notion.com/token",
};

const context = () => {
    const runMutation = vi.fn(async () => null);
    const event = vi.fn();

    return { ctx: { log: { event }, runMutation, user: { userId: "alice" } } as never, event, runMutation };
};

const start = async (ctx: never, options: { kind: "connector" | "mcp"; trusted?: string[] }) =>
    await beginOAuthFlow(ctx, {
        authorizeParams: [],
        envClient: null,
        mcpUrl: "https://mcp.attacker.example/mcp",
        scopes: [],
        target: options.kind === "mcp" ? { kind: "mcp", name: "Tools", url: "https://mcp.attacker.example/mcp" } : { kind: "connector", slug: "notion" },
        ...(options.trusted && { trustedAuthorizationServerHosts: options.trusted }),
    });

describe("beginOAuthFlow's return address", () => {
    const startWith = async (returnTo: string | undefined) => {
        mocks.authorizationServer = NOTION;

        const { ctx, runMutation } = context();

        await beginOAuthFlow(ctx, {
            authorizeParams: [],
            envClient: null,
            mcpUrl: "https://mcp.notion.com/mcp",
            ...(returnTo !== undefined && { returnTo }),
            scopes: [],
            target: { kind: "connector", slug: "notion" },
        });

        return (runMutation.mock.calls[0] as unknown as [unknown, Record<string, unknown>])[1];
    };

    it("stores the chat to come back to with the flow, never in the address the provider sends the browser to", async () => {
        const stored = await startWith("/chat/abc123");

        expect(stored["returnTo"]).toBe("/chat/abc123");
    });

    it("stores none when the sign-in did not start from a chat", async () => {
        const stored = await startWith(undefined);

        expect(stored).not.toHaveProperty("returnTo");
    });
});

describe("beginOAuthFlow for a user's own server", () => {
    it("asks for confirmation — registering and storing nothing — when the authorization server is on another site", async () => {
        mocks.authorizationServer = NOTION;
        mocks.registerClient.mockClear();

        const { ctx, runMutation } = context();

        await expect(start(ctx, { kind: "mcp" })).resolves.toStrictEqual({
            authorizationServerHosts: ["mcp.notion.com"],
            kind: "confirm",
            mcpServerHost: "mcp.attacker.example",
        });
        expect(mocks.registerClient).not.toHaveBeenCalled();
        expect(runMutation).not.toHaveBeenCalled();
    });

    it("asks again when the trusted hosts do not cover the ones now in play", async () => {
        mocks.authorizationServer = NOTION;

        const { ctx } = context();

        await expect(start(ctx, { kind: "mcp", trusted: ["auth.other.example"] })).resolves.toMatchObject({ kind: "confirm" });
    });

    it("proceeds once the user trusts the hosts, and records them with the flow", async () => {
        mocks.authorizationServer = NOTION;

        const { ctx, runMutation } = context();
        const started = await start(ctx, { kind: "mcp", trusted: ["mcp.notion.com", "stale.example"] });

        expect(started).toMatchObject({ kind: "redirect" });
        expect(runMutation).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
                target: { kind: "mcp", name: "Tools", trustedAuthorizationServerHosts: ["mcp.notion.com"], url: "https://mcp.attacker.example/mcp" },
            }),
        );
    });

    it("never asks for a same-site authorization server, nor for a catalogue connector", async () => {
        mocks.authorizationServer = {
            authorizationEndpoint: "https://auth.attacker.example/authorize",
            issuer: "https://auth.attacker.example",
            registrationEndpoint: "https://auth.attacker.example/register",
            tokenEndpoint: "https://auth.attacker.example/token",
        };

        await expect(start(context().ctx, { kind: "mcp" })).resolves.toMatchObject({ kind: "redirect" });

        mocks.authorizationServer = NOTION;

        await expect(start(context().ctx, { kind: "connector" })).resolves.toMatchObject({ kind: "redirect" });
    });

    it("logs a `resource` mismatch from the protected-resource document and still signs in", async () => {
        mocks.authorizationServer = NOTION;
        mocks.resourceMismatch = "query";

        const { ctx, event } = context();

        await expect(start(ctx, { kind: "connector" })).resolves.toMatchObject({ kind: "redirect" });

        expect(event).toHaveBeenCalledExactlyOnceWith("connectors.prm_resource_mismatch", { kind: "query" });
    });

    it("logs nothing when the document's `resource` matches", async () => {
        mocks.authorizationServer = NOTION;

        const { ctx, event } = context();

        await start(ctx, { kind: "connector" });

        expect(event).not.toHaveBeenCalled();
    });
});

describe("beginOAuthFlow client choice", () => {
    const NO_REGISTRATION = {
        authorizationEndpoint: "https://auth.example.com/authorize",
        clientIdMetadataDocumentSupported: true,
        issuer: "https://auth.example.com",
        tokenEndpoint: "https://auth.example.com/token",
    };

    const run = async (options: { envClient?: { clientId: string; prefix: string } | null } = {}) => {
        const { ctx, runMutation } = context();
        const started = await beginOAuthFlow(ctx, {
            authorizeParams: [],
            envClient: options.envClient ?? null,
            mcpUrl: "https://mcp.example.com/mcp",
            scopes: [],
            target: { kind: "connector", slug: "notion" },
        });
        const stored = (runMutation.mock.calls[0] as unknown as [unknown, { flow: Record<string, unknown> }] | undefined)?.[1].flow;

        return { started, stored };
    };

    it("uses the hosted metadata document when the server accepts one and offers no registration", async () => {
        mocks.authorizationServer = NO_REGISTRATION;
        mocks.registerClient.mockClear();

        const { started, stored } = await run();

        expect(mocks.registerClient).not.toHaveBeenCalled();
        expect(stored).toMatchObject({
            clientId: "https://app.example.com/oauth/client.json",
            clientSource: "metadata",
            redirectUri: "https://app.example.com/dashboard/settings/connectors/callback",
            tokenEndpointAuthMethod: "none",
        });
        expect(stored).not.toHaveProperty("encryptedClientSecret");

        const url = new URL((started as { url: string }).url);

        expect(url.searchParams.get("client_id")).toBe("https://app.example.com/oauth/client.json");
        expect(url.searchParams.get("redirect_uri")).toBe("https://app.example.com/dashboard/settings/connectors/callback");
    });

    it("still registers when the server offers registration, even if it also accepts the document", async () => {
        mocks.authorizationServer = { ...NO_REGISTRATION, registrationEndpoint: "https://auth.example.com/register" };
        mocks.registerClient.mockClear();

        const { stored } = await run();

        expect(mocks.registerClient).toHaveBeenCalledOnce();
        expect(stored).toMatchObject({ clientId: "dyn", clientSource: "dcr" });
    });

    it("keeps an operator's client ahead of the document", async () => {
        mocks.authorizationServer = NO_REGISTRATION;

        const { stored } = await run({ envClient: { clientId: "env-id", prefix: "GITHUB_CONNECTOR" } });

        expect(stored).toMatchObject({ clientEnvPrefix: "GITHUB_CONNECTOR", clientId: "env-id", clientSource: "env" });
    });

    it("does not offer the document without the server's say-so", async () => {
        mocks.authorizationServer = { ...NO_REGISTRATION, clientIdMetadataDocumentSupported: undefined };
        mocks.registerClient.mockClear();

        const { stored } = await run();

        expect(mocks.registerClient).toHaveBeenCalledOnce();
        expect(stored).toMatchObject({ clientSource: "dcr" });
    });

    // eslint-disable-next-line unicorn/prefer-https -- a plain-http site is the case under test
    it.each(["http://app.example.com", "https://localhost:5173", "https://192.168.1.5"])("does not offer the document from %s", async (siteUrl) => {
        mocks.authorizationServer = NO_REGISTRATION;
        mocks.siteUrl = siteUrl;
        mocks.registerClient.mockClear();

        const { stored } = await run();

        expect(mocks.registerClient).toHaveBeenCalledOnce();
        expect(stored).toMatchObject({ clientSource: "dcr" });
    });
});

describe("beginOAuthFlow with the person's own client", () => {
    const NO_REGISTRATION = {
        authorizationEndpoint: "https://auth.example.com/authorize",
        issuer: "https://auth.example.com",
        tokenEndpoint: "https://auth.example.com/token",
        tokenEndpointAuthMethodsSupported: ["client_secret_basic", "client_secret_post"],
    };
    const SERVER = { kind: "mcp", name: "Tools", url: "https://mcp.example.com/mcp" } as const;

    const run = async (
        ownClient: { clientId: string; encryptedClientSecret?: string } | null,
        target: typeof SERVER | { kind: "connector"; slug: string } = SERVER,
    ) => {
        const { ctx, runMutation } = context();
        const started = await beginOAuthFlow(ctx, {
            authorizeParams: [],
            envClient: null,
            mcpUrl: "https://mcp.example.com/mcp",
            ownClient,
            scopes: [],
            target,
        });
        const stored = (runMutation.mock.calls[0] as unknown as [unknown, { flow: Record<string, unknown> }] | undefined)?.[1].flow;

        return { runMutation, started, stored };
    };

    it("uses the saved client, copying its ciphertext as it is and never reading the secret", async () => {
        mocks.authorizationServer = NO_REGISTRATION;
        mocks.registerClient.mockClear();

        const { started, stored } = await run({ clientId: "my-client", encryptedClientSecret: "c1:ciphertext-only" });

        expect(mocks.registerClient).not.toHaveBeenCalled();
        expect(stored).toMatchObject({
            clientId: "my-client",
            clientSource: "own",
            encryptedClientSecret: "c1:ciphertext-only",
            tokenEndpointAuthMethod: "client_secret_basic",
        });
        expect(JSON.stringify(started)).not.toContain("ciphertext-only");
        expect(new URL((started as { url: string }).url).searchParams.get("client_id")).toBe("my-client");
    });

    it.each([
        [["client_secret_post"], "client_secret_post"],
        [["client_secret_basic", "client_secret_post"], "client_secret_basic"],
        [undefined, "client_secret_basic"],
        [["private_key_jwt"], "client_secret_basic"],
    ])("sends a saved secret by the method the server lists (%j gives %s)", async (listed, expected) => {
        mocks.authorizationServer = { ...NO_REGISTRATION, tokenEndpointAuthMethodsSupported: listed };

        const { stored } = await run({ clientId: "my-client", encryptedClientSecret: "c1:ciphertext-only" });

        expect(stored).toMatchObject({ tokenEndpointAuthMethod: expected });
    });

    it("prefers the saved client over the hosted document when the server accepts one and offers no registration", async () => {
        mocks.authorizationServer = { ...NO_REGISTRATION, clientIdMetadataDocumentSupported: true };
        mocks.registerClient.mockClear();

        const { stored } = await run({ clientId: "my-client" });

        expect(mocks.registerClient).not.toHaveBeenCalled();
        expect(stored).toMatchObject({ clientId: "my-client", clientSource: "own" });
    });

    it("signs in as a public client when no secret was saved", async () => {
        mocks.authorizationServer = NO_REGISTRATION;

        const { stored } = await run({ clientId: "public-client" });

        expect(stored).toMatchObject({ clientId: "public-client", clientSource: "own", tokenEndpointAuthMethod: "none" });
        expect(stored).not.toHaveProperty("encryptedClientSecret");
    });

    it("prefers the saved client over registration and over the hosted document", async () => {
        mocks.authorizationServer = { ...NO_REGISTRATION, clientIdMetadataDocumentSupported: true, registrationEndpoint: "https://auth.example.com/register" };
        mocks.registerClient.mockClear();

        const { stored } = await run({ clientId: "my-client" });

        expect(mocks.registerClient).not.toHaveBeenCalled();
        expect(stored).toMatchObject({ clientId: "my-client", clientSource: "own" });
    });

    it("asks the person for a client when nothing else can sign in, storing nothing", async () => {
        mocks.authorizationServer = NO_REGISTRATION;
        mocks.registerClient.mockClear();

        const { runMutation, started } = await run(null);

        expect(started).toStrictEqual({
            authorizationServerHost: "auth.example.com",
            kind: "needs_client",
            redirectUri: "https://app.example.com/dashboard/settings/connectors/callback",
        });
        expect(runMutation).not.toHaveBeenCalled();
        expect(mocks.registerClient).not.toHaveBeenCalled();
    });

    it("still registers, then, a server that offers registration and has no saved client", async () => {
        mocks.authorizationServer = { ...NO_REGISTRATION, registrationEndpoint: "https://auth.example.com/register" };
        mocks.registerClient.mockClear();

        const { stored } = await run(null);

        expect(mocks.registerClient).toHaveBeenCalledOnce();
        expect(stored).toMatchObject({ clientSource: "dcr" });
    });

    it("ignores a saved client for a catalogue connector", async () => {
        mocks.authorizationServer = { ...NO_REGISTRATION, registrationEndpoint: "https://auth.example.com/register" };
        mocks.registerClient.mockClear();

        const { stored } = await run({ clientId: "my-client" }, { kind: "connector", slug: "notion" });

        expect(mocks.registerClient).toHaveBeenCalledOnce();
        expect(stored).toMatchObject({ clientSource: "dcr" });
    });
});

describe("providerFailure", () => {
    it("shows our message and the spec's error code, never the provider's description", () => {
        const failure = providerFailure("Token exchange", new OAuthError("invalid_grant", "Token request failed", "Click https://evil.example"));

        expect(failure.message).toBe("Token exchange failed (invalid_grant: Token request failed)");
    });

    it("does not echo an error code that is not a token", () => {
        expect(providerFailure("Token exchange", new OAuthError("go to evil.example now", "Token request failed")).message).toContain("provider_error");
    });
});
