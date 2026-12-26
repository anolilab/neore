/**
 * The review conversation goes through `.output()`, which refuses a key it does not declare. The driver's thread carries
 * its comment total and, for a thread longer than the pages read, `commentsComplete: false`: the Develop page's read of
 * such a thread must not be refused by the output check.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { registerModule } from "../../test/registered-api";
import schema from "../schema";
import { DEVELOP_DRIVER } from "./develop-driver";
import { HostApiError } from "./origin-fetch";
import { approvePullRequest, getReviewStanding, getReviewThreads, setFileViewed, submitReview } from "./review-functions";

const { sessionFrom, standing } = vi.hoisted(() => {
    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: { id: "org-1" }, id: context.auth.userId, userId: context.auth.userId } : null,
        /** Whether the read runs against the (stubbed) driver, for the read of where the reviews stand. */
        standing: { current: false },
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
            const renewed = { accessToken: "renewed", renew: async () => renewed };

            return { accessToken: "token", renew: async () => renewed };
        },
    };
});

const registry = vi.hoisted(() => new Map<string, unknown>());

vi.mock("../_generated/internal", async (importOriginal) => {
    const { registeredApi } = await import("../../test/registered-api");

    return registeredApi(await importOriginal(), registry);
});

// The claim and release are internal mutations the in-process harness cannot reach: the port wiring under test is the post, so the draft's
// lifecycle (kept on any refusal, cleared on a confirmed review) is left to `submit-review.test.ts` and the draft is a fixed one here.
vi.mock("./submit-review", () => {
    return {
        submitDraft: async (ports: { post: (submission: unknown) => Promise<{ review?: { url: string | null }; status: string }> }) => {
            const outcome = await ports.post({ body: "Looks fine", comments: [], commitId: "a".repeat(40), verdict: "approve" });

            return outcome.status === "ok" ? { reviewUrl: outcome.review?.url ?? null, status: "ok" } : outcome;
        },
    };
});

vi.mock("./read-host", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("./read-host")>()),
        readFromHost: async (_driver: unknown, _token: unknown, read: (request: unknown) => Promise<Record<string, unknown>>) => {
            if (standing.current) {
                return { status: "ok", ...(await read(undefined)) };
            }

            return {
                endCursor: null,
                hasMore: false,
                status: "ok",
                threads: [
                    {
                        canResolve: true,
                        canUnresolve: false,
                        commentCount: 500,
                        comments: [{ authorLogin: "a", body: "x", createdAt: 0, id: "1" }],
                        commentsComplete: false,
                        id: "t",
                        isOutdated: false,
                        isResolved: false,
                        line: 3,
                        path: "a.ts",
                        side: "new",
                        startLine: null,
                    },
                ],
            };
        },
    };
});

const reviewInternal = await import("./review-internal");
const { filedRepoOf, hostOriginOf } = await import("./host-drivers");

registerModule(registry, "source_control_review_internal", reviewInternal);

let harness: ReturnType<typeof lunoraTest>;

/** The person's own draft of the pull request under test. */
const insertDraft = async (draft: Record<string, unknown>) => {
    await harness.run(async (ctx: any) => {
        await ctx.db.insert("reviewDrafts", {
            body: "",
            comments: [],
            commitId: "a".repeat(40),
            createdAt: Date.now(),
            hostOrigin: hostOriginOf("octo/hello"),
            number: 7,
            repository: filedRepoOf("octo/hello"),
            revision: 1,
            updatedAt: Date.now(),
            userId: "user-a",
            verdict: null,
            ...draft,
        });
    });
};

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

describe("the review conversation read", () => {
    it("hands over a thread with its comment total and an unfinished comment read", async () => {
        const result: any = await harness
            .withIdentity({ userId: "user-a" })
            .action(getReviewThreads as never, { number: 7, repository: "octo/hello" } as never);

        expect(result).toMatchObject({ status: "ok", threads: [{ commentCount: 500, commentsComplete: false, id: "t" }] });
    });
});

