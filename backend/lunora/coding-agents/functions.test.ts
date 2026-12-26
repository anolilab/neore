import { lunoraTest } from "@lunora/testing";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import schema from "../schema";
import { ACCOUNT_CLOSED_MESSAGE } from "../tasks/account";
import {
    appendToLog,
    beginPullRequest,
    canOpenPullRequest,
    claimPoll,
    claimRun,
    commitAuthorFor,
    commitAuthorOf,
    completePullRequest,
    CODING_AGENT_MODEL_LIST_MESSAGE,
    createRun,
    expirePullRequest,
    isPullRequestStale,
    claimKeyHandover,
    markKeySending,
    recordPoll,
    settleKeyHandover,
    setCodingAgentCommitIdentity,
    approveRepoSetup,
    listSetupApprovals,
    publishSetupApprovalAudit,
    revokeRepoSetup,
    getRun as getRunView,
    getSetupApprovals,
    MAX_SETUP_APPROVALS,
    setPullRequestSandbox,
    setupFixStep,
    startSetupFix,
} from "./functions";
import { PR_BUDGET_MS } from "./runner";

// The session comes off the harness identity; the rate limiter is not under test.
const { sessionFrom, signIn } = vi.hoisted(() => {
    // How the request's own sign-in stands (`auth/lib/caller-session.ts`): a test sets it to act as an admin, an extension, or no session.
    const standing: { value: "extension" | "impersonated" | "own" | null } = { value: "own" };

    return {
        sessionFrom: async (context: { auth: { userId?: string | null } }) =>
            context.auth.userId ? { activeOrganization: null, id: context.auth.userId, isAdmin: false, userId: context.auth.userId } : null,
        signIn: standing,
    };
});

vi.mock("../auth/lib/caller-session", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("../auth/lib/caller-session")>()), callerSignInStanding: async () => signIn.value };
});

vi.mock("../lib/crpc-auth-helpers", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/crpc-auth-helpers")>()),
        getSessionUser: sessionFrom,
        getSessionUserForQuery: sessionFrom,
        getSessionUserForQueryLite: sessionFrom,
    };
});

// A test can make the preference write fail after it succeeded, to see what a rolled-back approval leaves behind.
const { failAfterSave } = vi.hoisted(() => {
    return { failAfterSave: { on: false } };
});

vi.mock("../auth/lib/preference-writes", async (importOriginal) => {
    const original = await importOriginal<typeof import("../auth/lib/preference-writes")>();

    return {
        ...original,
        saveAiUserPreferences: async (...args: Parameters<typeof original.saveAiUserPreferences>) => {
            await original.saveAiUserPreferences(...args);

            if (failAfterSave.on) {
                throw new Error("the transaction fails after the write");
            }
        },
    };
});

vi.mock("../lib/rate-limiter", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("../lib/rate-limiter")>()),
        rateLimitGuard: async () => undefined,
    };
});

describe("appendToLog", () => {
    it("appends while under the cap", () => {
        expect(appendToLog("a\n", "b\n")).toBe("a\nb\n");
    });

    it("keeps the tail, cut at a line boundary, with a marker", () => {
        const line = `${"x".repeat(99)}\n`;
        const log = appendToLog("", line.repeat(2000));

        expect(log.length).toBeLessThanOrEqual(96 * 1024);
        expect(log.startsWith("… (earlier output truncated)\n")).toBe(true);
        expect(log.slice("… (earlier output truncated)\n".length).startsWith("x".repeat(99))).toBe(true);
        expect(log.endsWith(line)).toBe(true);
    });
});

describe("canOpenPullRequest", () => {
    const run = { diff: "diff --git", diffTruncated: false, prUrl: undefined, status: "succeeded" as const };

    it("offers a PR for a finished run with a complete diff", () => {
        expect(canOpenPullRequest(run)).toBe(true);
    });

    it.each([
        ["still running", { status: "running" as const }],
        ["no change", { diff: "" }],
        ["truncated diff", { diffTruncated: true }],
        ["already opened", { prUrl: "https://github.com/a/b/pull/1" }],
    ])("not when %s", (_label, patch) => {
        expect(canOpenPullRequest({ ...run, ...patch })).toBe(false);
    });
});

const REAP_AFTER_MS = PR_BUDGET_MS + 3 * 60 * 1000;
const USER = "user-a";

