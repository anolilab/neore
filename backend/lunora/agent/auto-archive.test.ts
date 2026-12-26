/**
 * `archiveIfStillIdle` must see a live run however many finished streams the
 * thread has: the live one is inserted last, past any sample of the first 50.
 */
import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { pendingApprovalCutoff } from "../chat/lib/tool-approval-cleanup";
import { MAX_LENGTH } from "../lib/validators";
import { archiveClosedLinkChat, archiveIfStillIdle, autoArchiveContinue } from "./auto-archive";

type Harness = ReturnType<typeof lunoraTest>;

const OWNER = "user-owner";
const CUTOFF = 10_000;
const FINISHED_STREAMS = 60;

let harness: Harness;

beforeEach(() => {
    harness = lunoraTest(schema as never);
});

afterEach(() => {
    harness.close();
});

const finishedStreams = (count: number): string[] => {
    const statuses: string[] = [];

    for (let index = 0; index < count; index += 1) {
        statuses.push("done");
    }

    return statuses;
};

const archiveAfter = (statuses: string[]) =>
    harness.run(async (ctx: any) => {
        const threadId = await ctx.db.insert("threads", { mode: "text", model: "gpt-4o", status: "active", title: "Old", updatedAt: 1, userId: OWNER });

        for (const status of statuses) {
            await ctx.db.insert("persistentStreams", {
                expiresAt: CUTOFF * 10,
                messageId: "m-1",
                status,
                streamingConfig: { contentType: "text", model: "gpt-4o" },
                threadId,
                userId: OWNER,
            });
        }

        return await ctx.runMutation(archiveIfStillIdle, { cutoff: CUTOFF, threadId });
    });

describe("archiveIfStillIdle and live streams", () => {
    it("archives a thread whose streams all finished", async () => {
        expect(await archiveAfter(finishedStreams(FINISHED_STREAMS))).toBe(true);
    });

    it("keeps a thread whose one live stream sits behind more than 50 finished ones", async () => {
        const statuses = [...finishedStreams(FINISHED_STREAMS), "streaming"];

        expect(await archiveAfter(statuses)).toBe(false);
    });

    it("keeps a thread with a pending stream behind finished ones", async () => {
        const statuses = [...finishedStreams(FINISHED_STREAMS), "pending"];

        expect(await archiveAfter(statuses)).toBe(false);
    });
});

describe("archiveIfStillIdle and requests waiting on the owner", () => {
    const archiveWithApproval = (status: "approved" | "pending", createdAt = Date.now()) =>
        harness.run(async (ctx: any) => {
            const threadId = await ctx.db.insert("threads", { mode: "text", model: "gpt-4o", status: "active", title: "Old", updatedAt: 1, userId: OWNER });

            await ctx.db.insert("toolApprovalRuns", {
                approvalId: "approval-1",
                config: {
                    autoMediaEnrichment: false,
                    mcpServerNames: [],
                    model: "test-model",
                    researchDepth: "balanced",
                    searchMode: "chat",
                    shouldAutoContinue: false,
                    toolNames: [],
                },
                createdAt,
                status,
                threadId,
                userId: OWNER,
            });

            return await ctx.runMutation(archiveIfStillIdle, { cutoff: CUTOFF, threadId });
        });

    it("keeps a thread with a pending approval, question or secret card", async () => {
        expect(await archiveWithApproval("pending")).toBe(false);
    });

    it("archives a thread whose request expired unanswered", async () => {
        expect(await archiveWithApproval("pending", 1)).toBe(true);
    });

    it("keeps a thread whose request is created exactly at the cutoff, and archives one a millisecond older", async () => {
        const now = Date.now();
        const nowSpy = vi.spyOn(Date, "now").mockReturnValue(now);

        try {
            expect(await archiveWithApproval("pending", pendingApprovalCutoff(now))).toBe(false);
            expect(await archiveWithApproval("pending", pendingApprovalCutoff(now) - 1)).toBe(true);
        } finally {
            nowSpy.mockRestore();
        }
    });

    it("keeps a thread whose live request sits behind many expired ones", async () => {
        const kept = await harness.run(async (ctx: any) => {
            const threadId = await ctx.db.insert("threads", { mode: "text", model: "gpt-4o", status: "active", title: "Old", updatedAt: 1, userId: OWNER });
            const config = {
                autoMediaEnrichment: false,
                mcpServerNames: [],
                model: "m",
                researchDepth: "balanced",
                searchMode: "chat",
                shouldAutoContinue: false,
                toolNames: [],
            };

            for (let index = 0; index < 30; index += 1) {
                await ctx.db.insert("toolApprovalRuns", {
                    approvalId: `old-${index}`,
                    config,
                    createdAt: 1 + index,
                    status: "pending",
                    threadId,
                    userId: OWNER,
                });
            }

            await ctx.db.insert("toolApprovalRuns", { approvalId: "live", config, createdAt: Date.now(), status: "pending", threadId, userId: OWNER });

            return await ctx.runMutation(archiveIfStillIdle, { cutoff: CUTOFF, threadId });
        });

        expect(kept).toBe(false);
    });

    it("archives a thread whose request was answered", async () => {
        expect(await archiveWithApproval("approved")).toBe(true);
    });
});

