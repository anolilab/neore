/**
 * Commit the files a host chat changed, push the branch from the person's computer, and open the pull request.
 *
 * Three steps, each its own procedure so the person confirms between them: `commitAndPush` asks the computer (a signed `acp_commit`
 * call, `devices/lib/acp-call.ts`) to commit the named files of the chat and push that branch; `getHostCommit` reads how it stands and,
 * once it is made, the branch, the commit id and the address the computer pushed to; `openCommitPullRequest` opens the pull request
 * from the backend through the driver of the host it was pushed to, with the person's own sign-in there. The token never goes to the computer or the page, and
 * the pull request's title and text never go to the computer at all.
 *
 * Several commits from one set of changes use the same call: `planCommit` asks the computer how the chat's files stand (`getCommitPlan` reads
 * its answer), and each commit of the plan is a `commitAndPush` that names the plan's token, made by the computer only while the files are
 * still as the plan found them. The grouping and the messages are the person's; nothing here proposes them.
 *
 * What the computer does is fixed on its side (`apps/desktop/src/acp/commit.ts`): which branch, which files and where it is pushed are
 * judged from the repository there, never from this call. This side judges what it can first (the message and the paths, the same rules
 * as the computer's), and reads the computer's signed answer as untrusted text.
 */
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Id } from "../_generated/dataModel";
import { internalQuery } from "../_generated/server";
import { pullRequestApiFromDriver } from "../coding-agents/runner";
import { createAcpCall, createAcpCancelCall } from "../devices/lib/acp-call";
import { patchDeviceCall } from "../devices/lib/call-writes";
import { ACP_CLAIM_WINDOW_MS } from "../devices/lib/constants";
import { isDeviceInScope, resolveThreadProject } from "../devices/lib/scope";
import { countOpenCalls } from "../devices/lib/state";
import { authAction, authMutation, authQuery, rateLimit } from "../lib/crpc";
import type { AuthMutationCtx } from "../lib/crpc";
import { isThreadLocked } from "../lib/thread-lock";
import { MAX_LENGTH } from "../lib/validators";
import { isHostCapabilityAvailable } from "../source-control/capabilities";
import { hostNameOf, pullRequestAccessOf, serversOf } from "../source-control/host-drivers";
import { openHost } from "../source-control/open-host";
import { createBoundRequester } from "../source-control/origin-fetch";
import { recordOpenedPullRequestWithRetry } from "../source-control/pr-link-retry";
import { projectStartBranches, readableProject } from "../projects/functions";
import { repoOfUrl } from "../source-control/repo-url";
import { openPullRequestForCommit } from "./lib/commit-pr";
import { ACP_CLEARED } from "./lib/constants";
import { onAcpCallEnded } from "./lib/calls";
import {
    commitOutcomeOf,
    commitReasonOf,
    checkCommitInput,
    checkCommitPaths,
    COMMIT_CANCELLED_REASON,
    COMMIT_PATHS_MAX,
    COMMIT_PATH_MAX_BYTES,
    parseCommitDetail,
    parsePlanDetail,
    PLAN_TOKEN,
} from "./lib/commit-input";
import { activeMove } from "./lib/move-marker";
import { hasOpenFileWork } from "./lib/open-calls";
import { sessionOfThread } from "./lib/sessions";
import { HOST_START_OUT_OF_SCOPE } from "./lib/start";
import { ownHostThread } from "./lib/host-thread";
import { liveHostStream } from "./lib/waiting-requests";

/** Characters, not bytes: the bytes are judged by `checkCommitInput`. A message of 4096 bytes is at most 4096 characters. */
const COMMIT_MESSAGE_CHARS = 4096;

/** What the web may be told when a commit is not started. */
const vCommitStartReason = v.union(
    v.literal("busy"),
    v.literal("ended"),
    v.literal("invalid"),
    v.literal("moving"),
    v.literal("offline"),
    v.literal("outdated"),
    v.literal("running"),
    v.literal("unpaired"),
);