describe("pull request reaper", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    const insertRun = async (overrides: Record<string, unknown> = {}): Promise<string> =>
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("codingAgentRuns", {
                    agent: "claude_code",
                    baseBranch: "main",
                    createdAt: 1,
                    diff: "diff --git a/x b/x",
                    log: "",
                    openPr: false,
                    prompt: "Fix it",
                    repoUrl: "https://github.com/a/b.git",
                    status: "succeeded",
                    updatedAt: 1,
                    userId: USER,
                    ...overrides,
                }),
        );

    const getRun = async (id: string): Promise<any> => await harness.run(async (ctx: any) => await ctx.db.get("codingAgentRuns", id));

    const mutate = async (reference: unknown, args: Record<string, unknown>): Promise<any> =>
        await harness.run(async (ctx: any) => await ctx.runMutation(reference, args));

    it.each([
        ["https://github.com/a/b.git", true],
        ["https://git.example.com/a/b.git", true],
        // Nobody connected this one, and only its owner's connections count.
        ["https://git.example.org/a/b.git", false],
        ["https://git.example.net/a/b.git", false],
    ])("offers a pull request for %s: %s", async (repoUrl, offered) => {
        await harness.run(async (ctx: any) => {
            const server = { basePath: "", createdAt: 1, encryptedToken: "x", expiresAt: null, kind: "gitlab", login: "ada", updatedAt: 1 };

            await ctx.db.insert("sourceControlConnections", { ...server, origin: "https://git.example.com", userId: USER });
            await ctx.db.insert("sourceControlConnections", { ...server, origin: "https://git.example.net", userId: "user-b" });
        });

        const runId = await insertRun({ repoUrl });

        await expect(harness.withIdentity({ userId: USER } as never).query(getRunView as never, { runId } as never)).resolves.toMatchObject({
            canOpenPr: offered,
        });
    });

    it("fails a stuck pending PR, names its branch and frees the run for a retry", async () => {
        const runId = await insertRun({ prFollowUp: true, prSandboxId: "sbx-1", prStartedAt: 100, prStatus: "pending" });

        expect(await mutate(expirePullRequest, { runId, startedAt: 100 })).toStrictEqual({ followUp: true, sandboxId: "sbx-1" });

        const run = await getRun(runId);

        expect(run.prStatus).toBe("failed");
        expect("prStartedAt" in run).toBe(false);
        expect("prSandboxId" in run).toBe(false);
        expect(run.log).toContain("Could not open the pull request: timed out.");
        expect(run.log).toContain("neore/agent-");
        expect(canOpenPullRequest(run)).toBe(true);
    });

    it("does nothing for a reaper scheduled for an older attempt", async () => {
        const runId = await insertRun({ prStartedAt: 200, prStatus: "pending" });

        expect(await mutate(expirePullRequest, { runId, startedAt: 100 })).toBeNull();
        expect(await getRun(runId)).toMatchObject({ prStartedAt: 200, prStatus: "pending" });
    });

    it("does not touch a finished PR", async () => {
        const opened = await insertRun({ prUrl: "https://github.com/a/b/pull/1" });
        const failed = await insertRun({ log: "earlier\n", prStatus: "failed" });

        expect(await mutate(expirePullRequest, { runId: opened, startedAt: 100 })).toBeNull();
        expect(await mutate(expirePullRequest, { runId: failed, startedAt: 100 })).toBeNull();
        expect(await getRun(opened)).toMatchObject({ prUrl: "https://github.com/a/b/pull/1" });
        expect(await getRun(failed)).toMatchObject({ log: "earlier\n", prStatus: "failed" });
    });

    it("does not touch a PR that completed after the reaper was scheduled", async () => {
        const runId = await insertRun({ prStartedAt: 100, prStatus: "pending" });

        await mutate(completePullRequest, { log: "Opened\n", prUrl: "https://github.com/a/b/pull/2", runId, startedAt: 100 });

        expect(await mutate(expirePullRequest, { runId, startedAt: 100 })).toBeNull();
        expect(await getRun(runId)).toMatchObject({ prUrl: "https://github.com/a/b/pull/2" });
    });

    it("completes the current attempt normally", async () => {
        const runId = await insertRun({ prFollowUp: true, prSandboxId: "sbx-1", prStartedAt: 100, prStatus: "pending" });

        expect(await mutate(completePullRequest, { log: "Opened\n", prUrl: "https://github.com/a/b/pull/3", runId, startedAt: 100 })).toStrictEqual({
            followUp: true,
        });

        const run = await getRun(runId);

        expect(run.prUrl).toBe("https://github.com/a/b/pull/3");
        expect("prStatus" in run).toBe(false);
        expect("prSandboxId" in run).toBe(false);
    });

    describe("a retry after an earlier attempt", () => {
        // Attempt 100 was reclaimed by attempt 200, which already holds its own sandbox.
        const retry = async (): Promise<string> => await insertRun({ prFollowUp: true, prSandboxId: "sbx-new", prStartedAt: 200, prStatus: "pending" });

        it("hands the attempt its identifier when it claims", async () => {
            const runId = await insertRun();
            const claim = await mutate(beginPullRequest, { followUp: false, runId, userId: USER });

            const run = await getRun(runId);

            expect(claim.startedAt).toBe(run.prStartedAt);
        });

        it("ignores a late start action attaching its sandbox", async () => {
            const runId = await retry();

            expect(await mutate(setPullRequestSandbox, { runId, sandboxId: "sbx-old", startedAt: 100 })).toBe(false);
            expect(await getRun(runId)).toMatchObject({ prSandboxId: "sbx-new", prStartedAt: 200 });
        });

        it("attaches the sandbox of the current attempt", async () => {
            const runId = await insertRun({ prStartedAt: 200, prStatus: "pending" });

            expect(await mutate(setPullRequestSandbox, { runId, sandboxId: "sbx-new", startedAt: 200 })).toBe(true);
            expect(await getRun(runId)).toMatchObject({ prSandboxId: "sbx-new" });
        });

        it("does not attach a sandbox once the attempt has ended", async () => {
            const runId = await insertRun({ prStatus: "failed" });

            expect(await mutate(setPullRequestSandbox, { runId, sandboxId: "sbx-old", startedAt: 100 })).toBe(false);
            expect("prSandboxId" in (await getRun(runId))).toBe(false);
        });

        it("ignores a late poll completing the retry with a failure or a URL", async () => {
            const runId = await retry();

            expect(await mutate(completePullRequest, { log: "timed out\n", runId, startedAt: 100 })).toStrictEqual({ followUp: false });
            expect(await mutate(completePullRequest, { log: "Opened\n", prUrl: "https://github.com/a/b/pull/9", runId, startedAt: 100 })).toStrictEqual({
                followUp: false,
            });
            expect(await getRun(runId)).toMatchObject({ prSandboxId: "sbx-new", prStartedAt: 200, prStatus: "pending" });
            expect("prUrl" in (await getRun(runId))).toBe(false);
        });

        it("lets only the current attempt's poll claim a sequence number", async () => {
            const runId = await retry();

            expect(await mutate(claimPoll, { prStartedAt: 100, runId, seq: 0 })).toBe(false);
            const unclaimed = await getRun(runId);

            expect(unclaimed.pollSeq).toBeUndefined();
            expect(await mutate(claimPoll, { prStartedAt: 200, runId, seq: 0 })).toBe(true);
            const claimed = await getRun(runId);

            expect(claimed.pollSeq).toBe(1);
        });
    });

    it("schedules the reaper when it claims the PR", async () => {
        const runId = await insertRun();

        expect(await mutate(beginPullRequest, { followUp: false, runId, userId: USER })).toMatchObject({ baseBranch: "main" });
        expect(await getRun(runId)).toMatchObject({ prStatus: "pending" });
        expect(harness.scheduler.list()).toHaveLength(1);
    });

    it("refuses a fresh pending claim but takes over a stale one", async () => {
        const fresh = await insertRun({ prStartedAt: Date.now(), prStatus: "pending" });
        const stale = await insertRun({ prSandboxId: "sbx-old", prStartedAt: Date.now() - REAP_AFTER_MS - 1000, prStatus: "pending" });

        expect(await mutate(beginPullRequest, { followUp: false, runId: fresh, userId: USER })).toStrictEqual({
            error: "A pull request for this run is already being opened.",
        });
        expect(await mutate(beginPullRequest, { followUp: false, runId: stale, userId: USER })).toMatchObject({ baseBranch: "main" });
        // The reclaimed attempt's sandbox is killed by a job scheduled in the claim's own transaction.
        expect(JSON.stringify(harness.scheduler.list())).toContain("sbx-old");
        expect(harness.scheduler.list()).toHaveLength(2);

        const run = await getRun(stale);

        expect(run.prStatus).toBe("pending");
        expect("prSandboxId" in run).toBe(false);
        expect(run.prStartedAt).toBeGreaterThan(Date.now() - 60_000);
    });
});

