/** What `getPullRequestFileText` decides itself, over a driver that only records what it is asked. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import type { HostDriver } from "./driver";
import { githubDriver } from "./drivers/github";
import type { BlobRead } from "./file-at-head";
import { getPullRequestFileText } from "./functions";
import { HostApiError } from "./origin-fetch";

const { opened, readToken, sessionFrom } = vi.hoisted(() => {
    return {
        opened: { driver: undefined as unknown },
        readToken: vi.fn(async (): Promise<unknown> => {
            return {
                accessToken: "token",
                renew: async () => {
                    return { problem: "expired" as const };
                },
            };
        }),
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: { id: "org-1" }, id: context.auth.userId, userId: context.auth.userId } : null,
    };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

vi.mock("../auth", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../auth")>()),
        getAuthUserIdentity: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { subject: context.auth.userId, userId: context.auth.userId } : null,
    };
});

vi.mock("./open-host", () => {
    return {
        openHost: async () => {
            return { driver: opened.driver, readToken };
        },
    };
});

const HEAD = "a".repeat(40);
const NOT_SIGNED_IN = /sign|auth/iu;
const SECRET_TEXT = "const secret = 1;\n";

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    readToken.mockClear();
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    vi.restoreAllMocks();
    harness.close();
});

const readComparison = async () => {
    return { baseBranch: "main", baseSha: "b".repeat(40), headSha: HEAD };
};
const blob = async (): Promise<BlobRead> => new TextEncoder().encode(SECRET_TEXT);
const holding = (id: string | null | undefined, readBlob = blob): Partial<HostDriver> => {
    return { changedFiles: { find: async () => id, readBlob }, readComparison };
};

const call = async (driver: Partial<HostDriver>, { headSha = HEAD, isSignedIn = true } = {}): Promise<unknown> => {
    opened.driver = { ...githubDriver, ...driver };

    const caller = isSignedIn ? harness.withIdentity({ userId: "user-a" }) : harness;

    return await caller.action(getPullRequestFileText as never, { headSha, number: 7, page: 1, path: "src/a.ts", repository: "octo/hello" } as never);
};

describe("getPullRequestFileText", () => {
    it("answers with the text, and logs none of it", async () => {
        // The harness hands every function the same logger.
        const { event } = await harness.run(async (ctx: any) => {
            return { event: vi.spyOn(ctx.log, "event") };
        });

        await expect(call(holding("blob-1"))).resolves.toEqual({ readAs: "user-a", status: "ok", text: SECRET_TEXT });
        expect(event.mock.calls).toEqual([["source_control.get_file_text", { status: "ok" }]]);
    });

    it.each([
        ["a path the pull request does not change", undefined, "not_changed"],
        ["a deleted file", null, "not_a_file"],
    ])("refuses %s", async (_name, id, reason) => {
        await expect(call(holding(id))).resolves.toEqual({ readAs: "user-a", reason, status: "refused" });
    });

    it.each([
        ["a file past the cap", "too_large" as const, "too_large"],
        ["a binary file", new Uint8Array([0]), "not_text"],
    ])("refuses %s", async (_name, content, reason) => {
        await expect(call(holding("blob-1", async () => content))).resolves.toEqual({ readAs: "user-a", reason, status: "refused" });
    });

    it("says that no account is connected", async () => {
        readToken.mockResolvedValueOnce({ problem: "not_connected" });

        await expect(call(holding("blob-1"))).resolves.toEqual({ readAs: "user-a", status: "not_connected" });
    });

    it("refuses a commit that is not the head", async () => {
        await expect(call(holding("blob-1"), { headSha: "c".repeat(40) })).resolves.toEqual({ readAs: "user-a", reason: "moved", status: "refused" });
    });

    it.each([
        ["no access", new HostApiError("no", 403), "forbidden"],
        ["a pull request that is not there, or not shown to this account", new HostApiError("no", 404), "not_found"],
        ["a spent rate limit", new HostApiError("no", 403, true), "rate_limited"],
        ["a sign-in that ended", new HostApiError("no", 401), "needs_reconnect"],
        ["a redirect to another host, which the requester does not follow", new HostApiError("The request left the host's origin", 0), "host_error"],
    ])("tells %s apart", async (_name, error, status) => {
        await expect(
            call(
                holding("blob-1", async () => {
                    throw error;
                }),
            ),
        ).resolves.toEqual({ readAs: "user-a", status });
    });

    it("reads no token for a host that does not offer it", async () => {
        const { groups } = githubDriver.view.capabilities;
        const pullRequest = { ...groups.pullRequest, fileText: { reason: "not_offered" as const, supported: false as const } };
        const view = { ...githubDriver.view, capabilities: { ...githubDriver.view.capabilities, groups: { ...groups, pullRequest } } };

        await expect(call({ ...holding("blob-1"), view })).rejects.toThrow("This host does not offer that");
        expect(readToken).not.toHaveBeenCalled();
    });

    it("asks nothing without a sign-in", async () => {
        await expect(call(holding("blob-1"), { isSignedIn: false })).rejects.toThrow(NOT_SIGNED_IN);
        expect(readToken).not.toHaveBeenCalled();
    });
});
