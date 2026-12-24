/** A run reaches its repository with the token of its own owner, on the host the repository is on. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { encryptKey } from "../lib/encryption";
import schema from "../schema";
import { openRepo } from "./repo-host";

vi.mock("../connectors/lib/github-token", () => {
    return {
        resolveGithubToken: async () => {
            throw new Error("the grant could not be read");
        },
    };
});

// The harness runs a registered procedure, not the reference an action holds.
vi.mock("../_generated/internal", async () => {
    return { internal: { source_control: { host_connections_internal: await import("../source-control/host-connections-internal") } } };
});

let harness: ReturnType<typeof lunoraTest>;

const open = async (userId: string, repoUrl: string) => {
    const context = {
        runMutation: async (reference: unknown, args: unknown) => await harness.run(async (ctx: any) => await ctx.runMutation(reference, args)),
        runQuery: async (reference: unknown, args: unknown) => await harness.run(async (ctx: any) => await ctx.runQuery(reference, args)),
    };

    return await openRepo(context as never, userId, repoUrl);
};

beforeEach(async () => {
    harness = lunoraTest(schema as never);

    const encryptedToken = await encryptKey("token-a", "source-control-tokens");

    await harness.run(
        async (ctx: any) =>
            await ctx.db.insert("sourceControlConnections", {
                basePath: "",
                createdAt: 1,
                encryptedToken,
                expiresAt: null,
                kind: "gitlab",
                login: "ada",
                origin: "https://git.example.com",
                updatedAt: 1,
                userId: "user-a",
            }),
    );
});

afterEach(() => {
    harness.close();
});

describe(openRepo, () => {
    it("signs in to a server its owner connected", async () => {
        await expect(open("user-a", "https://git.example.com/group/project")).resolves.toMatchObject({
            remote: {
                cloneUrl: "https://git.example.com/group/project.git",
                credential: { basic: btoa("oauth2:token-a"), scope: "https://git.example.com", token: "token-a" },
            },
        });
    });

    it("clones without a credential for anybody else, and says the server is not connected", async () => {
        const host = await open("user-b", "https://git.example.com/group/project");

        expect(host).toMatchObject({ problem: "not_connected" });
        expect(host.remote).toEqual({ cloneUrl: "https://git.example.com/group/project" });
    });

    it("still clones a public repository when the sign-in cannot be read", async () => {
        const host = await open("user-a", "octo/hello");

        expect(host).toMatchObject({ problem: "unavailable" });
        expect(host.remote).toEqual({ cloneUrl: "https://github.com/octo/hello.git" });
    });
});