describe("isPullRequestStale", () => {
    it("is stale only when pending past the budget plus grace", () => {
        expect(isPullRequestStale({ prStartedAt: 0, prStatus: "pending", updatedAt: 0 }, REAP_AFTER_MS)).toBe(false);
        expect(isPullRequestStale({ prStartedAt: 0, prStatus: "pending", updatedAt: 0 }, REAP_AFTER_MS + 1)).toBe(true);
        expect(isPullRequestStale({ prStartedAt: 0, prStatus: "failed", updatedAt: 0 }, REAP_AFTER_MS + 1)).toBe(false);
        expect(isPullRequestStale({ prStatus: "pending", updatedAt: 0 }, REAP_AFTER_MS + 1)).toBe(true);
    });
});

const TASK_LENGTH_ERROR = /^The task must be between 1 and/u;

describe("createRun admission", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    it("refuses a task that was only hidden characters, before any other check", async () => {
        const result = await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(createRun, {
                    agent: "claude_code",
                    openPr: false,
                    prompt: "\u{E0069}\u{E0067}\u{202E}",
                    repoUrl: "https://github.com/a/b.git",
                    userId: USER,
                }),
        );

        expect(result).toStrictEqual({ error: expect.stringMatching(TASK_LENGTH_ERROR) });
    });

    it("refuses a suspended account", async () => {
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert(
                    "user",
                    { _id: USER, banned: true, createdAt: 1, email: "a@example.com", emailVerified: true, name: "Ada", updatedAt: 1 },
                    { allowExplicitId: true },
                ),
        );

        const result = await harness.run(
            async (ctx: any) =>
                await ctx.runMutation(createRun, {
                    agent: "claude_code",
                    openPr: false,
                    prompt: "fix the failing test",
                    repoUrl: "https://github.com/a/b.git",
                    userId: USER,
                }),
        );

        expect(result).toStrictEqual({ error: ACCOUNT_CLOSED_MESSAGE });
    });
});

describe("createRun in a chat that was deleted", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    const startIn = async (shape: "deleting" | "gone" | "live") =>
        await harness.run(async (ctx: any) => {
            const userId = await ctx.db.insert("user", { createdAt: 1, email: "dana@example.com", emailVerified: true, name: "Dana Tester", updatedAt: 1 });
            const threadId = await ctx.db.insert("threads", { status: "active", title: "T", userId, ...(shape === "deleting" && { deletingAt: 1 }) });

            if (shape === "gone") {
                await ctx.db.delete("threads", threadId);
            }

            return await ctx.runMutation(createRun, {
                agent: "claude_code",
                openPr: false,
                prompt: "fix the failing test",
                repoUrl: "https://github.com/a/b.git",
                threadId,
                userId,
            });
        });

    it.each(["deleting", "gone"] as const)("starts no run in a chat that is %s", async (shape) => {
        expect(await startIn(shape)).toStrictEqual({ error: "This chat was deleted" });
    });

    it("still starts a run in a live chat", async () => {
        expect(await startIn("live")).not.toStrictEqual({ error: "This chat was deleted" });
    });

    it("starts no run for a task that was deleted, and still starts one for a task that is there", async () => {
        const [gone, live] = await harness.run(async (ctx: any) => {
            const userId = await ctx.db.insert("user", { createdAt: 1, email: "dana@example.com", emailVerified: true, name: "Dana Tester", updatedAt: 1 });
            const task = {
                attemptCount: 0,
                createdAt: 1,
                dependsOn: [],
                instructions: "Do it",
                maxRepairRounds: 1,
                recurring: false,
                status: "running",
                title: "T",
                updatedAt: 1,
                userId,
            };
            const goneTaskId = await ctx.db.insert("tasks", task);
            const liveTaskId = await ctx.db.insert("tasks", task);

            await ctx.db.delete("tasks", goneTaskId);

            const start = async (taskId: string) =>
                await ctx.runMutation(createRun, {
                    agent: "claude_code",
                    openPr: false,
                    prompt: "fix the failing test",
                    repoUrl: "https://github.com/a/b.git",
                    taskId,
                    userId,
                });

            return [await start(goneTaskId), await start(liveTaskId)];
        });

        expect(gone).toStrictEqual({ error: "This task was deleted" });
        expect(live).not.toStrictEqual({ error: "This task was deleted" });
    });
});

describe("createRun in an organization that lists its models", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    const start = async (document: string | null) =>
        await harness.run(async (ctx: any) => {
            const userId = await ctx.db.insert("user", { createdAt: 1, email: "dana@example.com", emailVerified: true, name: "Dana Tester", updatedAt: 1 });
            const threadId = await ctx.db.insert("threads", { organizationId: "org-1", status: "active", title: "T", userId });

            await ctx.db.insert("member", { createdAt: 0, organizationId: "org-1", role: "member", userId });

            if (document !== null) {
                await ctx.db.insert("organizationPolicies", { document, organizationId: "org-1", revision: 1, schemaVersion: 1, updatedAt: 1 });
            }

            return await ctx.runMutation(createRun, {
                agent: "claude_code",
                openPr: false,
                prompt: "fix the failing test",
                repoUrl: "https://github.com/a/b.git",
                threadId,
                userId,
            });
        });

    it("refuses a run while the policy lists the models, and when the policy cannot be read", async () => {
        expect(await start(JSON.stringify({ models: { allowed: ["openai/gpt-4.1-mini"] }, schemaVersion: 1 }))).toStrictEqual({
            error: CODING_AGENT_MODEL_LIST_MESSAGE,
        });
    });

    it("refuses a run while the policy lists providers", async () => {
        expect(await start(JSON.stringify({ providers: { allowed: ["openrouter"] }, schemaVersion: 1 }))).toStrictEqual({
            error: CODING_AGENT_MODEL_LIST_MESSAGE,
        });
    });

    it("refuses a run in an organization whose policy cannot be read", async () => {
        expect(await start("{ not json")).toStrictEqual({ error: CODING_AGENT_MODEL_LIST_MESSAGE });
    });

    it("does not refuse a run in an organization that lists no models", async () => {
        expect(await start(JSON.stringify({ schemaVersion: 1 }))).not.toStrictEqual({ error: CODING_AGENT_MODEL_LIST_MESSAGE });
    });
});

