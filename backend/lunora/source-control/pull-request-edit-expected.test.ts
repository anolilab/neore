/**
 * An edit is held to the comparison the editor saw: a pull request pushed or retargeted since is refused before anything is written.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { DEVELOP_DRIVER } from "./develop-driver";
import { editPullRequest } from "./pull-request-actions";

const { sessionFrom } = vi.hoisted(() => {
    return {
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

vi.mock("../connectors/lib/github-token", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../connectors/lib/github-token")>()),
        resolveGithubToken: async () => {
            return { accessToken: "token" };
        },
    };
});

const seen = { baseBranch: "main", baseSha: "base1", headSha: "head1" };
const ref = { number: 7, repository: "octo/hello" };

let harness: ReturnType<typeof lunoraTest>;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
    vi.restoreAllMocks();
});

const edit = async (args: object): Promise<any> =>
    await harness.withIdentity({ userId: "user-a" }).action(editPullRequest as never, { ...ref, title: "New", ...args } as never);

describe("an edit held to the comparison the editor saw", () => {
    it.each([
        ["a push", { ...seen, headSha: "head2" }],
        ["a retarget", { ...seen, baseBranch: "release" }],
        ["the base moving", { ...seen, baseSha: "base2" }],
    ])("is refused after %s, and nothing is written", async (_name, current) => {
        vi.spyOn(DEVELOP_DRIVER, "readComparison").mockResolvedValue(current);
        const write = vi.spyOn(DEVELOP_DRIVER, "editPullRequest").mockResolvedValue();

        expect(await edit({ expected: seen })).toMatchObject({ status: "rejected" });
        expect(write).not.toHaveBeenCalled();
    });

    it("writes while the pull request is still at that comparison", async () => {
        vi.spyOn(DEVELOP_DRIVER, "readComparison").mockResolvedValue(seen);
        const write = vi.spyOn(DEVELOP_DRIVER, "editPullRequest").mockResolvedValue();

        expect(await edit({ expected: seen })).toEqual({ status: "ok" });
        expect(write).toHaveBeenCalledTimes(1);
    });

    it("still writes for an older client that sends no comparison, held to the text check alone", async () => {
        const comparison = vi.spyOn(DEVELOP_DRIVER, "readComparison");
        const write = vi.spyOn(DEVELOP_DRIVER, "editPullRequest").mockResolvedValue();

        expect(await edit({})).toEqual({ status: "ok" });
        expect(comparison).not.toHaveBeenCalled();
        expect(write).toHaveBeenCalledTimes(1);
    });

    it("answers `changed` when the driver finds the description changed after the first read", async () => {
        vi.spyOn(DEVELOP_DRIVER, "getPullRequest").mockResolvedValue({ body: "read", bodyTruncated: false, title: "t" } as never);
        vi.spyOn(DEVELOP_DRIVER, "editPullRequest").mockImplementation(async () => {
            const { HostApiError } = await import("./origin-fetch");
            const { DESCRIPTION_CHANGED_REASON } = await import("./drivers/github");

            throw new HostApiError("changed", 409, false, { detail: DESCRIPTION_CHANGED_REASON });
        });

        expect(await edit({ body: "mine", original: { body: "read" }, title: undefined })).toEqual({ status: "changed" });
    });
});