const vCommitPaths = v.sensitive(
    v.array(v.string().max(COMMIT_PATH_MAX_BYTES)).check((list) => list.length > 0 && list.length <= COMMIT_PATHS_MAX, { message: "Name 1 to 200 files" }),
);
const vCommitOutcome = v.union(v.literal("not_made"), v.literal("not_pushed"), v.literal("push_unknown"), v.literal("unknown"));
const vCommitStarted = v.object({ callId: v.optional(v.string()), reason: v.optional(vCommitStartReason), sent: v.boolean() });

/**
 * Queues one `acp_commit` on the computer a host chat runs on, for a commit or for the plan of several: the owner's own host thread only, with
 * its newest session open on this computer (a server reached over SSH is refused) and no turn running (the agent may be writing the files). The
 * call carries the session's folder id (and worktree) and what `input` holds, nothing else. One at a time per thread (and per computer).
 * `input` is `undefined` for a request the computer would refuse, which is answered `invalid` here.
 */
const queueCommitCall = async (ctx: AuthMutationCtx, threadId: Id<"threads">, input: Record<string, unknown> | undefined) => {
    const { impersonatedBy, userId } = ctx.user;

    // A commit and push on the account holder's computer is theirs to ask for, not support's.
    if (impersonatedBy) {
        throw new LunoraError("FORBIDDEN", "A commit cannot be made while impersonating");
    }

    const thread = await ownHostThread(ctx, threadId, userId);

    if (!thread) {
        throw new LunoraError("NOT_FOUND", "Thread not found");
    }

    // A locked chat takes no turn without its unlock proof, and a commit writes to the owner's repository from it just the same.
    if (isThreadLocked(thread)) {
        throw new LunoraError("FORBIDDEN", "Unlock this chat to commit from it.");
    }

    const session = await sessionOfThread(ctx, threadId);

    if (!session || session.status === "ended") {
        return { reason: "ended" as const, sent: false };
    }

    // Its agent has not opened yet (a switch or a restart): the folder it will run in is not settled, and it may never open.
    if (session.status === "starting") {
        return { reason: "busy" as const, sent: false };
    }

    // A chat that is being moved into its own worktree commits once the move has ended: its files are about to be in another folder.
    if (activeMove(session, ctx.now) !== undefined) {
        return { reason: "moving" as const, sent: false };
    }

    if (!input) {
        return { reason: "invalid" as const, sent: false };
    }

    // The agent may be writing the files this commit is about: it waits for the turn to end.
    if (await liveHostStream(ctx, threadId)) {
        return { reason: "running" as const, sent: false };
    }

    // From the primary: the pairing decides whether the computer is still the caller's and not a server.
    const device = await ctx.db.devices.findFirst({ consistency: "primary", where: { _id: session.deviceId, userId } });

    if (!device || device.viaDeviceId !== undefined || device.transport === "ssh") {
        return { reason: "unpaired" as const, sent: false };
    }

    // A computer limited to some projects is not asked to write in a chat outside them, the rule a send and a switch follow.
    if (!isDeviceInScope(device, await resolveThreadProject(ctx, thread, userId, [device], { primary: true }))) {
        throw new LunoraError("BAD_REQUEST", "That computer is not allowed in this project. Change which projects it may be used in, in its settings.", {
            data: { code: HOST_START_OUT_OF_SCOPE },
        });
    }

    // One commit at a time in this thread. A pending call past its claim window can no longer be claimed, so it does not count.
    // A restore of this chat's files is on its way too: the commit would stage files it is about to replace.
    if (await hasOpenFileWork(ctx, session.deviceId, threadId, ctx.now)) {
        return { reason: "busy" as const, sent: false };
    }

    // The chat's files are in its worktree, not in the shared folder: the call names the worktree whenever the session row holds an id, whatever
    // state it reports (the row keeps the id for every session of the thread), so the computer commits there or refuses; it is never left out.
    const call = await createAcpCall(
        ctx,
        {
            deviceId: session.deviceId,
            input: { folderId: session.folderId, ...input, ...(session.worktreeId !== undefined && { worktreeId: session.worktreeId }) },
            kind: "acp_commit",
            threadId,
            userId,
        },
        ctx.now,
    );

    if ("error" in call) {
        const { error } = call;

        if (error === "offline" || error === "outdated") {
            return { reason: error, sent: false };
        }

        if (error === "input_too_large") {
            return { reason: "invalid" as const, sent: false };
        }

        return { reason: error === "ineligible" ? ("unpaired" as const) : ("busy" as const), sent: false };
    }

    return { callId: call.callId, sent: true };
};