describe("where the reviews stand", () => {
    const readStanding = async () =>
        (await harness
            .withIdentity({ userId: "user-a" })
            .action(getReviewStanding as never, { headSha: "head", number: 7, repository: "octo/hello" } as never)) as any;

    beforeEach(() => {
        standing.current = true;
    });

    afterEach(() => {
        standing.current = false;
        vi.restoreAllMocks();
    });

    it("tells an approval of the head on screen from one given before a push", async () => {
        const approved = { authorLogin: "ann", body: "", id: "1", state: "approved" as const, submittedAt: 1 };
        const listReviews = vi.spyOn(DEVELOP_DRIVER, "listReviews").mockResolvedValue({
            items: [
                { ...approved, commitSha: "head" },
                { ...approved, authorLogin: "bob", commitSha: "before" },
            ],
            total: 2,
        });

        vi.spyOn(DEVELOP_DRIVER, "readLogin").mockResolvedValue("Ann");

        expect(await readStanding()).toEqual({
            approvals: 1,
            changesRequested: 0,
            complete: true,
            earlierApprovals: 1,
            status: "ok",
            undatedApprovals: 0,
            viewer: { login: "Ann", verdict: "approved" },
        });
        expect(listReviews.mock.calls[0]?.[2]).toEqual({ commits: true });
    });

    it("still counts the reviews when the host does not say who the user is", async () => {
        vi.spyOn(DEVELOP_DRIVER, "listReviews").mockResolvedValue({ items: [], total: 0 });
        vi.spyOn(DEVELOP_DRIVER, "readLogin").mockRejectedValue(new Error("no"));

        expect(await readStanding()).toMatchObject({ approvals: 0, status: "ok", viewer: null });
    });

    it("is not asked of a host that does not offer it", async () => {
        const listReviews = vi.spyOn(DEVELOP_DRIVER, "listReviews");

        vi.spyOn(DEVELOP_DRIVER.view, "capabilities", "get").mockReturnValue({ groups: {}, reportedAt: 0, version: 1 });

        await expect(readStanding()).rejects.toMatchObject({ code: "BAD_REQUEST", message: "This host does not offer that" });
        expect(listReviews).not.toHaveBeenCalled();
    });
});