describe("commit identity", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    const as = (userId: string) => harness.withIdentity({ userId } as never);

    it("stores the choice for an account that is not being deleted", async () => {
        await expect(as(USER).mutation(setCodingAgentCommitIdentity as never, { identity: "user" } as never)).resolves.toBeNull();

        const prefs = await harness.run(async (ctx: any) => await ctx.db.query("aiUserPreferences").collect());

        expect(prefs).toHaveLength(1);
        expect(prefs[0].codingAgentCommitIdentity).toBe("user");
    });

    it("refuses to write a preference while the account is being deleted", async () => {
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("gdprRequests", {
                    requestedAt: 1,
                    requestType: "deletion",
                    status: "pending",
                    userEmail: "user-a@example.com",
                    userId: USER,
                }),
        );

        await expect(as(USER).mutation(setCodingAgentCommitIdentity as never, { identity: "user" } as never)).rejects.toThrow("This account is being deleted.");

        const prefs = await harness.run(async (ctx: any) => await ctx.db.query("aiUserPreferences").collect());

        expect(prefs).toHaveLength(0);
    });
});

describe("setup approval", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    const as = (userId: string) => harness.withIdentity({ userId } as never);
    const sha = "a".repeat(40);
    const approvals = async (userId: string, repoUrl: string) =>
        await harness.run(async (ctx: any) => await ctx.runQuery(getSetupApprovals, { repoUrl, userId }));

    it("approves a setup script for one repository, once, and only for the exact content", async () => {
        await as(USER).mutation(approveRepoSetup as never, { repoUrl: "Acme/App", setupSha: sha } as never);
        await as(USER).mutation(approveRepoSetup as never, { repoUrl: "https://github.com/Acme/App", setupSha: sha } as never);

        expect(await approvals(USER, "https://github.com/Acme/App")).toEqual([sha]);
        // Another repository, another script of the same repository, and another user all start unapproved.
        expect(await approvals(USER, "https://github.com/Acme/Other")).toEqual([]);

        await as(USER).mutation(approveRepoSetup as never, { repoUrl: "Acme/App", setupSha: "b".repeat(40) } as never);

        expect(await approvals(USER, "https://github.com/Acme/App")).toEqual([sha, "b".repeat(40)]);
        expect(await approvals("user-b", "https://github.com/Acme/App")).toEqual([]);
    });

    it("shows an unapproved setup on its run until it is approved, and only the owner's approval clears it", async () => {
        const runId = await harness.run(async (ctx: any) => {
            const id = await ctx.db.insert("codingAgentRuns", {
                agent: "claude_code",
                createdAt: 1,
                log: "",
                openPr: false,
                prompt: "p",
                repoUrl: "https://github.com/Acme/App",
                setupApprovalSha: sha,
                status: "succeeded",
                updatedAt: 1,
                userId: USER,
            });

            return id;
        });

        const view = async (userId: string) => await as(userId).query(getRunView as never, { runId } as never);

        expect(await view(USER)).toMatchObject({ setupApprovalNeeded: { repoUrl: "https://github.com/Acme/App", setupSha: sha } });

        // Another commit, another repository or another user is refused, and leaves the prompt as it was.
        await expect(as(USER).mutation(approveRepoSetup as never, { repoUrl: "Acme/App", runId, setupSha: "f".repeat(40) } as never)).rejects.toMatchObject({
            code: "BAD_REQUEST",
            message: "This run did not ask for that approval",
        });
        await expect(as(USER).mutation(approveRepoSetup as never, { repoUrl: "Acme/Other", runId, setupSha: sha } as never)).rejects.toMatchObject({
            code: "BAD_REQUEST",
            message: "This run did not ask for that approval",
        });
        await expect(as("user-b").mutation(approveRepoSetup as never, { repoUrl: "Acme/App", runId, setupSha: sha } as never)).rejects.toMatchObject({
            code: "NOT_FOUND",
            message: "Run not found",
        });
        expect(await approvals(USER, "https://github.com/Acme/Other")).toEqual([]);

        expect(await view(USER)).toMatchObject({ setupApprovalNeeded: { setupSha: sha } });

        await as(USER).mutation(approveRepoSetup as never, { repoUrl: "Acme/App", runId, setupSha: sha } as never);

        expect(await view(USER)).toMatchObject({ setupApprovalNeeded: null });
    });

    const claim = async (runId: unknown, setupApprovalSha?: string) =>
        await harness.run(async (ctx: any) => await ctx.runMutation(claimKeyHandover, { runId, ...(setupApprovalSha !== undefined && { setupApprovalSha }) }));
    const stored = async (runId: unknown): Promise<any> => await harness.run(async (ctx: any) => await ctx.db.get("codingAgentRuns", runId));
    // The offer a call is made for defaults to the run's current one, as a poll that holds it would.
    const settle = async (runId: unknown, delivered: boolean, offer?: number) => {
        const record = await stored(runId);
        const current = offer ?? record.keyOfferGeneration;

        return await harness.run(async (ctx: any) => await ctx.runMutation(settleKeyHandover, { delivered, offer: current, runId }));
    };
    const sending = async (runId: unknown, offer?: number) => {
        const record = await stored(runId);
        const current = offer ?? record.keyOfferGeneration;

        return await harness.run(async (ctx: any) => await ctx.runMutation(markKeySending, { offer: current, runId }));
    };
    const startedRun = async (log = "", registered = true): Promise<unknown> =>
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("codingAgentRuns", {
                    ...(registered && { keyProtocol: true }),
                    agent: "codex",
                    createdAt: 1,
                    log,
                    openPr: false,
                    prompt: "p",
                    repoUrl: "https://github.com/Acme/App",
                    status: "running",
                    updatedAt: 1,
                    userId: USER,
                }),
        );
    const approvalOf = async (runId: unknown): Promise<string | undefined> => {
        const run = await stored(runId);

        return run.setupApprovalSha;
    };
    const handoverOf = async (runId: unknown): Promise<string | undefined> => {
        const run = await stored(runId);

        return run.keyHandover;
    };

    it("takes the approval prompt from the backend's first claim only, never from the log", async () => {
        const forged = `repository setup skipped: repository commit ${sha} is not approved to run its setup script\n`;
        const withLog = await startedRun();

        // Log text, in any amount, sets nothing.
        await harness.run(
            async (ctx: any) => await ctx.runMutation(recordPoll, { offset: 0, runId: withLog, text: `${forged}${"y".repeat(100 * 1024)}\n${forged}` }),
        );

        expect(await approvalOf(withLog)).toBeUndefined();

        // The claim made before the key leaves stores the record, once, and only as a commit id.
        const runId = await startedRun();

        expect(await claim(runId, sha)).toMatchObject({ granted: true });
        expect(await approvalOf(runId)).toBe(sha);

        const other = await startedRun();

        await claim(other, "HEAD");

        expect(await approvalOf(other)).toBeUndefined();
    });

    it("keeps the approval closed and the key un-offered after the key went out, however often the agent asks again", async () => {
        const runId = await startedRun();
        const later = "b".repeat(40);

        expect(await claim(runId)).toMatchObject({ granted: true });
        await settle(runId, true);

        // The agent now runs as the runner's user and writes a control file and a key request: no new approval, no new key.
        expect(await claim(runId, later)).toMatchObject({ granted: false });
        expect(await approvalOf(runId)).toBeUndefined();
        expect(await handoverOf(runId)).toBe("delivered");
    });

    it("does not bring an answered approval prompt back when a later poll reports the same commit", async () => {
        const runId = await startedRun();

        await claim(runId, sha);
        await settle(runId, false);
        await as(USER).mutation(approveRepoSetup as never, { repoUrl: "Acme/App", runId, setupSha: sha } as never);

        expect(await approvalOf(runId)).toBeUndefined();

        // The offer ended without delivery and may be repeated, but the prompt stays answered and closed.
        expect(await claim(runId, sha)).toMatchObject({ granted: true });
        expect(await approvalOf(runId)).toBeUndefined();
    });

    it("makes no offer of the key to a run the backend did not register for the delayed hand-over, whatever its log or sandbox says", async () => {
        // A run of the earlier script already has its key in its environment and may be running its agent; nothing its
        // sandbox writes (a key request, an approval record) takes part, whether or not the log shows the agent started.
        for (const log of ["", "$ git clone x\nrepository setup finished\n", "$ OpenAI Codex\nworking\n", "… (earlier output truncated)\nworking\n"]) {
            const legacy = await startedRun(log, false);

            expect(await claim(legacy, sha)).toMatchObject({ granted: false });
            expect(await handoverOf(legacy)).toBeUndefined();
            expect(await approvalOf(legacy)).toBeUndefined();
            const record = await stored(legacy);

            expect(record.setupApprovalClosed).toBeUndefined();
        }
    });

    it("offers a registered run its first key whatever its display log holds, even one cut short by a verbose clone", async () => {
        expect(await claim(await startedRun("… (earlier output truncated)\n$ git clone x\n"), sha)).toMatchObject({ granted: true });
    });

    it("refuses the key to a run that is no longer running when the publish is about to start", async () => {
        const runId = await startedRun();

        await claim(runId);
        await harness.run(async (ctx: any) => await ctx.db.patch("codingAgentRuns", runId, { status: "cancelled" }));

        expect(await sending(runId)).toEqual({ proceed: false });
        expect(await handoverOf(runId)).toBe("offering");
    });

    it("never reopens an offer whose publish may have delivered, however long ago, and reopens one that never got that far", async () => {
        const sent = await startedRun();

        await claim(sent);
        expect(await sending(sent)).toEqual({ proceed: true });
        // The publish succeeded; the action died before it could settle. A minute and more later, still no second key.
        await harness.run(async (ctx: any) => await ctx.db.patch("codingAgentRuns", sent, { keyOfferedAt: 1 }));

        expect(await claim(sent)).toMatchObject({ granted: false });
        expect(await handoverOf(sent)).toBe("sending");

        // An offer that never reached the sending step is known not delivered: it lapses and may be made again.
        const unsent = await startedRun();

        await claim(unsent);
        await harness.run(async (ctx: any) => await ctx.db.patch("codingAgentRuns", unsent, { keyOfferedAt: 1 }));

        expect(await claim(unsent)).toMatchObject({ granted: true });

        // A settled "not delivered" opens it again even from "sending"; "delivered" closes it for good.
        await settle(sent, false);

        expect(await claim(sent)).toMatchObject({ granted: true });

        await settle(sent, true);
        await harness.run(async (ctx: any) => await ctx.db.patch("codingAgentRuns", sent, { keyOfferedAt: 1 }));

        expect(await claim(sent)).toMatchObject({ granted: false });
    });

    it("refuses a stale poll: an old offer's sending or settling changes nothing once a newer offer replaced it", async () => {
        const runId = await startedRun();
        const firstClaim = await claim(runId);
        const first = firstClaim.offer;

        // The first offer is never settled and lapses; another poll makes a newer one.
        await harness.run(async (ctx: any) => await ctx.db.patch("codingAgentRuns", runId, { keyOfferedAt: 1 }));

        const secondClaim = await claim(runId);
        const second = secondClaim.offer;

        expect(second).toBeGreaterThan(first);

        // The old offer's poll wakes up: it may not mark the newer one as sending, nor settle it either way.
        expect(await sending(runId, first)).toEqual({ proceed: false });
        await settle(runId, true, first);
        await settle(runId, false, first);

        const record = await stored(runId);

        expect(record.keyHandover).toBe("offering");
        expect(record.keyOfferGeneration).toBe(second);

        // The current offer still can.
        expect(await sending(runId, second)).toEqual({ proceed: true });
        await settle(runId, true, second);

        expect(await handoverOf(runId)).toBe("delivered");
    });

    it("does not offer the key again while an offer is open, and after one that was settled as not delivered it does", async () => {
        const open = await startedRun();

        await claim(open);

        expect(await claim(open)).toMatchObject({ granted: false });

        // An offer nobody settles (the action died, or an answer was lost) lapses, so the run is not left waiting on it.
        await harness.run(async (ctx: any) => await ctx.db.patch("codingAgentRuns", open, { keyOfferedAt: 1 }));

        expect(await claim(open)).toMatchObject({ granted: true });
        // The approval intake stays closed through all of it.
        expect(await approvalOf(open)).toBeUndefined();

        const refused = await startedRun();

        await claim(refused);
        await settle(refused, false);

        expect(await claim(refused)).toMatchObject({ granted: true });
    });

    const history = async (): Promise<any[]> =>
        await harness.run(async (ctx: any) => await ctx.db.documentHistory.findMany({}).then((found: { page: any[] }) => found.page));
    const publish = async (): Promise<unknown> => await harness.run(async (ctx: any) => await ctx.runMutation(publishSetupApprovalAudit, { userId: USER }));

    it("leaves no audit entry, in the row or in the history, for a grant whose transaction rolls back", async () => {
        failAfterSave.on = true;

        try {
            await expect(as(USER).mutation(approveRepoSetup as never, { repoUrl: "Acme/App", setupSha: sha } as never)).rejects.toThrow("after the write");
        } finally {
            failAfterSave.on = false;
        }

        expect(await approvals(USER, "https://github.com/acme/app")).toEqual([]);
        // The preferences row's own snapshot is a `.global()` write, which outlives the rollback. It never names an approval.
        const written = await history();

        expect(written.filter((entry) => entry.tableName === "codingAgentSetupApprovals")).toEqual([]);
        expect(JSON.stringify(written)).not.toContain(sha);

        const prefs = await harness.run(async (ctx: any) => await ctx.db.query("aiUserPreferences").collect());

        expect(prefs.flatMap((row: any) => row.codingAgentSetupApprovalAudit ?? [])).toEqual([]);
    });

    it("records a grant and a withdrawal in the same write as the approval, and publishes them to the history once", async () => {
        await as(USER).mutation(approveRepoSetup as never, { repoUrl: "Acme/App", setupSha: sha } as never);

        // The mutation wrote the entry into the user's own row, in its own transaction, whatever the publisher does later.
        const prefs = await harness.run(async (ctx: any) => await ctx.db.query("aiUserPreferences").collect());

        expect(prefs[0].codingAgentSetupApprovalAudit).toMatchObject([{ action: "grant", repoUrl: "https://github.com/acme/app.git", setupSha: sha }]);
        // The generic preference history never carries the approvals: the outbox is their record.
        const generic = await history();

        expect(JSON.stringify(generic.filter((entry) => entry.tableName === "aiUserPreferences"))).not.toContain(sha);

        await as(USER).mutation(revokeRepoSetup as never, { repoUrl: "Acme/App", setupSha: sha } as never);
        await publish();
        // A second delivery of the consumer, or a retry after a lost answer, adds nothing.
        await publish();

        const published = await history();
        const entries = published.filter((entry) => entry.tableName === "codingAgentSetupApprovals");

        expect(
            entries
                .map((entry) => [entry.attribution.action, entry.isDeleted, entry.doc.setupSha])
                .toSorted((left, right) => String(left[0]).localeCompare(String(right[0]))),
        ).toEqual([
            ["grant", false, sha],
            ["withdraw", true, sha],
        ]);
        expect(entries.every((entry) => entry.userId === USER && entry.attribution.source === "outbox")).toBe(true);
    });

    it("refuses a malformed commit id on revocation instead of answering as if it had revoked something", async () => {
        await as(USER).mutation(approveRepoSetup as never, { repoUrl: "Acme/App", setupSha: sha } as never);

        const notHex = { code: "BAD_REQUEST", message: "The commit id must be 40 hexadecimal characters" };
        const tooLong = { code: "VALIDATION_ERROR", message: expect.stringContaining("args.setupSha") };

        for (const [bad, refusal] of [
            ["HEAD", notHex],
            ["A".repeat(40), notHex],
            [`${sha}0`, tooLong],
            ["x".repeat(100), tooLong],
            ["", notHex],
        ] as const) {
            await expect(as(USER).mutation(revokeRepoSetup as never, { repoUrl: "Acme/App", setupSha: bad } as never)).rejects.toMatchObject(refusal);
        }

        // Untouched, and a well-formed id with no matching grant is still an idempotent no-op.
        expect(await approvals(USER, "https://github.com/acme/app")).toEqual([sha]);
        await expect(as(USER).mutation(revokeRepoSetup as never, { repoUrl: "Acme/App", setupSha: "b".repeat(40) } as never)).resolves.toBeNull();
    });

    it("bounds a commit id to 40 characters at the schema, for approving and revoking, before anything reads the account", async () => {
        for (const long of ["a".repeat(41), "a".repeat(500)]) {
            await expect(as(USER).mutation(approveRepoSetup as never, { repoUrl: "Acme/App", setupSha: long } as never)).rejects.toMatchObject({
                code: "VALIDATION_ERROR",
                message: expect.stringContaining("args.setupSha"),
            });
            await expect(as(USER).mutation(revokeRepoSetup as never, { repoUrl: "Acme/App", setupSha: long } as never)).rejects.toMatchObject({
                code: "VALIDATION_ERROR",
                message: expect.stringContaining("args.setupSha"),
            });
        }

        // And the startup lookup takes only a canonical-size repository and an id-size user.
        await expect(
            harness.run(async (ctx: any) => await ctx.runQuery(getSetupApprovals, { repoUrl: `https://git.example.com/${"a".repeat(2100)}`, userId: USER })),
        ).rejects.toMatchObject({ code: "VALIDATION_ERROR", message: expect.stringContaining("args.repoUrl") });
        await expect(
            harness.run(async (ctx: any) => await ctx.runQuery(getSetupApprovals, { repoUrl: "Acme/App", userId: "u".repeat(200) })),
        ).rejects.toMatchObject({ code: "VALIDATION_ERROR", message: expect.stringContaining("args.userId") });
    });

    it("refuses what is not a git object id or a repository", async () => {
        await expect(as(USER).mutation(approveRepoSetup as never, { repoUrl: "Acme/App", setupSha: "HEAD" } as never)).rejects.toMatchObject({
            code: "BAD_REQUEST",
            message: "The commit id must be 40 hexadecimal characters",
        });
        await expect(as(USER).mutation(approveRepoSetup as never, { repoUrl: "not a repo", setupSha: sha } as never)).rejects.toMatchObject({
            code: "BAD_REQUEST",
            message: "Repository must be an https:// URL or GitHub owner/repo",
        });
        expect(await approvals(USER, "https://github.com/Acme/App")).toEqual([]);
    });

    it("keeps the newest approvals when there are too many", async () => {
        const full = Array.from({ length: MAX_SETUP_APPROVALS }, (_, index) => {
            return { approvedAt: index, repoUrl: "https://github.com/acme/app", setupSha: index.toString(16).padStart(40, "0") };
        });

        await harness.run(async (ctx: any) => await ctx.db.insert("aiUserPreferences", { codingAgentSetupApprovals: full, userId: USER }));
        await as(USER).mutation(approveRepoSetup as never, { repoUrl: "Acme/App", setupSha: "f".repeat(40) } as never);

        const kept = await approvals(USER, "https://github.com/Acme/App");

        expect(kept).toHaveLength(MAX_SETUP_APPROVALS);
        expect(kept).not.toContain("0".repeat(40));
        expect(kept.at(-1)).toBe("f".repeat(40));
    });

    it("treats the spelling of a GitHub owner and repository as one repository, and keeps the case of other hosts", async () => {
        await as(USER).mutation(approveRepoSetup as never, { repoUrl: "ACME/app", setupSha: sha } as never);
        await as(USER).mutation(approveRepoSetup as never, { repoUrl: "https://git.example.com/Team/Repo", setupSha: sha } as never);

        expect(await approvals(USER, "https://github.com/acme/APP")).toEqual([sha]);
        expect(await approvals(USER, "https://git.example.com/Team/Repo")).toEqual([sha]);
        expect(await approvals(USER, "https://git.example.com/team/repo")).toEqual([]);
    });

    it("refuses a repository URL too long to store", async () => {
        // A URL a project may store (up to 2,048) is one an approval can name.
        await as(USER).mutation(approveRepoSetup as never, { repoUrl: `https://git.example.com/${"a".repeat(400)}`, setupSha: sha } as never);
        await expect(
            as(USER).mutation(approveRepoSetup as never, { repoUrl: `https://git.example.com/${"a".repeat(2100)}`, setupSha: sha } as never),
        ).rejects.toMatchObject({ code: "VALIDATION_ERROR", message: expect.stringContaining("args.repoUrl") });
        // Short as typed, long once percent-encoded characters are expanded.
        await expect(
            as(USER).mutation(approveRepoSetup as never, { repoUrl: `https://git.example.com/${"é".repeat(1100)}`, setupSha: sha } as never),
        ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "The repository URL is too long" });
    });

    it("changes approvals only from the caller's own sign-in: an admin acting as them, an extension or token, or no live session is refused", async () => {
        await as(USER).mutation(approveRepoSetup as never, { repoUrl: "Acme/App", setupSha: sha } as never);

        for (const standing of ["impersonated", "extension", null] as const) {
            signIn.value = standing;

            try {
                await expect(as(USER).mutation(approveRepoSetup as never, { repoUrl: "Acme/App", setupSha: "b".repeat(40) } as never)).rejects.toThrow(
                    "Setup approvals can",
                );
                await expect(as(USER).mutation(revokeRepoSetup as never, { repoUrl: "Acme/App", setupSha: sha } as never)).rejects.toThrow(
                    "Setup approvals can",
                );
            } finally {
                signIn.value = "own";
            }
        }

        // Nothing changed meanwhile, and the owner's own sign-in still can.
        expect(await approvals(USER, "https://github.com/acme/app")).toEqual([sha]);
        await as(USER).mutation(revokeRepoSetup as never, { repoUrl: "Acme/App", setupSha: sha } as never);

        expect(await approvals(USER, "https://github.com/acme/app")).toEqual([]);
    });

    it("lists and revokes the caller's own approvals", async () => {
        await as(USER).mutation(approveRepoSetup as never, { repoUrl: "Acme/App", setupSha: sha } as never);

        expect(await as(USER).query(listSetupApprovals as never, {} as never)).toEqual([
            { approvedAt: expect.any(Number), repoUrl: "https://github.com/acme/app.git", setupSha: sha },
        ]);
        expect(await as("user-b").query(listSetupApprovals as never, {} as never)).toEqual([]);

        await as("user-b").mutation(revokeRepoSetup as never, { repoUrl: "Acme/App", setupSha: sha } as never);

        expect(await approvals(USER, "https://github.com/acme/app")).toEqual([sha]);

        await as(USER).mutation(revokeRepoSetup as never, { repoUrl: "acme/APP", setupSha: sha } as never);

        expect(await approvals(USER, "https://github.com/acme/app")).toEqual([]);
    });

    it("refuses an approval while the account is being deleted", async () => {
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("gdprRequests", {
                    requestedAt: 1,
                    requestType: "deletion",
                    status: "pending",
                    userEmail: "user-a@example.com",
                    userId: USER,
                }),
        );

        await expect(as(USER).mutation(approveRepoSetup as never, { repoUrl: "Acme/App", setupSha: sha } as never)).rejects.toThrow(
            "This account is being deleted.",
        );
    });
});

