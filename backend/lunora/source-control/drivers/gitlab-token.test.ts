/** GitLab's token lookup, from its documented answers and the error bodies in its source; never run against a server with a real token. */
import { describe, expect, it, vi } from "vitest";

import { checkGitlabToken } from "./gitlab-token";

const ORIGIN = "https://git.example.com";
const SELF = { active: true, expires_at: "2027-01-31", id: 4, name: "Neore", revoked: false, scopes: ["api"], user_id: 3 };

const server = (answers: Record<string, () => Response>) =>
    vi.fn(async (input: Request | string | URL, _init?: RequestInit) => {
        const answer = answers[new URL(String(input)).pathname];

        return answer ? answer() : new Response("{}", { status: 404 });
    });

const check = async (via: ReturnType<typeof server>, basePath = "") => await checkGitlabToken({ basePath, origin: ORIGIN, token: "glpat-secret", via });

describe(checkGitlabToken, () => {
    it("says whose token it is and when it ends, under the server's own folder", async () => {
        const via = server({
            "/gitlab/api/v4/personal_access_tokens/self": () => Response.json(SELF),
            "/gitlab/api/v4/user": () => Response.json({ id: 3, username: "ada" }),
        });

        await expect(check(via, "/gitlab")).resolves.toEqual({ expiresAt: Date.UTC(2027, 0, 31), login: "ada", status: "ok" });
        expect(new Headers(via.mock.calls[0]?.[1]?.headers).get("authorization")).toBe("Bearer glpat-secret");
    });

    it("takes a token without an end date", async () => {
        const via = server({
            "/api/v4/personal_access_tokens/self": () => Response.json({ ...SELF, expires_at: null }),
            "/api/v4/user": () => Response.json({ username: "ada" }),
        });

        await expect(check(via)).resolves.toEqual({ expiresAt: null, login: "ada", status: "ok" });
    });

    it("names the scope a token lacks", async () => {
        const via = server({ "/api/v4/personal_access_tokens/self": () => Response.json({ ...SELF, scopes: ["read_api", "read_user"] }) });

        await expect(check(via)).resolves.toEqual({ missingScopes: ["api"], status: "missing_scope" });
    });

    it.each([
        [
            "an expired token",
            401,
            { error: "invalid_token", error_description: "Token is expired. You can either do re-authorization or token refresh." },
            "token_expired",
        ],
        ["a revoked token", 401, { error: "invalid_token", error_description: "Token was revoked. You have to re-authorize from the user." }, "token_refused"],
        ["a wrong token", 401, { message: "401 Unauthorized" }, "token_refused"],
        ["a blocked account", 403, { message: "403 Forbidden - Your account has been blocked." }, "forbidden"],
        [
            "a fine-grained token that may not look itself up",
            403,
            { error: "insufficient_granular_scope", error_description: "Access denied: This operation requires a fine-grained personal access token" },
            "missing_scope",
        ],
        ["a token of another type", 400, { message: "400 Bad request - This endpoint requires token type to be a personal access token" }, "token_refused"],
        ["a server Cloudflare cannot find", 530, {}, "unreachable"],
        ["a server that refuses the connection", 521, {}, "unreachable"],
        ["a server without this API", 404, { error: "404 Not Found" }, "not_this_host"],
        ["too many requests", 429, {}, "rate_limited"],
        ["a failing server", 502, {}, "host_error"],
    ])("tells %s apart", async (_name, status, body, expected) => {
        await expect(check(server({ "/api/v4/personal_access_tokens/self": () => Response.json(body, { status }) }))).resolves.toMatchObject({
            status: expected,
        });
    });

    it("takes a page that is no JSON for another kind of server", async () => {
        await expect(check(server({ "/api/v4/personal_access_tokens/self": () => new Response("<html></html>") }))).resolves.toEqual({
            status: "not_this_host",
        });
    });

    it("never follows a redirect with the token", async () => {
        const via = server({
            "/api/v4/personal_access_tokens/self": () => new Response(null, { headers: { location: "https://evil.example/api" }, status: 302 }),
        });

        await expect(check(via)).resolves.toEqual({ status: "not_this_host" });
        expect(via).toHaveBeenCalledTimes(1);
    });

    it("does not read a refusal without end", async () => {
        const pulls = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
            controller.enqueue(new Uint8Array(1000).fill(120));
        });
        const via = server({ "/api/v4/personal_access_tokens/self": () => new Response(new ReadableStream({ pull: pulls }), { status: 401 }) });

        await expect(check(via)).resolves.toEqual({ status: "token_refused" });
        expect(pulls.mock.calls.length).toBeLessThan(5);
    });

    it("says when the answer breaks off", async () => {
        const broken = new ReadableStream({
            pull: (controller) => {
                controller.error(new Error("reset"));
            },
        });

        await expect(check(server({ "/api/v4/personal_access_tokens/self": () => new Response(broken) }))).resolves.toEqual({ status: "unreachable" });
    });

    it("says when no server answers", async () => {
        const via = vi.fn(async () => {
            throw new TypeError("fetch failed");
        });

        await expect(checkGitlabToken({ basePath: "", origin: ORIGIN, token: "t", via })).resolves.toEqual({ status: "unreachable" });
    });
});
