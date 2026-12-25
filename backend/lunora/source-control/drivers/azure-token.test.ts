/** What a pasted token is worth, from the answers public organizations give a wrong one and the documented ones for a good one. */
import { describe, expect, it, vi } from "vitest";

import { ADA, ANONYMOUS, CONNECTION, listed, organization, ORIGIN, PROJECT_ID, refusal } from "./azure.fixtures";
import { AZURE_TOKEN_SCOPES, checkAzureToken } from "./azure-token";

const ME = "/acme/_apis/connectionData";
const PULLS = `/acme/${PROJECT_ID}/_apis/git/pullrequests`;
const READS = {
    "/acme/_apis/projects": listed({ id: PROJECT_ID }),
    "/acme/_apis/wit/workitemrelationtypes": listed(),
    [`/acme/${PROJECT_ID}/_apis/build/builds`]: listed(),
    [ME]: CONNECTION,
    [PULLS]: listed(),
};
const check = async (routes: Record<string, unknown>) => {
    const { sent, via } = organization(routes);

    return { result: await checkAzureToken({ basePath: "/acme", origin: ORIGIN, token: "pat-secret", via }), sent };
};

describe(checkAzureToken, () => {
    it("says whose token it is", async () => {
        const { result, sent } = await check(READS);

        expect(result).toEqual({ expiresAt: null, login: ADA.uniqueName, status: "ok" });
        expect(sent.every((entry) => entry.method === "GET" && entry.authorization === `Basic ${btoa(":pat-secret")}`)).toBe(true);
    });

    it("refuses a wrong token that a public organization answers as anybody's", async () => {
        const { result, sent } = await check({ ...READS, [ME]: ANONYMOUS });

        expect(result).toEqual({ status: "token_refused" });
        expect(sent).toHaveLength(1);
    });

    it.each([
        ["Code", { [PULLS]: refusal(401, "no") }, [AZURE_TOKEN_SCOPES.code]],
        ["Project", { "/acme/_apis/projects": refusal(403, "no") }, [AZURE_TOKEN_SCOPES.project]],
        [
            "Build and Work Items",
            { "/acme/_apis/wit/workitemrelationtypes": refusal(401, "no"), [`/acme/${PROJECT_ID}/_apis/build/builds`]: refusal(401, "no") },
            [AZURE_TOKEN_SCOPES.build, AZURE_TOKEN_SCOPES.workItems],
        ],
    ])("names the scopes a token lacks: %s", async (_name, over, missingScopes) => {
        await expect(check({ ...READS, ...over })).resolves.toMatchObject({ result: { missingScopes, status: "missing_scope" } });
    });

    it("does not blame the token for one project its owner may not see into", async () => {
        const { result, sent } = await check({
            ...READS,
            "/acme/_apis/projects": listed({ id: "closed" }, { id: "bare" }, { id: PROJECT_ID }),
            "/acme/bare/_apis/build/builds": refusal(404, "no pipelines"),
            "/acme/bare/_apis/git/pullrequests": refusal(404, "no repos"),
            "/acme/closed/_apis/build/builds": refusal(403, "no"),
            "/acme/closed/_apis/git/pullrequests": refusal(403, "no"),
        });

        expect(result).toMatchObject({ status: "ok" });
        // Only documented addresses: pull requests are listed inside a project.
        expect(sent.map((entry) => entry.path)).not.toContain("/acme/_apis/git/pullrequests");
    });

    it("takes a token for an organization that has no project yet", async () => {
        await expect(check({ ...READS, "/acme/_apis/projects": listed() })).resolves.toMatchObject({ result: { status: "ok" } });
    });

    it.each([
        ["an expired token", refusal(401, "Access Denied: The Personal Access Token used has expired."), "token_expired"],
        ["a wrong token", refusal(401, "TF400813: The user is not authorized to access this resource."), "token_refused"],
        ["a sign-in page", new Response("<html></html>", { headers: { "content-type": "text/html" }, status: 203 }), "token_refused"],
        ["an organization that does not exist", new Response("<html></html>", { headers: { "content-type": "text/html" }, status: 404 }), "not_this_host"],
        ["an account the organization keeps out", refusal(403, "no"), "forbidden"],
        ["too many requests", refusal(429, "slow down"), "rate_limited"],
        ["a server Cloudflare cannot reach", refusal(522, ""), "unreachable"],
        ["a failing server", refusal(500, ""), "host_error"],
    ])("tells %s apart", async (_name, answer, status) => {
        await expect(check({ [ME]: answer })).resolves.toMatchObject({ result: { status } });
    });

    it("sends the token to no other server", async () => {
        const via = vi.fn(async () => Response.json(CONNECTION));

        await expect(checkAzureToken({ basePath: "/tfs", origin: "https://azure.example.com", token: "t", via })).resolves.toEqual({ status: "not_this_host" });
        expect(via).not.toHaveBeenCalled();
    });
});