/**
 * Asks the computer to commit the named files and push the branch. The message and the paths are judged here, as the computer will judge them
 * again. `planToken` names the plan of several commits this is one of (`planCommit`).
 */
export const commitAndPush = authMutation
    .use(rateLimit("hosts/answer"))
    .input({
        // Sensitive: the text and the file names are the person's repository's, and stay out of request logs.
        message: v.sensitive(v.string().max(COMMIT_MESSAGE_CHARS)),
        paths: vCommitPaths,
        planToken: v.optional(v.sensitive(v.string().max(MAX_LENGTH.id))),
        threadId: v.id("threads"),
    })
    .output(vCommitStarted)
    .mutation(async ({ args, ctx }) => {
        const checked = checkCommitInput({ message: args.message, paths: args.paths });
        const isToken = args.planToken === undefined || PLAN_TOKEN.test(args.planToken);
        const started = await queueCommitCall(
            ctx,
            args.threadId,
            checked && isToken ? { ...checked, ...(args.planToken !== undefined && { planToken: args.planToken }) } : undefined,
        );

        if (checked && started.sent) {
            ctx.log.event("acp.commit_and_push", { files: checked.paths.length, sent: true });
        }

        return started;
    });

/**
 * Asks the computer how the named files of the chat stand, for several commits made from them. It runs a commit's own checks and commits
 * nothing; `getCommitPlan` reads the answer, which names the files by their index here.
 */
export const planCommit = authMutation
    .use(rateLimit("hosts/answer"))
    .input({ paths: vCommitPaths, threadId: v.id("threads") })
    .output(vCommitStarted)
    .mutation(async ({ args, ctx }) => {
        // Judged as a commit's paths are. A path twice would move the indexes.
        const paths = checkCommitPaths(args.paths);

        return await queueCommitCall(ctx, args.threadId, paths?.length === args.paths.length ? { paths, plan: true } : undefined);
    });

/**
 * How a plan the caller asked for stands: the token and one state for each path, by index, or a short fixed reason. Reads only the caller's own
 * call of this thread, and nothing once the chat is locked.
 */
export const getCommitPlan = authQuery
    .input({ callId: v.string().max(MAX_LENGTH.id), threadId: v.id("threads") })
    .output(
        v.object({
            reason: v.optional(v.string()),
            state: v.union(v.literal("done"), v.literal("failed"), v.literal("running"), v.literal("unknown")),
            states: v.optional(v.array(v.string())),
            token: v.optional(v.string()),
        }),
    )
    .query(async ({ args, ctx }) => {
        const callId = ctx.db.normalizeId("deviceCalls", args.callId);
        const call = callId
            ? await ctx.db.deviceCalls.findFirst({ where: { _id: callId, threadId: args.threadId, toolName: "acp_commit", userId: ctx.user.userId } })
            : null;
        const thread = call ? await ctx.db.threads.findFirst({ where: { _id: args.threadId, userId: ctx.user.userId } }) : null;

        if (!call || !thread || thread.deleted === true || thread.deletingAt !== undefined || isThreadLocked(thread)) {
            return { state: "unknown" as const };
        }

        if (call.status === "pending" || call.status === "claimed") {
            return { state: "running" as const };
        }

        if (call.status !== "completed") {
            return { reason: commitReasonOf(call), state: "failed" as const };
        }

        // The call's input is cleared once it ends: the client holds the paths it sent and checks that there is a state for each.
        const plan = parsePlanDetail(call.output);

        return plan ? { ...plan, state: "done" as const } : { reason: "The computer's answer was not one this app can read.", state: "failed" as const };
    });