describe("a viewed mark made against the comparison the reviewer saw", () => {
    const seen = { baseBranch: "main", baseSha: "base1", headSha: "head1" };
    const mark = async (expected: typeof seen) =>
        (await harness
            .withIdentity({ userId: "user-a" })
            .action(setFileViewed as never, { expected, number: 7, path: "a.ts", repository: "octo/hello", viewed: true } as never)) as any;

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("is refused, and not applied, once the pull request has moved on from it", async () => {
        vi.spyOn(DEVELOP_DRIVER, "readComparison").mockResolvedValue({ ...seen, headSha: "head2" });

        const mutation = vi.fn();

        vi.spyOn(DEVELOP_DRIVER, "setViewed").mockImplementation(async (_request, _ref, _path, _viewed, beforeWrite) => {
            await beforeWrite?.();
            mutation();
        });

        expect(await mark(seen)).toMatchObject({ status: "rejected" });
        expect(mutation).not.toHaveBeenCalled();
    });

    it("is refused, and no mutation is sent, when the base commit it names is empty and the host names none either", async () => {
        vi.spyOn(DEVELOP_DRIVER, "readComparison").mockResolvedValue({ ...seen, baseSha: "" });

        const setViewed = vi.spyOn(DEVELOP_DRIVER, "setViewed").mockImplementation(async (_request, _ref, _path, _viewed, beforeWrite) => {
            await beforeWrite?.();
        });

        await expect(mark({ ...seen, baseSha: "" })).rejects.toMatchObject({ code: "VALIDATION_ERROR", message: expect.stringContaining("args.expected") });
        expect(setViewed).not.toHaveBeenCalled();
    });

    it("is applied once while the pull request is still at that comparison, checked after its node is looked up and right before the mutation", async () => {
        const order: string[] = [];

        vi.spyOn(DEVELOP_DRIVER, "readComparison").mockImplementation(async () => {
            order.push("check");

            return seen;
        });
        const setViewed = vi.spyOn(DEVELOP_DRIVER, "setViewed").mockImplementation(async (_request, _ref, _path, _viewed, beforeWrite) => {
            order.push("lookup");
            await beforeWrite?.();
            order.push("mutation");
        });

        expect(await mark(seen)).toMatchObject({ status: "ok" });
        expect(setViewed).toHaveBeenCalledTimes(1);
        expect(order).toEqual(["lookup", "check", "mutation"]);
    });

    it("is a host error, not an unconfirmed write, when the comparison read fails with a server error: nothing was sent", async () => {
        vi.spyOn(DEVELOP_DRIVER, "readComparison").mockRejectedValue(new HostApiError("bad gateway", 502));

        const mutation = vi.fn();

        vi.spyOn(DEVELOP_DRIVER, "setViewed").mockImplementation(async (_request, _ref, _path, _viewed, beforeWrite) => {
            await beforeWrite?.();
            mutation();
        });

        expect(await mark(seen)).toEqual({ status: "host_error" });
        expect(mutation).not.toHaveBeenCalled();
    });

    it("is still unconfirmed when the mutation itself fails with a server error after the check passed", async () => {
        vi.spyOn(DEVELOP_DRIVER, "readComparison").mockResolvedValue(seen);
        vi.spyOn(DEVELOP_DRIVER, "setViewed").mockImplementation(async (_request, _ref, _path, _viewed, beforeWrite) => {
            await beforeWrite?.();

            throw new HostApiError("bad gateway", 502);
        });

        expect(await mark(seen)).toEqual({ status: "unconfirmed" });
    });

    it("is refused before any host call when it carries no comparison, as a mark queued by an earlier client does", async () => {
        const comparison = vi.spyOn(DEVELOP_DRIVER, "readComparison").mockResolvedValue(seen);
        const setViewed = vi.spyOn(DEVELOP_DRIVER, "setViewed").mockImplementation(async (_request, _ref, _path, _viewed, beforeWrite) => {
            await beforeWrite?.();
        });

        await expect(
            harness
                .withIdentity({ userId: "user-a" })
                .action(setFileViewed as never, { number: 7, path: "a.ts", repository: "octo/hello", viewed: true } as never),
        ).rejects.toMatchObject({ code: "VALIDATION_ERROR", message: expect.stringContaining("args.expected") });

        expect(setViewed).not.toHaveBeenCalled();
        expect(comparison).not.toHaveBeenCalled();
    });
});