describe("commit author", () => {
    const account = { email: "dana@example.com", emailVerified: true, name: "Dana Tester" };

    it("commits as the account when its email is verified", () => {
        expect(commitAuthorOf(account, false)).toStrictEqual({ email: "dana@example.com", name: "Dana Tester" });
    });

    it("keeps the agent as author for an unverified email", () => {
        expect(commitAuthorOf({ ...account, emailVerified: false }, false)).toBeNull();
    });

    it("keeps the agent as author when the account has no name or no email", () => {
        expect(commitAuthorOf({ ...account, name: "" }, false)).toBeNull();
        expect(commitAuthorOf({ ...account, email: "" }, false)).toBeNull();
    });

    it("keeps the agent as author for a name Git would refuse", () => {
        expect(commitAuthorOf({ ...account, name: "<>" }, false)).toBeNull();
        expect(commitAuthorOf({ ...account, name: " ..  " }, false)).toBeNull();
    });

    it("keeps the agent as author for a name or email carrying a control character or angle bracket", () => {
        expect(commitAuthorOf({ ...account, name: "Dana\nTester" }, false)).toBeNull();
        expect(commitAuthorOf({ ...account, name: "Dana\u{0}" }, false)).toBeNull();
        expect(commitAuthorOf({ ...account, email: "dana<x>@example.com" }, false)).toBeNull();
    });

    it("keeps the agent as author while the account is being deleted, even when it is verified", () => {
        expect(commitAuthorOf(account, true)).toBeNull();
    });

    it("keeps the agent as author when there is no account", () => {
        expect(commitAuthorOf(null, false)).toBeNull();
    });
});

