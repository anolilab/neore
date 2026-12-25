/** A token goes with the server it was saved for, and nowhere else. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { encryptKey } from "../lib/encryption";
import { openHost } from "./open-host";

vi.mock("../connectors/lib/github-token", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../connectors/lib/github-token")>()),
        resolveGithubToken: async () => {
            return {
                accessToken: "connector-token",
                renew: async () => {
                    return { problem: "expired" as const };
                },
            };
        },
    };
});

// The harness runs a registered procedure, not the reference an action holds.
vi.mock("../_generated/internal", async () => {
    return { internal: { source_control: { host_connections_internal: await import("./host-connections-internal") } } };
});

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const connect = async (userId: string, origin: string, basePath: string, token: string) => {
    const encryptedToken = await encryptKey(token, "source-control-tokens");

    return await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("sourceControlConnections", {
                basePath,
                createdAt: 1,
                encryptedToken,
                expiresAt: null,
                kind: "gitlab",
                login: "ada",
                origin,
                updatedAt: 1,
                userId,
            }),
    );
};

/** Opens the host of `address` for `userId`, and says where the token it reads would be sent. */
const open = async (userId: string, address?: string, between?: () => Promise<unknown>) => {
    const context = {
        runMutation: async (reference: unknown, args: unknown) => await harness.run(async (ctx: any) => await ctx.runMutation(reference, args)),
        runQuery: async (reference: unknown, args: unknown) => await harness.run(async (ctx: any) => await ctx.runQuery(reference, args)),
    };
    const { driver, readToken } = await openHost(context as never, userId, address);

    await between?.();

    const token = await readToken();

    return { sentTo: driver.apiOrigin, token: "accessToken" in token ? token.accessToken : token.problem };
};

describe(openHost, () => {
    it("takes the connector's token for a repository without a server", async () => {
        await expect(open("user-a", "octo/hello")).resolves.toEqual({ sentTo: "https://api.github.com", token: "connector-token" });
        await expect(open("user-a")).resolves.toEqual({ sentTo: "https://api.github.com", token: "connector-token" });
    });

    it("takes the token of the server the repository is on, and only the caller's own", async () => {
        await connect("user-a", "https://gitlab.com", "", "token-com");
        await connect("user-a", "https://example.com", "/gitlab", "token-own");

        await expect(open("user-a", "gitlab.com/group/project")).resolves.toEqual({ sentTo: "https://gitlab.com", token: "token-com" });
        await expect(open("user-a", "example.com/gitlab/group/project")).resolves.toEqual({ sentTo: "https://example.com", token: "token-own" });
        await expect(open("user-a", "example.com/other/project")).resolves.toEqual({ sentTo: "https://example.com", token: "not_connected" });
        await expect(open("user-b", "gitlab.com/group/project")).resolves.toEqual({ sentTo: "https://gitlab.com", token: "not_connected" });
    });

    it("reads no token of a server that was removed since the host was opened", async () => {
        const id = await connect("user-a", "https://gitlab.com", "", "token-com");

        await expect(
            open("user-a", "gitlab.com/group/project", async () => await harness.run(async (ctx: any) => await ctx.db.delete("sourceControlConnections", id))),
        ).resolves.toMatchObject({ token: "not_connected" });
    });
});
