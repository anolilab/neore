/**
 * A grant used only through the backend's own GitHub calls still counts as used, so the background refresh keeps its sign-in alive.
 */
import { beforeAll, describe, expect, it, vi } from "vitest";

import type { Id } from "../../_generated/dataModel";
import { resolveGithubToken } from "./github-token";
import { encryptConnectorTokens } from "./token-crypto";

beforeAll(() => {
    vi.stubEnv("CONNECTOR_ENCRYPTION_KEY", btoa("k".repeat(32)));
});

const githubGrant = async () => {
    return {
        encryptedTokens: await encryptConnectorTokens({ accessToken: "github-access" }),
        hasRefreshToken: false,
        mcpProtocol: "http" as const,
        mcpUrl: "https://api.githubcopilot.com/mcp/",
        name: "GitHub",
        oauthClient: {
            clientId: "cid",
            clientSource: "dcr" as const,
            issuer: "https://github.com",
            resource: "https://api.githubcopilot.com/mcp/",
            tokenEndpoint: "https://github.com/login/oauth/access_token",
            tokenEndpointAuthMethod: "none" as const,
        },
        ref: { id: "g1" as Id<"userConnectors">, table: "userConnectors" as const },
        slug: "github",
    };
};

describe("resolveGithubToken", () => {
    it("records that the grant was used", async () => {
        const grant = await githubGrant();
        const touched: unknown[] = [];
        const ctx = {
            runMutation: vi.fn(async (reference: unknown, args: unknown) => {
                if ((reference as { __lunoraRef: string }).__lunoraRef.endsWith(":touchGrantUsed")) {
                    touched.push(args);
                }

                return null;
            }),
            runQuery: vi.fn(async () => [grant]),
        };

        await expect(resolveGithubToken(ctx as never, "alice")).resolves.toMatchObject({ accessToken: "github-access" });
        expect(touched).toStrictEqual([{ grant: grant.ref }]);
    });
});