describe("commit author lookup", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    const lookup = async (userId: string = USER): Promise<unknown> => await harness.run(async (ctx: any) => await ctx.runQuery(commitAuthorFor, { userId }));

    const optIn = async (userId: string, identity: "agent" | "user" = "user") =>
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("aiUserPreferences", { codingAgentCommitIdentity: identity, userId });
        });

    const addAccount = async (emailVerified: boolean): Promise<string> =>
        await harness.run(
            async (ctx: any) => await ctx.db.insert("user", { createdAt: 1, email: "dana@example.com", emailVerified, name: "Dana Tester", updatedAt: 1 }),
        );

    it("returns null when the person has no preference row", async () => {
        expect(await lookup()).toBeNull();
    });

    it("returns null when the opted-in person has no account row", async () => {
        await optIn(USER);

        expect(await lookup()).toBeNull();
    });

    it("returns the account's name and email for an opted-in person with a verified email", async () => {
        const userId = await addAccount(true);

        await optIn(userId);

        expect(await lookup(userId)).toStrictEqual({ email: "dana@example.com", name: "Dana Tester" });
    });

    it("keeps the agent as author for a verified account that did not opt in", async () => {
        const userId = await addAccount(true);

        await optIn(userId, "agent");

        expect(await lookup(userId)).toBeNull();
    });

    it("returns null for an opted-in person whose email is not verified", async () => {
        const userId = await addAccount(false);

        await optIn(userId);

        expect(await lookup(userId)).toBeNull();
    });

    it("returns null for an opted-in, verified person whose account deletion is underway", async () => {
        const userId = await addAccount(true);

        await optIn(userId);
        await harness.run(async (ctx: any) => {
            await ctx.db.insert("gdprRequests", { requestedAt: 1, requestType: "deletion", status: "processing", userEmail: "dana@example.com", userId });
        });

        expect(await lookup(userId)).toBeNull();
    });
});

