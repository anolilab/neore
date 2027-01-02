/* eslint-disable unicorn/no-await-expression-member -- the assertions read one field of an awaited result */
/**
 * Review drafts, guides and watched repositories leave with the account and travel with the export: the user's own only,
 * and past one batch (130 > 100, and not a multiple of it, so "deleted one page" cannot
 * pass for "deleted everything").
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { browserExportPrefix } from "../browser/export-pages";
import schema from "../schema";
import {
    collectAllFindings,
    collectAllGuides,
    collectAllPullRequestThreads,
    collectAllQueueSkips,
    collectAllReviewDrafts,
    collectAllViewedMarks,
} from "./export-pages";
import {
    collectFindingsForExport,
    collectGuidesForExport,
    collectQueueSkipsForExport,
    collectPullRequestThreadsForExport,
    collectReviewDraftsForExport,
    collectHostConnectionsForExport,
    collectViewedMarksForExport,
    collectWatchedRepositoriesForExport,
    deleteUserFindings,
    deleteUserGuides,
    deleteUserQueueSkips,
    deleteUserIssueLinks,
    deleteUserPullRequestThreads,
    deleteUserReviewDrafts,
    deleteUserHostConnections,
    deleteUserViewedMarks,
    deleteUserWatchedRepositories,
    issueLinksExportKey,
    listIssueLinksForExport,
    storeIssueLinksExport,
} from "./gdpr";

const A = "user-a";
const B = "user-b";
const MANY = 130;
const CONNECTIONS_EXPORT_ARGS = /generateExportFile[\s\S]*sourceControlConnections,/u;
const FINDINGS_EXPORT_ARGS = /generateExportFile[\s\S]*pullRequestFindings,/u;
const SKIPS_EXPORT_ARGS = /generateExportFile[\s\S]*reviewQueueSkips,/u;
const VIEWED_EXPORT_ARGS = /generateExportFile[\s\S]*viewedFileMarks,/u;
const WATCHED_EXPORT_ARGS = /generateExportFile[\s\S]*watchedRepositories,/u;
const EXPORT_THREADS_ARGS = /generateExportFile[\s\S]*pullRequestThreads,/u;
const EXPORT_FILE_ARGS = /generateExportFile[\s\S]*reviewDrafts,/u;

let harness: ReturnType<typeof lunoraTest>;

const seed = async (userId: string, count: number): Promise<void> => {
    await harness.run(async (ctx: any) => {
        for (let index = 0; index < count; index += 1) {
            await ctx.db.insert("reviewDrafts", {
                body: "text",
                comments: [{ body: "c", createdAt: 1, id: `c${String(index)}`, line: 2, path: "a.ts", side: "new", startLine: null }],
                commitId: "a".repeat(40),
                createdAt: 1,
                hostOrigin: "https://github.com",
                number: index + 1,
                repository: "o/r",
                revision: 1,
                submittingAt: 0,
                updatedAt: 1,
                userId,
                verdict: "comment",
            });
        }
    });
};

const countFor = async (userId: string): Promise<number> =>
    await harness.run(async (ctx: any) => {
        const found: { userId: string }[] = await ctx.db.query("reviewDrafts").collect();

        return found.filter((row) => row.userId === userId).length;
    });

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

describe("review drafts in GDPR flows", () => {
    it("deletes every draft of the user and nobody else's", async () => {
        await seed(A, MANY);
        await seed(B, 1);

        let rounds = 0;

        for (; rounds < 100; rounds += 1) {
            const { hasMore } = await harness.run(async (ctx: any) => await ctx.runMutation(deleteUserReviewDrafts, { userId: A }));

            if (!hasMore) {
                break;
            }
        }

        expect(rounds).toBeGreaterThan(0);
        expect(await countFor(A)).toBe(0);
        expect(await countFor(B)).toBe(1);
    });

    it("exports the user's drafts with their comments, and nobody else's", async () => {
        await seed(A, 2);
        await seed(B, 1);

        const exported = await harness.run(async (ctx: any) => await ctx.runQuery(collectReviewDraftsForExport, { userId: A }));

        expect(exported.drafts).toHaveLength(2);
        expect(exported.cursor).toBeNull();
        expect(exported.drafts[0].comments).toHaveLength(1);
        expect(JSON.stringify(exported)).not.toContain(B);
    });

    it("exports every draft page by page, past the size of one page", async () => {
        await seed(A, MANY);
        await seed(B, 1);

        let pages = 0;
        const { drafts } = await collectAllReviewDrafts(async (cursor) => {
            pages += 1;

            return await harness.run(async (ctx: any) => await ctx.runQuery(collectReviewDraftsForExport, { cursor, userId: A }));
        });

        expect(pages).toBeGreaterThan(1);
        expect(drafts).toHaveLength(MANY);
        expect(new Set(drafts.map((draft) => (draft as { number: number }).number)).size).toBe(MANY);
    });
});

describe("collectAllReviewDrafts", () => {
    it("treats a result recorded before paging existed as the only page", async () => {
        const seen: number[] = [];
        const { drafts } = await collectAllReviewDrafts(async (_cursor, page) => {
            seen.push(page);

            return { drafts: [{ number: 1 }] };
        });

        expect(seen).toEqual([0]);
        expect(drafts).toHaveLength(1);
    });
});

describe("review drafts in the account workflows", () => {
    // Read from source: the workflows need a Cloudflare Workflows runtime to run.
    const workflow = (name: string): string => readFileSync(join(import.meta.dirname, "../gdpr/workflows", name), "utf8");

    it("collects them for the export and hands them to the export file", () => {
        const source = workflow("export-workflow.ts");

        expect(source).toContain('"collect-review-drafts"');
        expect(source).toContain("internal.source_control.gdpr.collectReviewDraftsForExport");
        expect(source).toMatch(EXPORT_FILE_ARGS);
    });

    it("deletes them when the account is deleted", () => {
        const source = workflow("deletion-workflow.ts");

        expect(source).toContain('"delete-user-review-drafts"');
        expect(source).toContain("internal.source_control.gdpr.deleteUserReviewDrafts");
    });
});

describe("watched repositories in GDPR flows", () => {
    const watch = async (userId: string, repo: string, extra: Record<string, unknown> = {}): Promise<void> => {
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("watchedRepositories", {
                checkedAt: 5,
                createdAt: 1,
                dirtyAt: 0,
                etag: 'W/"x"',
                hostOrigin: "https://github.com",
                lastStatus: "ok",
                leasedAt: 0,
                login: "me",
                nextPollAt: 9,
                repository: repo,
                requested: [{ authorLogin: "alice", number: 3, title: "Pull", updatedAt: 2, url: "https://github.com/o/r/pull/3" }],
                seeded: true,
                userId,
                webhookSeenAt: 0,
                ...extra,
            });
        });
    };

    it("exports the user's own watch list with its cache, never the webhook secret, and nobody else's", async () => {
        await watch(A, "o/r", { webhookSecret: "v1:ciphertext" });
        await watch(B, "o/other");

        const exported = await harness.run(async (ctx: any) => await ctx.runQuery(collectWatchedRepositoriesForExport, { userId: A }));

        expect(exported.watched).toEqual([expect.objectContaining({ repository: "o/r", webhookEnabled: true })]);
        expect(JSON.stringify(exported)).not.toContain("ciphertext");
        expect(JSON.stringify(exported)).not.toContain("o/other");
    });

    it("deletes every row of the user and nobody else's", async () => {
        await watch(A, "o/one");
        await watch(A, "o/two");
        await watch(B, "o/three");

        const { hasMore } = await harness.run(async (ctx: any) => await ctx.runMutation(deleteUserWatchedRepositories, { userId: A }));
        const left = await harness.run(async (ctx: any) => (await ctx.db.query("watchedRepositories").collect()).map((row: { userId: string }) => row.userId));

        expect(hasMore).toBe(false);
        expect(left).toEqual([B]);
    });

    it("is collected for the export and deleted with the account", () => {
        const directory = join(import.meta.dirname, "../gdpr/workflows");

        expect(readFileSync(join(directory, "export-workflow.ts"), "utf8")).toContain("internal.source_control.gdpr.collectWatchedRepositoriesForExport");
        expect(readFileSync(join(directory, "export-workflow.ts"), "utf8")).toMatch(WATCHED_EXPORT_ARGS);
        expect(readFileSync(join(directory, "deletion-workflow.ts"), "utf8")).toContain("internal.source_control.gdpr.deleteUserWatchedRepositories");
    });
});

describe("connected Git servers in GDPR flows", () => {
    const connect = async (userId: string, origin: string): Promise<void> => {
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("sourceControlConnections", {
                basePath: "",
                createdAt: 1,
                encryptedToken: "v1:ciphertext",
                expiresAt: null,
                kind: "gitlab",
                login: "me",
                origin,
                updatedAt: 1,
                userId,
            });
        });
    };

    it("exports the user's own servers without the token, and erases only theirs", async () => {
        await connect(A, "https://gitlab.com");
        await connect(B, "https://git.other.example");

        const exported = await harness.run(async (ctx: any) => await ctx.runQuery(collectHostConnectionsForExport, { userId: A }));

        expect(exported.connections).toEqual([
            { basePath: "", createdAt: 1, expiresAt: null, kind: "gitlab", login: "me", origin: "https://gitlab.com", updatedAt: 1 },
        ]);

        const { hasMore } = await harness.run(async (ctx: any) => await ctx.runMutation(deleteUserHostConnections, { userId: A }));
        const left = await harness.run(async (ctx: any) =>
            (await ctx.db.query("sourceControlConnections").collect()).map((row: { userId: string }) => row.userId),
        );

        expect(hasMore).toBe(false);
        expect(left).toEqual([B]);
    });

    it("is collected for the export and deleted with the account", () => {
        const directory = join(import.meta.dirname, "../gdpr/workflows");

        expect(readFileSync(join(directory, "export-workflow.ts"), "utf8")).toMatch(CONNECTIONS_EXPORT_ARGS);
        expect(readFileSync(join(directory, "deletion-workflow.ts"), "utf8")).toContain("internal.source_control.gdpr.deleteUserHostConnections");
    });
});

describe("files marked viewed in GDPR flows", () => {
    it("exports the user's own marks, page by page, and erases only theirs", async () => {
        const seedMarks = async (userId: string, number: number): Promise<void> => {
            await harness.run(async (ctx: any) => {
                await ctx.db.insert("viewedFileMarks", {
                    expiresAt: 9,
                    files: [{ headSha: "a", path: "src/a.ts", version: "1" }],
                    hostOrigin: "https://gitlab.com",
                    number,
                    repository: "gitlab.com/group/app",
                    updatedAt: 1,
                    userId,
                });
            });
        };

        for (const number of [1, 2, 3, 4, 5, 6]) {
            await seedMarks(A, number);
        }

        await seedMarks(B, 1);

        const exported = (await harness.run(
            async (ctx: any) => await collectAllViewedMarks(async (cursor) => await ctx.runQuery(collectViewedMarksForExport, { cursor, userId: A })),
        )) as { pullRequests: { number: number }[] };

        expect(exported.pullRequests.map((entry) => entry.number)).toEqual([1, 2, 3, 4, 5, 6]);
        expect(exported.pullRequests[0]).toEqual({
            hostOrigin: "https://gitlab.com",
            number: 1,
            repository: "gitlab.com/group/app",
            updatedAt: 1,
            viewedFiles: ["src/a.ts"],
        });

        await harness.run(async (ctx: any) => await ctx.runMutation(deleteUserViewedMarks, { userId: A }));

        const left = await harness.run(async (ctx: any) => (await ctx.db.query("viewedFileMarks").collect()).map((row: { userId: string }) => row.userId));

        expect(left).toEqual([B]);
    });

    it("is collected for the export and deleted with the account", () => {
        const directory = join(import.meta.dirname, "../gdpr/workflows");

        expect(readFileSync(join(directory, "export-workflow.ts"), "utf8")).toMatch(VIEWED_EXPORT_ARGS);
        expect(readFileSync(join(directory, "deletion-workflow.ts"), "utf8")).toContain("internal.source_control.gdpr.deleteUserViewedMarks");
    });
});

describe("findings and queue skips in GDPR flows", () => {
    const seedBoth = async (userId: string, number: number): Promise<void> => {
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("pullRequestFindings", {
                expiresAt: 9,
                findings: [],
                hostOrigin: "https://github.com",
                number,
                reading: {
                    at: 1,
                    hashes: [{ hash: "h1", path: "src/a.ts" }],
                    headSha: "a".repeat(40),
                    leftOut: 0,
                    previousHeadSha: null,
                    readCount: 1,
                    source: "cloud",
                    total: 2,
                    unread: [{ path: "src/b.ts", state: "cut" }],
                },
                repository: "octo/hello",
                threads: [{ at: 1, note: "n", reason: "later", threadId: "t" }],
                updatedAt: 1,
                userId,
            });
            await ctx.db.insert("reviewQueueSkips", { hostOrigin: "https://github.com", number, repository: "octo/hello", until: 9, userId });
        });
    };

    it("exports the user's own rows, page by page, and erases only theirs", async () => {
        for (const number of [1, 2, 3, 4, 5, 6]) {
            await seedBoth(A, number);
        }

        await seedBoth(B, 1);

        const findings = (await harness.run(
            async (ctx: any) => await collectAllFindings(async (cursor) => await ctx.runQuery(collectFindingsForExport, { cursor, userId: A })),
        )) as { pullRequests: { number: number; reading: unknown; threads: unknown[] }[] };
        const skips = (await harness.run(
            async (ctx: any) => await collectAllQueueSkips(async (cursor) => await ctx.runQuery(collectQueueSkipsForExport, { cursor, userId: A })),
        )) as { skips: { number: number }[] };

        expect(findings.pullRequests.map((entry) => entry.number)).toEqual([1, 2, 3, 4, 5, 6]);
        expect(findings.pullRequests[0]?.threads).toHaveLength(1);
        // What was read, with the fingerprints, is the person's data too.
        expect(findings.pullRequests[0]).toMatchObject({
            reading: { hashes: [{ hash: "h1", path: "src/a.ts" }], unread: [{ path: "src/b.ts", state: "cut" }] },
        });
        expect(skips.skips.map((entry) => entry.number)).toEqual([1, 2, 3, 4, 5, 6]);

        await harness.run(async (ctx: any) => {
            await ctx.runMutation(deleteUserFindings, { userId: A });
            await ctx.runMutation(deleteUserQueueSkips, { userId: A });
        });

        const left = await harness.run(async (ctx: any) => [
            (await ctx.db.query("pullRequestFindings").collect()).map((row: { userId: string }) => row.userId),
            (await ctx.db.query("reviewQueueSkips").collect()).map((row: { userId: string }) => row.userId),
        ]);

        expect(left).toEqual([[B], [B]]);
    });

    it("are collected for the export and deleted with the account", () => {
        const directory = join(import.meta.dirname, "../gdpr/workflows");
        const exportWorkflow = readFileSync(join(directory, "export-workflow.ts"), "utf8");
        const deletion = readFileSync(join(directory, "deletion-workflow.ts"), "utf8");

        expect(exportWorkflow).toMatch(FINDINGS_EXPORT_ARGS);
        expect(exportWorkflow).toMatch(SKIPS_EXPORT_ARGS);
        expect(deletion).toContain("internal.source_control.gdpr.deleteUserFindings");
        expect(deletion).toContain("internal.source_control.gdpr.deleteUserQueueSkips");
    });
});

const seedGuides = async (userId: string, count: number): Promise<void> => {
    await harness.run(async (ctx: any) => {
        for (let index = 0; index < count; index += 1) {
            await ctx.db.insert("pullRequestGuides", {
                createdAt: 1,
                generatedAt: 1,
                headSha: "a".repeat(40),
                hostOrigin: "https://github.com",
                instructions: "Look at errors",
                leftOut: 0,
                number: index + 1,
                proposals: [],
                repository: "o/r",
                source: "cloud",
                status: "ready",
                stops: [],
                summary: "Adds a thing.",
                updatedAt: 1,
                userId,
            });
        }
    });
};

const guidesFor = async (userId: string): Promise<number> =>
    await harness.run(async (ctx: any) => {
        const found: { userId: string }[] = await ctx.db.query("pullRequestGuides").collect();

        return found.filter((row) => row.userId === userId).length;
    });

describe("guides in GDPR flows", () => {
    it("deletes every guide of the user and nobody else's, past one batch", async () => {
        await seedGuides(A, MANY);
        await seedGuides(B, 1);

        let rounds = 0;

        for (; rounds < 100; rounds += 1) {
            const { hasMore } = await harness.run(async (ctx: any) => await ctx.runMutation(deleteUserGuides, { userId: A }));

            if (!hasMore) {
                break;
            }
        }

        expect(rounds).toBeGreaterThan(0);
        expect(await guidesFor(A)).toBe(0);
        expect(await guidesFor(B)).toBe(1);
    });

    it("exports every guide of the user page by page, and nobody else's", async () => {
        await seedGuides(A, 7);
        await seedGuides(B, 1);

        let pages = 0;
        const { guides } = await collectAllGuides(async (cursor) => {
            pages += 1;

            return await harness.run(async (ctx: any) => await ctx.runQuery(collectGuidesForExport, { cursor, userId: A }));
        });

        expect(pages).toBeGreaterThan(1);
        expect(guides).toHaveLength(7);
        expect(JSON.stringify(guides)).not.toContain(B);
    });
});

describe("pull request / thread links in GDPR flows", () => {
    const link = async (userId: string, count: number): Promise<void> => {
        await harness.run(async (ctx: any) => {
            const threadId = await ctx.db.insert("threads", { createdBy: userId, mode: "text", status: "active", title: "mine", updatedAt: 1, userId });

            for (let index = 0; index < count; index += 1) {
                await ctx.db.insert("pullRequestThreads", {
                    createdAt: 1,
                    kind: "opened",
                    number: index + 1,
                    repository: "o/r",
                    threadId,
                    title: "mine",
                    url: `https://github.com/o/r/pull/${String(index + 1)}`,
                    userId,
                });
            }
        });
    };
    const count = async (userId: string): Promise<number> =>
        await harness.run(
            async (ctx: any) => (await ctx.db.query("pullRequestThreads").collect()).filter((row: { userId: string }) => row.userId === userId).length,
        );

    it("exports the user's own links across pages, with the stored title", async () => {
        await link(A, MANY);
        await link(B, 3);

        const { links } = await collectAllPullRequestThreads(
            async (cursor) =>
                await harness.run(async (ctx: any) => await ctx.runQuery(collectPullRequestThreadsForExport as never, { cursor, userId: A } as never)),
        );

        expect(links).toHaveLength(MANY);
        expect(links[0]).toMatchObject({ kind: "opened", repository: "o/r", title: "mine" });
    });

    it("exports each link's stored pull-request state, when it was read, and what a snooze saw of it, without the poller's own marks", async () => {
        await harness.run(async (ctx: any) => {
            const threadId = await ctx.db.insert("threads", { createdBy: A, mode: "text", status: "active", title: "mine", updatedAt: 1, userId: A });

            await ctx.db.insert("pullRequestThreads", {
                createdAt: 1,
                kind: "opened",
                number: 1,
                repository: "o/r",
                snooze: { headSha: "sha-1", lease: "lease-1", nextReadAt: 9, readAt: 8, since: 7 },
                snoozeActive: true,
                state: "closed",
                stateCheckedAt: 500,
                threadId,
                title: "mine",
                url: "https://github.com/o/r/pull/1",
                userId: A,
            });
        });

        const { links } = await harness.run(async (ctx: any) => await ctx.runQuery(collectPullRequestThreadsForExport as never, { userId: A } as never));

        expect(links).toStrictEqual([expect.objectContaining({ snooze: { headSha: "sha-1", since: 7 }, state: "closed", stateCheckedAt: 500 })]);
    });

    it("exports a recorded watch read failure", async () => {
        const failure = { at: 9, attempts: 3, status: "rate_limited" };

        await harness.run(async (ctx: any) => {
            const threadId = await ctx.db.insert("threads", { createdBy: A, mode: "text", status: "active", title: "mine", updatedAt: 1, userId: A });

            await ctx.db.insert("pullRequestThreads", {
                createdAt: 1,
                kind: "linked",
                number: 1,
                repository: "o/r",
                threadId,
                title: "mine",
                url: "https://github.com/o/r/pull/1",
                userId: A,
                watchReadFailure: failure,
            });
        });

        const { links } = await harness.run(async (ctx: any) => await ctx.runQuery(collectPullRequestThreadsForExport as never, { userId: A } as never));

        expect(links).toStrictEqual([expect.objectContaining({ watchReadFailure: failure })]);
    });

    it("exports a recorded wake failure", async () => {
        const failure = { at: 9, attempts: 2, kind: "retryable", retryAt: 99 };

        await harness.run(async (ctx: any) => {
            const threadId = await ctx.db.insert("threads", { createdBy: A, mode: "text", status: "active", title: "mine", updatedAt: 1, userId: A });

            await ctx.db.insert("pullRequestThreads", {
                createdAt: 1,
                kind: "linked",
                number: 1,
                repository: "o/r",
                threadId,
                title: "mine",
                url: "https://github.com/o/r/pull/1",
                userId: A,
                watchWakeFailure: failure,
            });
        });

        const { links } = await harness.run(async (ctx: any) => await ctx.runQuery(collectPullRequestThreadsForExport as never, { userId: A } as never));

        expect(links).toStrictEqual([expect.objectContaining({ watchWakeFailure: failure })]);
    });

    it("erases them in batches, only the user's own", async () => {
        await link(A, MANY);
        await link(B, 3);

        const run = async () => await harness.run(async (ctx: any) => await ctx.runMutation(deleteUserPullRequestThreads as never, { userId: A } as never));

        expect(await run()).toEqual({ hasMore: true });
        expect(await run()).toEqual({ hasMore: false });
        expect(await count(A)).toBe(0);
        expect(await count(B)).toBe(3);
    });

    it("erases the owner's scan position with their last batch of links", async () => {
        await link(A, 3);
        await link(B, 1);
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("pullRequestStateScans", { cursor: "scan-a", userId: A });
            await ctx.db.insert("pullRequestStateScans", { cursor: "scan-b", userId: B });
        });

        const run = async () => await harness.run(async (ctx: any) => await ctx.runMutation(deleteUserPullRequestThreads as never, { userId: A } as never));
        const scansOf = async (userId: string): Promise<number> =>
            await harness.run(
                async (ctx: any) => (await ctx.db.query("pullRequestStateScans").collect()).filter((row: { userId: string }) => row.userId === userId).length,
            );

        expect(await run()).toEqual({ hasMore: false });
        expect(await scansOf(A)).toBe(0);
        expect(await scansOf(B)).toBe(1);
    });

    it("is wired into both workflows under explicit ids", () => {
        const workflow = (name: string): string => readFileSync(join(import.meta.dirname, "../gdpr/workflows", name), "utf8");
        const exportSource = workflow("export-workflow.ts");
        const deletionSource = workflow("deletion-workflow.ts");
        // Each step is keyed by `stepDedupId(scope, "<name>", …)`: the instance scope plus a literal step name, stable across retries.
        const dedupNames = (source: string): string[] => [...source.matchAll(/dedupId: stepDedupId\(scope, "([^"]+)"/gu)].map((match) => match[1] as string);

        const exported = dedupNames(exportSource);
        const deleted = dedupNames(deletionSource);

        expect(exported).toEqual(expect.arrayContaining(["collect-pull-request-guides", "collect-pull-request-threads", "collect-watched-repositories"]));
        expect(deleted).toEqual(expect.arrayContaining(["delete-pull-request-guides", "delete-pull-request-threads", "delete-watched-repositories"]));
        expect(exported).toContain("store-thread-issue-links");
        expect(deleted).toContain("delete-thread-issue-links");
        expect(new Set(exported).size).toBe(exported.length);
        expect(new Set(deleted).size).toBe(deleted.length);
        expect(exportSource).toMatch(EXPORT_THREADS_ARGS);
    });

    it("exports a link's status-read time when it has one", async () => {
        await harness.run(async (ctx: any) => {
            const threadId = await ctx.db.insert("threads", {
                createdBy: "user-c",
                mode: "text",
                status: "active",
                title: "read",
                updatedAt: 1,
                userId: "user-c",
            });

            await ctx.db.insert("pullRequestThreads", {
                createdAt: 1,
                kind: "opened",
                number: 1,
                repository: "o/r",
                statusReadAt: 42,
                threadId,
                title: "read",
                url: "https://github.com/o/r/pull/1",
                userId: "user-c",
            });
        });

        const { links } = await collectAllPullRequestThreads(
            async (cursor) =>
                await harness.run(async (ctx: any) => await ctx.runQuery(collectPullRequestThreadsForExport as never, { cursor, userId: "user-c" } as never)),
        );

        expect(links).toMatchObject([{ statusReadAt: 42 }]);
    });
});

describe("issue links in GDPR flows", () => {
    it("exports every page of the user's links and erases them, nobody else's", async () => {
        await harness.run(async (ctx: any) => {
            for (const [userId, count] of [
                [A, MANY],
                [B, 1],
            ] as const) {
                const threadId = await ctx.db.insert("threads", { mode: "text", status: "active", title: "t", userId });

                for (let index = 0; index < count; index += 1) {
                    await ctx.db.insert("threadIssueLinks", {
                        createdAt: 1,
                        createdBy: "owner",
                        hostOrigin: "https://github.com",
                        key: `o/r#${String(index + 1)}`,
                        number: index + 1,
                        threadId,
                        tracker: "github",
                        url: `https://github.com/o/r/issues/${String(index + 1)}`,
                        userId,
                    });
                }
            }
        });

        const key = issueLinksExportKey(browserExportPrefix(A, "run"));
        const objects = new Map<string, string>();
        const store = async (at: string) =>
            await (storeIssueLinksExport as unknown as { handler: (ctx: unknown, args: unknown) => Promise<unknown> }).handler(
                {
                    runQuery: async (_reference: unknown, args: object) =>
                        "runKey" in args ? false : await harness.run(async (ctx: any) => await ctx.runQuery(listIssueLinksForExport as never, args as never)),
                    storage: { store: async (name: string, blob: Blob) => objects.set(name, await blob.text()) },
                },
                { key: at, runKey: "run", userId: A },
            );

        await expect(store(issueLinksExportKey(browserExportPrefix(B, "run")))).rejects.toThrow("own export prefix");
        await expect(store(key)).resolves.toStrictEqual({ stored: true });

        const links = JSON.parse(objects.get(key) ?? "[]") as unknown[];

        const run = async () => await harness.run(async (ctx: any) => await ctx.runMutation(deleteUserIssueLinks as never, { userId: A } as never));

        expect(links).toHaveLength(MANY);
        expect(await run()).toEqual({ hasMore: true });
        expect(await run()).toEqual({ hasMore: false });
        expect(await harness.run(async (ctx: any) => await ctx.db.query("threadIssueLinks").collect())).toMatchObject([{ userId: B }]);
    });
});