describe("a review posted against the comparison the reviewer confirmed", () => {
    const seen = { baseBranch: "main", baseSha: "base1", headSha: "a".repeat(40) };
    const pull = { number: 7, repository: "octo/hello" };
    const submit = async (expected: typeof seen) =>
        (await harness.withIdentity({ userId: "user-a" }).action(submitReview as never, { ...pull, confirmedBy: "user-a", expected } as never)) as any;

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("is refused, and nothing is posted, after a retarget with the same head", async () => {
        vi.spyOn(DEVELOP_DRIVER, "readComparison").mockResolvedValue({ ...seen, baseBranch: "release" });

        const posting = vi.spyOn(DEVELOP_DRIVER, "submitReview");

        expect(await submit(seen)).toMatchObject({ status: "rejected" });
        expect(posting).not.toHaveBeenCalled();
    });

    it("posts once, after the comparison is checked, while the pull request is still at it", async () => {
        const order: string[] = [];

        vi.spyOn(DEVELOP_DRIVER, "readComparison").mockImplementation(async () => {
            order.push("check");

            return seen;
        });
        vi.spyOn(DEVELOP_DRIVER, "submitReview").mockImplementation(async () => {
            order.push("post");

            return { id: "1", url: "https://example.test/r" };
        });

        expect(await submit(seen)).toMatchObject({ status: "ok" });
        expect(order).toEqual(["check", "post"]);
    });

    it("posts a draft without comments on the head it verified, not on the commit the draft was stored at", async () => {
        const moved = { ...seen, headSha: "c".repeat(40) };

        vi.spyOn(DEVELOP_DRIVER, "readComparison").mockResolvedValue(moved);

        const posting = vi.spyOn(DEVELOP_DRIVER, "submitReview").mockResolvedValue({ id: "1", url: "https://example.test/r" });

        expect(await submit(moved)).toMatchObject({ status: "ok" });
        expect(posting).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ commitId: "c".repeat(40) }));
    });

    it("is a host error, not an unconfirmed review, when the comparison read fails with a server error: nothing was sent", async () => {
        vi.spyOn(DEVELOP_DRIVER, "readComparison").mockRejectedValue(new HostApiError("bad gateway", 502));

        const posting = vi.spyOn(DEVELOP_DRIVER, "submitReview");

        expect(await submit(seen)).toEqual({ status: "host_error" });
        expect(posting).not.toHaveBeenCalled();
    });

    it("is refused before any host call when it carries no comparison, as a post queued by an earlier client does", async () => {
        const comparison = vi.spyOn(DEVELOP_DRIVER, "readComparison").mockResolvedValue(seen);

        await expect(
            harness.withIdentity({ userId: "user-a" }).action(submitReview as never, { ...pull, confirmedBy: "user-a" } as never),
        ).rejects.toMatchObject({
            code: "VALIDATION_ERROR",
            message: expect.stringContaining("args.expected"),
        });
        expect(comparison).not.toHaveBeenCalled();
    });

    it("is refused, before any comparison read or post, when it resumes under another account than the one that confirmed it", async () => {
        const comparison = vi.spyOn(DEVELOP_DRIVER, "readComparison").mockResolvedValue(seen);
        const posting = vi.spyOn(DEVELOP_DRIVER, "submitReview");

        const outcome = (await harness
            .withIdentity({ userId: "user-b" })
            .action(submitReview as never, { ...pull, confirmedBy: "user-a", expected: seen } as never)) as any;

        expect(outcome).toMatchObject({ status: "rejected" });
        expect(comparison).not.toHaveBeenCalled();
        expect(posting).not.toHaveBeenCalled();
    });

    it("is a host error, and posts nothing more, when the first post is refused with a 401 and the retry's comparison read fails with a server error", async () => {
        // The first attempt reached the review call (a 401: the host did nothing); the retry after the token renewal never gets that far.
        const comparison = vi.spyOn(DEVELOP_DRIVER, "readComparison").mockResolvedValueOnce(seen).mockRejectedValueOnce(new HostApiError("bad gateway", 502));
        const posting = vi.spyOn(DEVELOP_DRIVER, "submitReview").mockRejectedValueOnce(new HostApiError("bad credentials", 401));

        expect(await submit(seen)).toEqual({ status: "host_error" });
        expect(comparison).toHaveBeenCalledTimes(2);
        expect(posting).toHaveBeenCalledTimes(1);
    });

    describe("held to the claim's lease", () => {
        // The clock the action sees, moved on by the host calls that "take" time.
        let skew = 0;

        beforeEach(() => {
            const real = Date.now.bind(Date);

            skew = 0;
            vi.spyOn(Date, "now").mockImplementation(() => real() + skew);
        });

        it("starts no post when the comparison read has used up the time the lease leaves", async () => {
            vi.spyOn(DEVELOP_DRIVER, "readComparison").mockImplementation(async () => {
                skew += 45_000;

                return seen;
            });

            const posting = vi.spyOn(DEVELOP_DRIVER, "submitReview");

            // Nothing was sent, so it is a plain host error and the claim is released: another tab cannot post the same draft meanwhile.
            expect(await submit(seen)).toEqual({ status: "host_error" });
            expect(posting).not.toHaveBeenCalled();
        });

        it("starts no second attempt after a token renewal when the first one has used up the time the lease leaves", async () => {
            const comparison = vi.spyOn(DEVELOP_DRIVER, "readComparison").mockImplementation(async () => {
                skew += 20_000;

                return seen;
            });
            const posting = vi.spyOn(DEVELOP_DRIVER, "submitReview").mockImplementation(async () => {
                skew += 25_000;

                throw new HostApiError("bad credentials", 401);
            });

            expect(await submit(seen)).toEqual({ status: "host_error" });
            expect(comparison).toHaveBeenCalledTimes(1);
            expect(posting).toHaveBeenCalledTimes(1);
        });

        it("still posts when the time the lease leaves is not used up", async () => {
            vi.spyOn(DEVELOP_DRIVER, "readComparison").mockImplementation(async () => {
                skew += 10_000;

                return seen;
            });
            vi.spyOn(DEVELOP_DRIVER, "submitReview").mockResolvedValue({ id: "1", url: "https://example.test/r" });

            expect(await submit(seen)).toMatchObject({ status: "ok" });
        });
    });
});