describe("setupFixStep", () => {
    const run = { setupFailure: { logTail: "boom", step: "repo-setup" }, setupFixRunId: undefined, status: "failed" as const };

    it("offers a fix for a failed run stopped at the repository's setup step", () => {
        expect(setupFixStep(run)).toBe("repo-setup");
    });

    it.each([
        ["a step the repository cannot break", { setupFailure: { logTail: "", step: "clone" } }],
        ["no recorded setup failure", { setupFailure: undefined }],
        ["a run that did not fail", { status: "cancelled" as const }],
    ])("not for %s", (_label, patch) => {
        expect(setupFixStep({ ...run, ...patch })).toBeUndefined();
    });

    it("not while its fix run is still queued, running or succeeded", () => {
        const linked = { ...run, setupFixRunId: "run-2" as never };

        expect(setupFixStep(linked, "queued")).toBeUndefined();
        expect(setupFixStep(linked, "running")).toBeUndefined();
        expect(setupFixStep(linked, "succeeded")).toBeUndefined();
        expect(setupFixStep(linked)).toBeUndefined();
    });

    it("again once its fix run failed or was cancelled, without finishing", () => {
        const linked = { ...run, setupFixRunId: "run-2" as never };

        expect(setupFixStep(linked, "failed")).toBe("repo-setup");
        expect(setupFixStep(linked, "cancelled")).toBe("repo-setup");
    });
});