/**
 * How a commit the caller asked for stands. Reads only the caller's own `acp_commit` call of this thread: any other id, thread or kind,
 * and a call already pruned, reads as `unknown`. A made commit carries what the computer signed (branch, commit id, address), read as
 * untrusted text and dropped when it is not in the form expected; a failed or unanswered one carries a short phrase from the fixed
 * list the computer signs, never the call's input or git's own output.
 */
export const getHostCommit = authQuery
    .input({ callId: v.string().max(MAX_LENGTH.id), threadId: v.id("threads") })
    .output(
        v.object({
            branch: v.optional(v.string()),
            canOpenPullRequest: v.optional(v.boolean()),
            // The server to connect before a pull request can be opened there; left out when none is missing, or none would help.
            connectHost: v.optional(v.string()),
            // What became of a commit that failed; with `reason`, only on `failed`.
            outcome: v.optional(vCommitOutcome),
            reason: v.optional(v.string()),
            repository: v.optional(v.string()),
            sha: v.optional(v.string()),
            state: v.union(v.literal("done"), v.literal("failed"), v.literal("running"), v.literal("unknown")),
        }),
    )
    .query(async ({ args, ctx }) => {
        const callId = ctx.db.normalizeId("deviceCalls", args.callId);
        const call = callId
            ? await ctx.db.deviceCalls.findFirst({ where: { _id: callId, threadId: args.threadId, toolName: "acp_commit", userId: ctx.user.userId } })
            : null;

        if (!call) {
            return { state: "unknown" as const };
        }

        if (call.status === "completed") {
            const detail = parseCommitDetail(call.output);
            // The branch and the repository are the chat's own: a chat locked since the commit shows nothing of them.
            const thread = detail ? await ctx.db.threads.findFirst({ where: { _id: args.threadId, userId: ctx.user.userId } }) : null;

            if (detail && (!thread || thread.deleted === true || thread.deletingAt !== undefined || isThreadLocked(thread))) {
                return { state: "unknown" as const };
            }

            if (!detail) {
                return { outcome: "unknown" as const, reason: "The computer's answer was not one this app can read.", state: "failed" as const };
            }

            const access = pullRequestAccessOf(await serversOf(ctx, ctx.user.userId), detail.repository);

            return {
                ...detail,
                canOpenPullRequest: access.status === "ready",
                ...(access.status === "connect" && { connectHost: access.host }),
                state: "done" as const,
            };
        }

        if (call.status === "pending" || call.status === "claimed") {
            return { state: "running" as const };
        }

        return { outcome: commitOutcomeOf(call), reason: commitReasonOf(call), state: "failed" as const };
    });

/** Whether this cancel call, still open, already names this commit: a second press does not queue a second one. */
const cancelsCommit = (call: { input: string; toolName: string }, commitCallId: string): boolean => {
    try {
        return call.toolName === "acp_cancel" && (JSON.parse(call.input) as { turnId?: unknown }).turnId === commitCallId;
    } catch {
        return false;
    }
};

/**
 * Asks the computer to stop a commit this caller started and that is still open, as `cancelHostClone` does for a clone: the stop command
 * names the commit by its call id. This never says the commit stopped: its own answer, read through `getHostCommit`, does. A commit already
 * made, or a push already sent, is not undone. The owner's own host thread and own call only; one already ended, another's or unknown
 * reads as `done`.
 */