describe("an approval sent on its own", () => {
    const seen = { baseBranch: "main", baseSha: "base1", headSha: "a".repeat(40) };
    const approve = async (extra: Record<string, unknown> = {}) =>
        (await harness
            .withIdentity({ userId: "user-a" })
            .action(approvePullRequest as never, { confirmedBy: "user-a", expected: seen, number: 7, repository: "octo/hello", ...extra } as never)) as any;

    beforeEach(() => {
        vi.spyOn(DEVELOP_DRIVER, "readComparison").mockResolvedValue(seen);
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    it("posts an approval of the version the reviewer saw, with no text and no comment", async () => {
        const post = vi.spyOn(DEVELOP_DRIVER, "submitReview").mockResolvedValue({ id: "1", url: "https://example.com/r/1" });

        await insertDraft({ verdict: "approve" });
        expect(await approve()).toEqual({ reviewUrl: "https://example.com/r/1", status: "ok" });
        expect(post.mock.calls[0]?.[2]).toMatchObject({ body: "", comments: [], commitId: seen.headSha, verdict: "approve" });

        // Chosen in the panel and now said: it does not stay there to be posted again.
        const left = await harness.run(async (ctx: any) => await ctx.db.reviewDrafts.findFirst({ where: { userId: "user-a" } }));

        expect(left).toBeNull();
    });

    it("is refused, with nothing posted, while a review is under way, for another account, and once the change has moved on", async () => {
        const post = vi.spyOn(DEVELOP_DRIVER, "submitReview");

        expect(await approve({ confirmedBy: "user-b" })).toMatchObject({ status: "rejected" });

        vi.spyOn(DEVELOP_DRIVER, "readComparison").mockResolvedValue({ ...seen, headSha: "b".repeat(40) });
        expect(await approve()).toMatchObject({ status: "rejected" });

        vi.spyOn(DEVELOP_DRIVER, "readComparison").mockResolvedValue(seen);
        await insertDraft({ comments: [{ body: "x", createdAt: 1, id: "c", line: 1, path: "a.ts", side: "new", startLine: null }] });
        expect(await approve()).toEqual({ status: "review_started" });
        expect(post).not.toHaveBeenCalled();
    });
});

describe("a review under way", () => {
    const ask = async (draft: Record<string, unknown> | null) => {
        if (draft !== null) {
            await insertDraft(draft);
        }

        return (await harness.run(
            async (ctx: any) =>
                await ctx.runQuery(reviewInternal.hasReviewUnderWay as never, { number: 7, repository: "octo/hello", userId: "user-a" } as never),
        )) as boolean;
    };

    it.each([
        ["no draft", null, false],
        ["an approval chosen and nothing else", { verdict: "approve" }, false],
        ["a summary", { body: "Nearly", verdict: "approve" }, true],
        ["another verdict", { verdict: "request_changes" }, true],
        ["a comment", { comments: [{ body: "x", createdAt: 1, id: "c", line: 1, path: "a.ts", side: "new", startLine: null }] }, true],
        ["one that is being posted", { submittingAt: Date.now(), verdict: "approve" }, true],
    ])("is told by %s", async (_name, draft, expected) => {
        expect(await ask(draft)).toBe(expected);
    });
});