describe("setup fix", () => {
    let harness: ReturnType<typeof lunoraTest>;

    beforeEach(() => {
        harness = lunoraTest(schema as never);
    });

    afterEach(() => {
        harness.close();
    });

    const insertFailedRun = async (overrides: Record<string, unknown> = {}): Promise<string> =>
        await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("codingAgentRuns", {
                    agent: "claude_code",
                    createdAt: 1,
                    log: "",
                    openPr: false,
                    prompt: "Fix it",
                    repoUrl: "https://github.com/a/b.git",
                    setupFailure: { logTail: "setup.sh: line 3: pnpm: not found", step: "repo-setup" },
                    status: "failed",
                    updatedAt: 1,
                    userId: USER,
                    ...overrides,
                }),
        );

    it("keeps the step and the end of the log when a poll sees the setup fail", async () => {
        const runId = await insertFailedRun({ setupFailure: undefined, status: "running" });

        await harness.run(
            async (ctx: any) => await ctx.runMutation(recordPoll, { offset: 10, runId, setupFailedStep: "repo-setup", text: "$ setup\npnpm: not found\n" }),
        );

        const run = await harness.run(async (ctx: any) => await ctx.db.get("codingAgentRuns", runId));

        expect(run.setupFailure).toStrictEqual({ logTail: "$ setup\npnpm: not found", step: "repo-setup" });
    });

    it("hands the fixed step to the run that starts, so its script can leave that step out", async () => {
        const runId = await harness.run(
            async (ctx: any) =>
                await ctx.db.insert("codingAgentRuns", {
                    agent: "claude_code",
                    createdAt: 1,
                    fixesSetupStep: "repo-setup",
                    log: "",
                    openPr: false,
                    prompt: "Fix it",
                    repoUrl: "https://github.com/a/b.git",
                    status: "queued",
                    updatedAt: 1,
                    userId: USER,
                }),
        );

        const claim = await harness.run(async (ctx: any) => await ctx.runMutation(claimRun, { runId }));

        expect(claim).toMatchObject({ fixesSetupStep: "repo-setup" });
    });

    it("holds a task's setup fix to its organization's model list, which the failed run's task still names", async () => {
        const result = await harness.run(async (ctx: any) => {
            const userId = await ctx.db.insert("user", { createdAt: 1, email: "dana@example.com", emailVerified: true, name: "Dana Tester", updatedAt: 1 });

            await ctx.db.insert("member", { createdAt: 0, organizationId: "org-1", role: "member", userId });
            await ctx.db.insert("organizationPolicies", {
                document: JSON.stringify({ models: { allowed: ["openai/gpt-4.1-mini"] }, schemaVersion: 1 }),
                organizationId: "org-1",
                revision: 1,
                schemaVersion: 1,
                updatedAt: 1,
            });
            await ctx.db.insert("aiUserPreferences", { providerApiKeys: { anthropic: { enabled: true, encryptedKey: "x" } }, userId });

            const taskId = await ctx.db.insert("tasks", {
                createdAt: 1,
                instructions: "i",
                organizationId: "org-1",
                status: "failed",
                title: "t",
                updatedAt: 1,
                userId,
            });
            const runId = await ctx.db.insert("codingAgentRuns", {
                agent: "claude_code",
                createdAt: 1,
                log: "",
                openPr: false,
                prompt: "Fix it",
                repoUrl: "https://github.com/a/b.git",
                setupFailure: { logTail: "pnpm: not found", step: "repo-setup" },
                status: "failed",
                taskId,
                updatedAt: 1,
                userId,
            });

            return { runId, userId };
        });
        const outcome = await harness
            .withIdentity({ userId: result.userId } as never)
            .mutation(startSetupFix as never, { prompt: "Fix", runId: result.runId } as never);

        expect(outcome).toStrictEqual({ error: CODING_AGENT_MODEL_LIST_MESSAGE });
    });

    it("answers NOT_FOUND for another user's run", async () => {
        const runId = await insertFailedRun({ userId: "user-b" });

        await expect(harness.withIdentity({ userId: USER } as never).mutation(startSetupFix as never, { prompt: "Fix", runId } as never)).rejects.toThrow(
            "Run not found",
        );
    });

    it("refuses a run whose step the repository cannot break, and starts nothing", async () => {
        const runId = await insertFailedRun({ setupFailure: { logTail: "", step: "clone" } });

        await expect(
            harness.withIdentity({ userId: USER } as never).mutation(startSetupFix as never, { prompt: "Fix", runId } as never),
        ).resolves.toStrictEqual({
            error: "This run cannot start a setup fix.",
        });

        const runs = await harness.run(async (ctx: any) => await ctx.db.query("codingAgentRuns").collect());

        expect(runs).toHaveLength(1);
    });
});