export const cancelHostCommit = authMutation
    .use(rateLimit("hosts/answer"))
    .input({ callId: v.string().max(MAX_LENGTH.id), threadId: v.id("threads") })
    .output(v.object({ reason: v.optional(v.union(v.literal("busy"), v.literal("done"), v.literal("unpaired"))), sent: v.boolean() }))
    .mutation(async ({ args, ctx }) => {
        const { impersonatedBy, userId } = ctx.user;

        if (impersonatedBy) {
            throw new LunoraError("FORBIDDEN", "A commit cannot be stopped while impersonating");
        }

        const thread = await ownHostThread(ctx, args.threadId, userId);

        if (!thread) {
            throw new LunoraError("NOT_FOUND", "Thread not found");
        }

        const callId = ctx.db.normalizeId("deviceCalls", args.callId);
        const call = callId ? await ctx.db.deviceCalls.findFirst({ where: { _id: callId, threadId: args.threadId, toolName: "acp_commit", userId } }) : null;
        const lapsed = call?.status === "pending" && call.claimedAt === undefined && ctx.now - call.createdAt > ACP_CLAIM_WINDOW_MS;

        if (!call || (call.status !== "claimed" && call.status !== "pending") || ctx.now >= call.deadline || lapsed) {
            return { reason: "done" as const, sent: false };
        }

        // Not taken by the computer yet: it is ended here, so a computer that restarts before it learns of a stop cannot take it afterwards.
        if (call.status === "pending" && call.claimedAt === undefined) {
            await patchDeviceCall(ctx, call._id, { completedAt: ctx.now, error: COMMIT_CANCELLED_REASON, status: "failed", ...ACP_CLEARED });
            await onAcpCallEnded(ctx, call, { error: COMMIT_CANCELLED_REASON, status: "failed" }, ctx.now);
            ctx.log.event("acp.cancel_commit", { sent: true, unclaimed: true });

            return { sent: true };
        }

        const session = await ctx.db.acpSessions.findFirst({ where: { deviceId: call.deviceId, threadId: args.threadId } });

        if (!session) {
            return { reason: "unpaired" as const, sent: false };
        }

        const queued = await countOpenCalls(
            ctx,
            call.deviceId,
            (open) =>
                !(open.status === "pending" && open.claimedAt === undefined && ctx.now - open.createdAt > ACP_CLAIM_WINDOW_MS) &&
                cancelsCommit(open, args.callId),
            1,
        );

        if (queued > 0) {
            return { sent: true };
        }

        const result = await createAcpCancelCall(
            ctx,
            { deviceId: call.deviceId, hostSessionId: session.hostSessionId, threadId: args.threadId, turnId: args.callId, userId, withoutTitle: true },
            ctx.now,
        );

        if ("error" in result) {
            return { reason: result.error === "busy" ? ("busy" as const) : ("unpaired" as const), sent: false };
        }

        ctx.log.event("acp.cancel_commit", { sent: true });

        return { sent: true };
    });

/** What the action below needs from the commit's call row, read in a query because an action has no database. */
export const readCommitForPullRequest = internalQuery
    .input({ callId: v.string(), threadId: v.id("threads"), userId: v.string() })
    .output(v.union(v.null(), v.object({ baseBranch: v.optional(v.string()), branch: v.string(), repository: v.string() })))
    .query(async ({ args, ctx }) => {
        const callId = ctx.db.normalizeId("deviceCalls", args.callId);
        const call = callId
            ? await ctx.db.deviceCalls.findFirst({
                  where: { _id: callId, status: "completed", threadId: args.threadId, toolName: "acp_commit", userId: args.userId },
              })
            : null;
        const detail = call ? parseCommitDetail(call.output) : undefined;
        // The chat can have been locked or deleted since the commit: its text is then not sent to the host, nor is it linked.
        const thread = detail ? await ctx.db.threads.findFirst({ where: { _id: args.threadId, userId: args.userId } }) : null;

        if (!thread || thread.deleted === true || thread.deletingAt !== undefined || isThreadLocked(thread)) {
            return null;
        }

        if (!detail || pullRequestAccessOf(await serversOf(ctx, args.userId), detail.repository).status === "unsupported") {
            return null;
        }

        // The branch the project's work starts from in this repository is the one it goes back to.
        const repo = repoOfUrl(detail.repository)?.toLowerCase();
        const project = thread.projectId ? await readableProject(ctx, thread.projectId, args.userId, { primary: true }) : null;
        const listed = project === null ? [] : await projectStartBranches(ctx, project._id);
        const baseBranch = repo === undefined ? undefined : listed.find((entry) => repoOfUrl(entry.repository)?.toLowerCase() === repo)?.branch;

        return { branch: detail.branch, repository: detail.repository, ...(baseBranch !== undefined && baseBranch !== detail.branch && { baseBranch }) };
    });

