/** Viewed marks kept in Neore, against the real schema: they hold for the content a person saw, for them alone, and they run out. */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { registeredApi, registerModule } from "../../test/registered-api";
import schema from "../schema";
import type { HostDriver } from "./driver";
import { createGitlabDriver } from "./drivers/gitlab";
import { getPullRequest } from "./functions";
import { getViewedFiles, setFileViewed } from "./review-functions";
import { sweepViewedMarks } from "./viewed-marks-internal";

const { host, registry, sessionFrom } = vi.hoisted(() => {
    return {
        host: { driver: undefined as unknown, reads: 0 },
        registry: new Map<string, unknown>(),
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: { id: "org-1" }, id: context.auth.userId, userId: context.auth.userId } : null,
    };
});

vi.mock("../_generated/internal", async (importOriginal) => registeredApi(await importOriginal(), registry));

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
            return {
                driver: host.driver,
                readToken: async () => {
                    host.reads += 1;

                    return { accessToken: "token", renew: async () => undefined };
                },
            };
        },
    };
});

const USER = "user-a";
const PULL = { number: 11, repository: "git.example.com/group/app" };
const DAY_MS = 24 * 60 * 60 * 1000;

let harness: ReturnType<typeof lunoraTest>;
/** What the host has now: a push replaces both. */
let at: { baseBranch: string; baseSha: string; headSha: string };
let files: Record<string, string>;
let state: "merged" | "open";

beforeAll(async () => {
    registerModule(registry, "source_control_viewed_marks_internal", await import("./viewed-marks-internal"));
    registerModule(registry, "source_control_findings_internal", await import("./findings-internal"));
});

beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-24T10:00:00Z"));
    harness = lunoraTest(schema as never);
    at = { baseBranch: "main", baseSha: "base", headSha: "first" };
    files = { "a.ts": "a1", "b.ts": "b1" };
    state = "open";
    host.reads = 0;
    host.driver = {
        ...createGitlabDriver({ origin: "https://git.example.com" }),
        getPullRequest: async () => {
            return {
                additions: 0,
                authorLogin: "ada",
                baseBranch: "main",
                body: "",
                bodyTruncated: false,
                changedFiles: 2,
                commitCount: 1,
                createdAt: 0,
                deletions: 0,
                draft: false,
                headBranch: "fix",
                headInBaseRepository: true,
                headSha: at.headSha,
                ...PULL,
                state,
                title: "t",
                updatedAt: 0,
                url: "https://git.example.com/group/app/-/merge_requests/11",
            };
        },
        readComparison: async () => at,
        readFileVersions: async (_request, _ref, _at, paths) => new Map(Object.entries(files).filter(([path]) => paths.includes(path))),
    } satisfies HostDriver;
});

afterEach(() => {
    harness.close();
    vi.useRealTimers();
});

const mark = async (path: string, viewed = true, expected = at, userId = USER): Promise<unknown> =>
    await harness.withIdentity({ userId }).action(setFileViewed as never, { ...PULL, expected, path, viewed } as never);
const marked = async (userId = USER, pull = PULL): Promise<unknown> => {
    const answer = (await harness.withIdentity({ userId }).action(getViewedFiles as never, pull as never)) as unknown as { files: unknown[]; status: string };

    expect(answer.status).toBe("ok");

    return answer.files;
};
const sweep = async (): Promise<number> =>
    (await harness.run(async (ctx: any) => ((await ctx.runMutation(sweepViewedMarks, {})) as { deleted: number }).deleted)) as number;

describe("a viewed mark kept in Neore", () => {
    it("holds through a push that leaves the file alone, and says that a file changed since", async () => {
        await mark("a.ts");
        await mark("b.ts");
        at = { ...at, headSha: "second" };
        files = { "a.ts": "a2", "b.ts": "b1" };

        expect(await marked()).toEqual([
            { path: "a.ts", state: "changed" },
            { path: "b.ts", state: "viewed" },
        ]);

        await mark("a.ts");

        expect(await marked()).toContainEqual({ path: "a.ts", state: "viewed" });
    });

    it("is the same however the address is written: a chat's link holds it in lower case, the inbox as the host does", async () => {
        await mark("a.ts");

        expect(await marked(USER, { ...PULL, repository: "git.example.com/Group/App" })).toEqual([{ path: "a.ts", state: "viewed" }]);
    });

    it("holds to the commit for a file whose content the host does not name", async () => {
        await mark("submodule");

        expect(await marked()).toEqual([{ path: "submodule", state: "viewed" }]);

        at = { ...at, headSha: "second" };

        expect(await marked()).toEqual([{ path: "submodule", state: "changed" }]);
    });

    it("is the caller's alone, and is taken back without asking the host", async () => {
        await mark("a.ts");

        expect(await marked("user-b")).toEqual([]);

        host.reads = 0;
        await mark("a.ts", false);

        expect(await marked()).toEqual([]);
        expect(host.reads).toBe(0);
    });

    it("is refused for changes the person has not seen", async () => {
        const seen = at;

        at = { ...at, headSha: "second" };

        expect(await mark("a.ts", true, seen)).toMatchObject({ status: "rejected" });
        expect(await marked()).toEqual([]);
    });

    it("goes two weeks after the pull request was seen merged, and otherwise after three months", async () => {
        await mark("a.ts");
        vi.setSystemTime(Date.now() + 15 * DAY_MS);

        expect(await sweep()).toBe(0);

        state = "merged";
        await harness.withIdentity({ userId: USER }).action(getPullRequest as never, PULL as never);
        vi.setSystemTime(Date.now() + 15 * DAY_MS);

        expect(await sweep()).toBe(1);

        await mark("a.ts");
        vi.setSystemTime(Date.now() + 91 * DAY_MS);

        expect(await sweep()).toBe(1);
    });
});