describe("autoArchiveContinue cursor", () => {
    it("refuses a cursor longer than the cursor bound", async () => {
        await expect(
            harness.run(async (ctx: any) => await ctx.runMutation(autoArchiveContinue, { cursor: "c".repeat(MAX_LENGTH.cursor + 1) })),
        ).rejects.toMatchObject({ code: "VALIDATION_ERROR", message: expect.stringContaining("args.cursor") });
    });

    it("issues pagination cursors well under the bound", async () => {
        const cursor = await harness.run(async (ctx: any) => {
            for (let index = 0; index < 2; index += 1) {
                await ctx.db.insert("threads", { mode: "text", model: "gpt-4o", status: "active", title: "Old", updatedAt: index + 1, userId: OWNER });
            }

            const { continueCursor } = await ctx.db
                .query("threads")
                .withIndex("by_user_and_updatedAt", (q: any) => q.eq("userId", OWNER).lt("updatedAt", CUTOFF))
                .order("desc")
                .paginate({ cursor: null, numItems: 1 });

            return continueCursor as string;
        });

        expect(cursor.length).toBeLessThan(MAX_LENGTH.cursor);
    });
});

describe("archiveIfStillIdle and live guest links", () => {
    const archiveWithGuestLink = (expiresAt: number) =>
        harness.run(async (ctx: any) => {
            const threadId = await ctx.db.insert("threads", { mode: "text", model: "gpt-4o", status: "active", title: "Old", updatedAt: 1, userId: OWNER });

            // Older lapsed links first: they must not hide the one that counts.
            for (let index = 0; index < 10; index += 1) {
                await ctx.db.insert("threadGuestLinks", { createdAt: 0, expiresAt: 1, linkHash: `hash-lapsed-${index}`, threadId, userId: OWNER });
            }

            await ctx.db.insert("threadGuestLinks", { createdAt: 0, expiresAt, linkHash: "hash-live", threadId, userId: OWNER });

            return await ctx.runMutation(archiveIfStillIdle, { cutoff: CUTOFF, threadId });
        });

    it("keeps an idle thread whose guest link is still live, so its held notes are not deleted", async () => {
        // Live whatever the clock reads: no wall-clock margin to run out.
        expect(await archiveWithGuestLink(Number.MAX_SAFE_INTEGER)).toBe(false);
    });

    it("archives an idle thread whose guest link has lapsed", async () => {
        expect(await archiveWithGuestLink(1)).toBe(true);
    });
});

describe("archiveClosedLinkChat reads the owner's setting when it runs", () => {
    const DAY = 86_400_000;

    /** An idle thread last updated `updatedAt`, and the owner's auto-archive threshold in days (absent = off). */
    const runClosedLinkChat = (days: number | undefined, updatedAt: number) =>
        harness.run(async (ctx: any) => {
            const threadId = await ctx.db.insert("threads", { mode: "text", model: "gpt-4o", status: "active", title: "Old", updatedAt, userId: OWNER });

            if (days !== undefined) {
                await ctx.db.insert("userSettings", { autoArchiveAfterDays: days, userId: OWNER });
            }

            return await ctx.runMutation(archiveClosedLinkChat, { threadId });
        });

    it("archives an idle chat whose link closed, while auto-archive is on", async () => {
        expect(await runClosedLinkChat(30, 1)).toBe(true);
    });

    it("keeps the chat when auto-archive was turned off after the job was scheduled", async () => {
        expect(await runClosedLinkChat(undefined, 1)).toBe(false);
    });

    it("keeps the chat when the threshold was raised after the job was scheduled", async () => {
        // Idle for 20 days: due under the 10-day threshold the job was scheduled with, not under the 30-day one it runs with.
        expect(await runClosedLinkChat(30, Date.now() - 20 * DAY)).toBe(false);
    });
});