/** The message for an older web client, which shows it as it comes; a newer one words `problem` and `host` itself. */
const REFUSALS = {
    expired: (host: string) => `${host} needs to be connected again to open the pull request. The branch is pushed.`,
    not_connected: (host: string) => `Connect ${host} in Settings to open the pull request. The branch is pushed.`,
    unavailable: (host: string) => `${host} could not be reached to open the pull request. The branch is pushed.`,
} as const;

/**
 * Opens the pull request for a branch the computer pushed, from the backend, with the caller's own sign-in on the host it was pushed to. The commit is read
 * from the caller's own completed `acp_commit` call (never from the request), so the address and branch are the ones the computer signed
 * and this side re-checked; the title and text are the person's, confirmed in the web. A pull request from that branch that is already
 * open is returned, not opened again. A host with no pull-request adapter is not worked around: the branch stays pushed and this says so.
 */
export const openCommitPullRequest = authAction
    .use(rateLimit("codingAgent/pr"))
    .input({
        body: v.sensitive(v.string().max(20_000)),
        callId: v.string().max(MAX_LENGTH.id),
        threadId: v.id("threads"),
        title: v.sensitive(v.string().min(1).max(256)),
    })
    .output(
        v.union(
            v.object({ url: v.string() }),
            v.object({
                error: v.string(),
                // Set when the sign-in is what is missing: the host it is for, and what is wrong with it.
                host: v.optional(v.string()),
                problem: v.optional(v.union(v.literal("expired"), v.literal("not_connected"), v.literal("unavailable"))),
            }),
        ),
    )
    .action(async ({ args, ctx }) => {
        const { impersonatedBy, userId } = ctx.user;

        if (impersonatedBy) {
            throw new LunoraError("FORBIDDEN", "A pull request cannot be opened while impersonating");
        }

        if (args.title.trim() === "") {
            return { error: "A pull request needs a title." };
        }

        const commit = await ctx.runQuery(internal.acp.commit.readCommitForPullRequest, { callId: args.callId, threadId: args.threadId, userId });

        if (!commit) {
            return { error: "That commit is not one a pull request can be opened for from here." };
        }

        const repo = repoOfUrl(commit.repository);

        if (repo === undefined) {
            return { error: "That repository's address could not be read here. The branch is pushed." };
        }

        const { driver, readToken } = await openHost(ctx, userId, repo);

        if (!isHostCapabilityAvailable(driver.view.capabilities, "pullRequest.create")) {
            return { error: "That host's pull requests cannot be opened from here. The branch is pushed." };
        }

        const token = await readToken();

        if ("problem" in token) {
            const { problem } = token;
            const host = hostNameOf(driver);

            return { error: REFUSALS[problem](host), host, problem };
        }

        const { accessToken } = token;
        const request = createBoundRequester({ authorization: driver.authorization, headers: driver.headers, origin: driver.apiOrigin, token: accessToken });
        const result = await openPullRequestForCommit(
            {
                body: args.body,
                branch: commit.branch,
                repository: repo,
                title: args.title,
                ...(commit.baseBranch !== undefined && { baseBranch: commit.baseBranch }),
            },
            {
                api: pullRequestApiFromDriver(driver, accessToken),
                branchSha: async (branch) => await driver.getBranchSha(request, repo, branch),
                defaultBranch: async () => await driver.getDefaultBranch(request, repo),
                secrets: [accessToken],
            },
        );

        ctx.log.event("acp.open_commit_pull_request", { opened: "url" in result });

        if ("url" in result) {
            // The pull request exists on the host by now: the link to this chat is retried and never fails the answer.
            await recordOpenedPullRequestWithRetry(ctx, { prUrl: result.url, threadId: args.threadId, userId });
        }

        return result;
    });