describe("archiveIfStillIdle and linked pull requests", () => {
    type PullState = "open" | "closed" | "merged";

    /** An idle thread, with a pull request link in `state` (absent = the refresh has not read it yet), and the setting as given (absent = never set). */
    const archiveWithPullRequest = (options: { keepAfterMerge?: boolean; keepSetting?: boolean; link: boolean; state?: PullState }) =>
        harness.run(async (ctx: any) => {
            const threadId = await ctx.db.insert("threads", {
                ...(options.keepAfterMerge && { keepAfterMerge: { by: "agent", keep: true } }),
                mode: "text",
                model: "gpt-4o",
                status: "active",
                title: "Old",
                updatedAt: 1,
                userId: OWNER,
            });

            if (options.keepSetting !== undefined) {
                await ctx.db.insert("userSettings", { keepOpenPullRequestChats: options.keepSetting, userId: OWNER });
            }

            if (options.link) {
                await ctx.db.insert("pullRequestThreads", {
                    createdAt: 0,
                    kind: "attached",
                    number: 7,
                    repository: "acme/app",
                    threadId,
                    title: "Add the thing",
                    url: "https://example.test/acme/app/pull/7",
                    userId: OWNER,
                    ...(options.state !== undefined && { state: options.state }),
                });
            }

            return await ctx.runMutation(archiveIfStillIdle, { cutoff: CUTOFF, threadId });
        });

    it("keeps an idle chat with an open pull request when the setting is on", async () => {
        expect(await archiveWithPullRequest({ keepSetting: true, link: true, state: "open" })).toBe(false);
    });

    it("keeps an idle chat with an open pull request when the setting was never set (on by default)", async () => {
        expect(await archiveWithPullRequest({ link: true, state: "open" })).toBe(false);
    });

    it("archives an idle chat with an open pull request when the setting is off", async () => {
        expect(await archiveWithPullRequest({ keepSetting: false, link: true, state: "open" })).toBe(true);
    });

    it("archives an idle chat with no pull request, with the setting on or off", async () => {
        expect(await archiveWithPullRequest({ keepSetting: true, link: false })).toBe(true);
        expect(await archiveWithPullRequest({ keepSetting: false, link: false })).toBe(true);
    });

    it("archives an idle chat whose pull request is closed or merged", async () => {
        expect(await archiveWithPullRequest({ link: true, state: "closed" })).toBe(true);
        expect(await archiveWithPullRequest({ link: true, state: "merged" })).toBe(true);
        // The mark that keeps a chat past its merge says nothing about a chat gone idle.
        expect(await archiveWithPullRequest({ keepAfterMerge: true, link: true, state: "merged" })).toBe(true);
    });

    it("keeps an idle chat whose pull request state the refresh has not read yet", async () => {
        expect(await archiveWithPullRequest({ link: true })).toBe(false);
    });

    it("archives an idle chat whose exactly 100 linked pull requests are all closed", async () => {
        const archived = await harness.run(async (ctx: any) => {
            const threadId = await ctx.db.insert("threads", { mode: "text", model: "gpt-4o", status: "active", title: "Old", updatedAt: 1, userId: OWNER });

            for (let index = 0; index < 100; index += 1) {
                await ctx.db.insert("pullRequestThreads", {
                    createdAt: 0,
                    kind: "opened",
                    number: index + 1,
                    repository: "acme/app",
                    state: "closed",
                    threadId,
                    title: "Done",
                    url: `https://example.test/acme/app/pull/${index + 1}`,
                    userId: OWNER,
                });
            }

            return await ctx.runMutation(archiveIfStillIdle, { cutoff: CUTOFF, threadId });
        });

        expect(archived).toBe(true);
    });
});
