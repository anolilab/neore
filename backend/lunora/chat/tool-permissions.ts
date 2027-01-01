/**
 * Per-tool permissions: settings procedures and the tool-approval round trip.
 *
 * The resolution rules live in `lib/tool-permissions.ts`; this module stores
 * overrides, lists what can be configured, and answers a `tool-approval-request`.
 * The resumed run itself is `continueAfterToolApproval` in `chat/execute.ts`.
 *
 * Approval flow:
 * 1. `runStreamingAgent` builds tools through `buildAgentTools`; an `ask` tool
 *    carries `needsApproval: true`, so the AI SDK stops the step with a
 *    `tool-approval-request` part, which the agent persists on the assistant
 *    message. The UI renders it as `state: "approval-requested"`.
 *    Before its stream closes the run records a `toolApprovalRuns` snapshot of
 *    itself (model, search mode, research depth, exact MCP servers and tool
 *    names with their permission keys, final system prompt) per request.
 *    An `askUser` question is such a request too, but is answered through
 *    `chat/ask-user.ts` (`answerAskUser`); this procedure refuses it.
 * 2. The thread OWNER clicks Approve / Deny / Always allow / Allow for 1 hour /
 *    Allow for today → `respondToToolApproval`
 *    claims the snapshot (see `lib/tool-approval-claim.ts`), opens a NEW
 *    persistent stream on the thread (the client's streaming placeholder picks it
 *    up through `getActiveStreamForThread`) and schedules
 *    `continueAfterToolApproval`.
 * 3. That action rebuilds the run from the snapshot, lets the agent execute (or
 *    deny) the call via `approveToolCall` / `denyToolCall`, and pipes the
 *    continuation into `persistentChunks` exactly like the original run.
 */
import { threadConnectorAccess, vAccessLevel } from "../connectors/access";
import { MAX_LENGTH } from "../lib/validators";
import { LunoraError, v } from "lunorash/server";

import { internal } from "../_generated/internal";
import type { Doc, Id } from "../_generated/dataModel";
import type { QueryCtx } from "../_generated/server";
import { resolveThreadReadAccess } from "../agent/thread-read-access";
import type { RunToolSelection } from "../bots/run-tool-selection";
import { readRunToolSelection } from "../bots/run-tool-selection";
import { readRunProjectId } from "../projects/run-project";
import { SUB_AGENT_MAX_DEPTH } from "../sub-agents/logic";
import { inputHidesText } from "./lib/input-hides-text";
import { readRunOffEntries } from "./lib/run-off-entries";
import type { ThreadPermissionMode } from "./lib/thread-permission-mode";
import { internalMutation, internalQuery } from "../_generated/server";
import type { AuthMutationCtx } from "../lib/crpc";
import { callerSessionNotOwn } from "../auth/lib/caller-session";
import { saveAiUserPreferences } from "../auth/lib/preference-writes";
import { policyOrganizationOf, readRunPolicy, runSetting } from "../auth/lib/run-settings";
import type { MaxThreadMode } from "../auth/lib/organization-policy";
import { clampThreadMode, maxThreadModeOf } from "../auth/lib/thread-mode-ceiling";
import { patchThread } from "../agent/table-writes";
import { isDeviceEligibleThread } from "../devices/internal";
import { getConnectorMcpServers, withMcpServerGrants } from "../connectors/lib/grant-runtime";
import { isConnectorSignedIn, isOwnServerSignedIn } from "../connectors/signed-out";
import { authAction, authMutation, authQuery, rateLimit } from "../lib/crpc";
import { checkRateLimit } from "../lib/rate-limiter";
import { notifyQuietly } from "../notifications/notify";
import type { MCPServerConfig } from "./lib/mcp-tools";
import { assertSafeMcpUrl, headersToRecord } from "./lib/mcp-tools";
import { mcpNameKey, savedServerKeys, storedToolMode, withToolMode } from "./lib/mcp-tool-key";
import { mcpTransport } from "./lib/mcp-transport";
import { activeGrants, grantExpiry, isGrantableKey, MAX_GRANT_KEY_LENGTH, MAX_TOOL_GRANTS } from "./lib/tool-permission-grants";
import type { ToolApprovalDecision } from "./lib/tool-approval-claim";
import { claimToolApproval, findPendingApprovalOnLatestTurn, SUB_AGENT_RUN_ENDED_BY } from "./lib/tool-approval-claim";
import { denyToolApprovalRun, purgeExpiredToolApprovalRunsForUser } from "./lib/tool-approval-cleanup";
import { QUESTION_PREVIEW_MAX } from "./lib/request-preview";
import { isSendOrPayKey, isSendOrPayTool } from "./lib/send-pay-tools";
import { listBuiltInTools } from "./lib/tool-builder";
import type { ToolPermissionMode } from "./lib/tool-permissions";
import { defaultToolPermission, isAlwaysAllowRefused, NOT_YOURS_TO_ALLOW, serverToolDescriptors, toolPermissionKey } from "./lib/tool-permissions";
import { resumeClaimedRun } from "./lib/tool-approval-resume";
import { connectorTrustId, liveTrustedServers, MAX_TRUSTED_SERVERS, mcpTrustId } from "./lib/low-risk-trust";
import { channelRefusal } from "./lib/approved-in-the-chat";
import { CONNECTOR_SIGN_IN_DECLINED, CONNECTOR_STILL_SIGNED_OUT } from "./lib/connector-sign-in-pause";
import { vToolRunConfig } from "./lib/tool-run-config";
import { ASK_USER_TOOL_NAME } from "./tools/ask-user-constants";
import { DEFAULT_RECENT_MESSAGES } from "../agent/shared";
import { threadSummaryTaint } from "../agent/thread-summary-taint";
import { REQUEST_SECRET_TOOL_NAME } from "./tools/request-secret-constants";
import { assertRunHeld, vRunHold } from "./lib/run-epoch";
import { APPROVAL_REMINDER_SCHEDULE_DELAY_MS } from "./lib/approval-reminder";
import { runAfterOnShard } from "../lib/shard-scheduler";
import { APPROVAL_REQUESTED_EVENT } from "../public-api/events-catalog";
import type { ApprovalKind } from "../public-api/events-catalog";
import { recordMcpEvent } from "../public-api/events-log";
import { chainStarterLabel } from "../sub-agents/logic";
import { markRunAwaiting } from "../sub-agents/functions";
import { threadIsShared } from "../agent/live-grant";

const vToolPermissionMode = v.union(v.literal("auto"), v.literal("ask"), v.literal("off"));
const vToolPermissions = v.record(v.string(), vToolPermissionMode);
/** Permission key -> epoch ms the time-boxed allow lapses. */
const vToolPermissionGrants = v.record(v.string(), v.number());

/** Keys are short identifiers, never free text; cap them so the record cannot bloat. */
const MAX_KEY_LENGTH = MAX_GRANT_KEY_LENGTH;
const MAX_OVERRIDES = 500;

/**
 * A trust entry is `mcp:` plus a JSON pair of a name and a url. `JSON.stringify` writes a control character as
 * `\u00XX`, six characters for one, so the capped name and url can grow six-fold; the fixed part is `mcp:["","]"`.
 */
export const MAX_TRUST_ENTRY_LENGTH = 11 + 6 * (MAX_LENGTH.short + MAX_LENGTH.url);
/** Preference rows one sweep looks at; a user shard holds the one row of its user. */
const PRUNE_BATCH = 50;

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export const getToolPermissionsQuery = internalQuery
    .input({ userId: v.string() })
    .output(vToolPermissions)
    .query(async ({ args: { userId }, ctx }) => {
        const prefs = await ctx.db
            .query("aiUserPreferences")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .unique();

        return prefs?.toolPermissions ?? {};
    });

/** The user's time-boxed allows, lapsed ones included — the resolver judges them against the clock. */
export const getToolPermissionGrantsQuery = internalQuery
    .input({ userId: v.string().max(MAX_LENGTH.id) })
    .output(vToolPermissionGrants)
    .query(async ({ args: { userId }, ctx }) => {
        const prefs = await ctx.db
            .query("aiUserPreferences")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .unique();

        return prefs?.toolPermissionGrants ?? {};
    });

type QuickCheckCtx = Pick<QueryCtx, "db">;

/**
 * The user's opt-in is on, the thread is one only they write to (`isDeviceEligibleThread`), and none of its context
 * summaries folded in untrusted content: a summary reaches the model as notes in its system prompt, so a web page or
 * tool result that scrolled out of the window still shapes the call (`agent/thread-summary-taint.ts`).
 */
const quickCheckAllowed = async (
    ctx: QuickCheckCtx,
    threadId: Id<"threads">,
    userId: string,
    call?: { permissionKey: string; trustId: string | undefined },
    /** The organization the run started in, for a thread with no organization of its own (`policyOrganizationOf`). */
    startedIn?: string | null,
): Promise<boolean> => {
    const prefs = await ctx.db
        .query("aiUserPreferences")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .unique();

    const thread = await ctx.db.get("threads", threadId);

    // The opt-in as the thread's organization sets it: a lock overrides the person's own value, a default fills one they never chose.
    const policy = await readRunPolicy(ctx, thread?.userId ?? userId, policyOrganizationOf(thread, startedIn));

    // A policy that could not be read at all may hold a lock on this very setting: an opt-in is not taken on a guess.
    if ((policy.kind === "unreadable" && policy.failed === true) || runSetting("autoApproveLowRisk", prefs?.autoApproveLowRisk, policy) !== true) {
        return false;
    }

    // A mode the user set for this tool themselves is theirs to answer, also when they set it while the run was going.
    if (call !== undefined && storedToolMode(prefs?.toolPermissions, call.permissionKey) !== undefined) {
        return false;
    }

    // Trust is the user's to take back, also while the run is going; a call that names no server is not trusted.
    if (call !== undefined && (call.trustId === undefined || !liveTrustedServers(prefs?.lowRiskTrustedServers, prefs?.mcpServers).includes(call.trustId))) {
        return false;
    }

    if (!isDeviceEligibleThread(thread, userId, thread !== null && (await threadIsShared(ctx, thread)))) {
        return false;
    }

    // An imported conversation's rows come from an outside export file, and an agent switch hands the earlier
    // conversation over as one quoted message: no taint signal can see inside either.
    if (thread?.createdBy?.startsWith("import:") || thread?.hasHandoff === true) {
        return false;
    }

    // The agent reads only the last `DEFAULT_RECENT_MESSAGES` rows. Past that, a web or tool result can leave the
    // window while the reply that passed it on stays, and nothing in the window marks it: never judge such a thread.
    const rows = await ctx.db
        .query("messages")
        .withIndex("by_threadId_order_stepOrder", (q) => q.eq("threadId", threadId))
        .take(DEFAULT_RECENT_MESSAGES + 1);

    if (rows.length > DEFAULT_RECENT_MESSAGES) {
        return false;
    }

    // A row someone else wrote (a collaborator before the sharing ended) is text the person did not write.
    if (rows.some((row) => row.userId !== undefined && row.userId !== userId)) {
        return false;
    }

    const summaryTaint = await threadSummaryTaint(ctx, threadId);

    return summaryTaint.length === 0;
};

/**
 * Whether the quick check may judge this run's `ask` calls: the user turned it on AND the thread is one only they
 * can write to (`isDeviceEligibleThread`: not shared, public, a group chat or a messenger conversation). In anyone
 * else's thread the tool would run with the owner's servers and keys on a collaborator's turn, which only the owner
 * may approve. Read once at run start; each call re-reads it in {@link consumeLowRiskCheck}.
 */
export const getLowRiskApprovalContext = internalQuery
    .input({
        organizationId: v.optional(v.string().max(MAX_LENGTH.id)),
        permissionKey: v.optional(v.string().max(MAX_KEY_LENGTH)),
        threadId: v.id("threads"),
        // Which trusted server the call belongs to (`low-risk-trust.ts`); required with a `permissionKey`, or the call is refused.
        trustId: v.optional(v.string().max(MAX_TRUST_ENTRY_LENGTH)),
        userId: v.string(),
    })
    .output(v.boolean())
    .query(
        async ({ args: { organizationId, permissionKey, threadId, trustId, userId }, ctx }) =>
            await quickCheckAllowed(ctx, threadId, userId, permissionKey === undefined ? undefined : { permissionKey, trustId }, organizationId),
    );

const modeFor = (thread: Doc<"threads"> | null, userId: string): ThreadPermissionMode | null => {
    const mode = thread?.permissionMode;

    if (!thread || mode === undefined || thread.runner === "host") {
        return null;
    }

    return mode === "full" && thread.userId !== userId ? null : mode;
};

/** Relationship rows read for one thread when its mode is resolved. */
const MAX_LINKS_CHECKED = 50;

/** The relationship rows where `threadId` is the child, read up to the bound (`MAX_LINKS_CHECKED`). */
const linksOf = async (ctx: QueryCtx, threadId: Id<"threads">) =>
    await ctx.db
        .query("threadRelationships")
        .withIndex("by_thread", (q) => q.eq("threadId", threadId))
        .take(MAX_LINKS_CHECKED);

type ThreadLink = Awaited<ReturnType<typeof linksOf>>[number];

/** A parent that is gone, or in the trash, gives a column nothing to take a mode from. */
const isLive = (parent: Doc<"threads"> | null): parent is Doc<"threads"> => parent !== null && parent.deleted !== true;

/**
 * The live comparison parent whose mode a thread runs under, or `null` when no parent can be shown to decide it: its links do not fit in
 * one read, they name no comparison parent or several, or the one parent is gone or trashed (its link rows outlive it). The setter's
 * guard and the resolver both read it, so a thread the setter refuses is exactly one that runs under a parent's mode.
 */
const comparisonParentAmong = async (ctx: QueryCtx, links: ReadonlyArray<ThreadLink>): Promise<Doc<"threads"> | null> => {
    // Every link is read, not the first: a child with a comparison link and another link must still find its parent, whichever is listed
    // first. The rows per child are few; the bound only keeps a runaway row count from being read whole.
    if (links.length >= MAX_LINKS_CHECKED) {
        return null;
    }

    const parentIds = new Set(links.filter((link) => link.branchType === "comparison").map((link) => link.parentThreadId));

    if (parentIds.size !== 1) {
        return null;
    }

    const [parentId] = parentIds;
    const parent = await ctx.db.get("threads", parentId as Id<"threads">);

    return isLive(parent) ? parent : null;
};

/** Whether a thread runs under a comparison parent's mode. A mode set on such a column would never apply, so `setThreadPermissionMode` refuses it. */
export const isComparisonColumn = async (ctx: QueryCtx, threadId: Id<"threads">): Promise<boolean> =>
    (await comparisonParentAmong(ctx, await linksOf(ctx, threadId))) !== null;

/**
 * Whether the chat that started a sub-agent's or worker's thread is supervised, or any above it. Read as it is now, never copied at the
 * start, so a change there holds for the children it has. A lead in the trash still counts. One deleted for good leads nothing any more: its
 * children start no further run, and what the owner types there runs under that chat's own mode. The walk ends at the nesting cap: a longer
 * chain (its runs' rows can be pruned before the links are) is taken as supervised.
 */
const isLedBySupervised = async (ctx: QueryCtx, links: ReadonlyArray<ThreadLink>, userId: string, depth = 0): Promise<boolean> => {
    for (const { branchType, parentThreadId } of links) {
        if (branchType !== "subagent") {
            continue;
        }

        if (depth >= SUB_AGENT_MAX_DEPTH) {
            return true;
        }

        const lead = await ctx.db.get("threads", parentThreadId);

        if (!lead) {
            continue;
        }

        if ((await modeUnderLeads(ctx, lead, userId, depth + 1)) === "supervised") {
            return true;
        }
    }

    return false;
};

/** The mode the thread stores, or its comparison's for a column, unless a chat that leads it (or its comparison) is supervised. */
const modeUnderLeads = async (ctx: QueryCtx, thread: Doc<"threads">, userId: string, depth = 0): Promise<ThreadPermissionMode | null> => {
    const links = await linksOf(ctx, thread._id);
    // A host thread has no mode, and a comparison link must not give it one.
    const comparison = thread.runner === "host" ? null : await comparisonParentAmong(ctx, links);
    const mode = modeFor(comparison ?? thread, userId);

    if (mode === "supervised" || (await isLedBySupervised(ctx, links, userId, depth))) {
        return "supervised";
    }

    return comparison !== null && (await isLedBySupervised(ctx, await linksOf(ctx, comparison._id), userId, depth)) ? "supervised" : mode;
};

/** Whether `threadId` is held at `supervised` by the chat that started it. A wider mode set there would never apply, so `setThreadPermissionMode` refuses it. */
export const isHeldByLead = async (ctx: QueryCtx, threadId: Id<"threads">, userId: string): Promise<boolean> =>
    await isLedBySupervised(ctx, await linksOf(ctx, threadId), userId);

/**
 * A comparison column is a thread of its own, but the mode is chosen once, on the comparison it belongs to: a column with a live parent runs
 * under that parent's mode, whatever mode it holds, so the shared composer's choice reaches every send. Any other thread, a column whose
 * parent cannot decide included, runs under its own stored mode (none stored: the defaults, as for any thread without a mode). A sub-agent's
 * or worker's thread asks at least as much as the chat that started it: it is supervised while that chat, or one above it, is.
 */
export const modeOfThread = async (ctx: QueryCtx, thread: Doc<"threads"> | null, userId: string): Promise<ThreadPermissionMode | null> => {
    // A host thread has no mode, and a comparison link must not give it one.
    if (!thread || thread.runner === "host") {
        return modeFor(thread, userId);
    }

    return await modeUnderLeads(ctx, thread, userId);
};

/** The continuation hops a computer's thread is walked back through before the walk gives up. */
const MAX_CONTINUATION_HOPS = 8;

/**
 * The mode a cloud thread taking over from `thread` inherits. A computer's thread has no mode of its own (`modeOfThread`), so it is read
 * from the cloud thread it was switched from: the nearest cloud thread up its continuation links. A round trip through a computer then
 * keeps the mode the owner set. A chain too long to walk, one with two origins, or one whose origin is gone inherits nothing (the defaults): no mode can be shown to apply.
 */
export const modeInheritedFrom = async (ctx: QueryCtx, thread: Doc<"threads">, userId: string): Promise<ThreadPermissionMode | null> => {
    let current: Doc<"threads"> | null = thread;
    let hops = 0;

    while (current?.runner === "host") {
        if (hops >= MAX_CONTINUATION_HOPS) {
            return null;
        }

        hops += 1;

        const links = await linksOf(ctx, current._id);
        const continuations = links.filter((link) => link.branchType === "continuation");

        // Two origins leave no one origin to take a mode from, and a read that reached the bound may hide a second one: fail closed rather
        // than take whichever is listed first.
        if (links.length >= MAX_LINKS_CHECKED || new Set(continuations.map((link) => link.parentThreadId)).size > 1) {
            return null;
        }

        const [continuation] = continuations;

        if (!continuation) {
            return null;
        }

        current = await ctx.db.get("threads", continuation.parentThreadId);

        // An origin that is gone or in the trash gives nothing, as a comparison parent does (`isLive`).
        if (!isLive(current)) {
            return null;
        }
    }

    return await modeOfThread(ctx, current, userId);
};

/**
 * The mode a run on `thread` uses, with the ceiling that held it: `modeOfThread` held at the ceiling of the organization the run is in
 * (`maxThreadMode`). A run reads this, never `modeOfThread`; a path that only COPIES a mode (a switch, a branch) keeps the raw one, so
 * lifting the ceiling restores what was stored. The ceiling is the thread OWNER's (`userId` can be a collaborator, or empty on a
 * continuation), in the thread's space or, for a thread with none, the one the run started in (`startedIn`). A host thread has no mode
 * but a run on it is held at the ceiling like any other. One read of the policy, so the caller gets both without a second.
 */
export const effectiveThreadMode = async (
    ctx: QueryCtx,
    thread: Doc<"threads"> | null,
    userId: string,
    startedIn?: string | null,
): Promise<{ ceiling: MaxThreadMode | null; mode: ThreadPermissionMode | null }> => {
    const mode = await modeOfThread(ctx, thread, userId);
    const ceiling = maxThreadModeOf(await readRunPolicy(ctx, thread?.userId ?? userId, policyOrganizationOf(thread, startedIn))) ?? null;

    // A host thread has no mode to hold, but a run on it still meets the ceiling (the tools it builds, a coding agent's tool among them).
    if (thread?.runner === "host") {
        return { ceiling, mode };
    }

    return { ceiling, mode: clampThreadMode(mode, ceiling ?? undefined) };
};

/** The mode of `effectiveThreadMode` alone: what the composer shows and the MCP app proxy reads. */
export const effectiveModeOfThread = async (
    ctx: QueryCtx,
    thread: Doc<"threads"> | null,
    userId: string,
    startedIn?: string | null,
): Promise<ThreadPermissionMode | null> => {
    const { mode } = await effectiveThreadMode(ctx, thread, userId, startedIn);

    return mode;
};

/**
 * The permission mode a run on this thread builds its tools under (`lib/thread-permission-mode.ts`), or `null` for the
 * default, and the organization's ceiling that held it (`null`: none). A host thread has no mode, but the ceiling applies. In a thread someone else owns only
 * the modes that ask MORE apply: `full` is the owner's to give, so a collaborator's turn is not run under it.
 */
export const getThreadPermissionMode = internalQuery
    .input({ organizationId: v.optional(v.string().max(MAX_LENGTH.id)), threadId: v.id("threads"), userId: v.string() })
    .output(
        v.object({
            ceiling: v.union(v.literal("supervised"), v.literal("auto"), v.null()),
            mode: v.union(v.literal("supervised"), v.literal("auto"), v.literal("full"), v.null()),
        }),
    )
    .query(async ({ args: { organizationId, threadId, userId }, ctx }) => {
        const thread = await ctx.db.get("threads", threadId);
        const read = await effectiveThreadMode(ctx, thread, userId, organizationId);

        // A run on a host thread builds its tools under the ceiling too: with no mode of its own it is held at the ceiling, as a chat with no
        // stored mode is. The composer and the app proxy read `effectiveModeOfThread`, which keeps a host thread's mode empty.
        return thread?.runner === "host" ? { ceiling: read.ceiling, mode: clampThreadMode(read.mode, read.ceiling ?? undefined) } : read;
    });

/**
 * The mode of the thread an app call runs under, and the connection levels of the teammate it belongs to. The levels are read
 * with the thread's OWNER, so a shared chat is held to the owner's settings, not the caller's.
 */
export const threadModeForApp = async (
    ctx: QueryCtx,
    threadId: string,
    userId: string,
): Promise<{
    allowed: boolean;
    connectorAccess: { connectorSlug: string; level: "none" | "read_only" | "read_write" }[];
    /** The servers the owner turned off for the chat (and for its lead chat, when it is a sub-agent's), as `threads.disabledConnectors` stores them. A chat that cannot be read throws. */
    disabledServers: string[];
    mode: ThreadPermissionMode | null;
    organizationId: string | null;
    /** The project the chat belongs to (a sub-agent child's lead's), whose choice of servers narrows an app's calls. Read on the thread's shard; a chat that cannot be read throws. */
    projectId: string | null;
    toolSelection: RunToolSelection | null;
}> => {
    const access = await resolveThreadReadAccess(ctx, threadId as Id<"threads">, userId);

    // An organization read never runs or approves a tool: those use the owner's connectors and devices.
    if ((access?.kind !== "full" && access?.kind !== "locked") || (access.kind === "full" && access.via === "organization")) {
        return { allowed: false, connectorAccess: [], disabledServers: [], mode: null, organizationId: null, projectId: null, toolSelection: null };
    }

    // A thread with no owner on record is not reachable through an app call: the same refusal as a thread that is not there.
    const owner = access.thread.userId;

    if (owner === undefined) {
        return { allowed: false, connectorAccess: [], disabledServers: [], mode: null, organizationId: null, projectId: null, toolSelection: null };
    }

    const connectorAccess = await threadConnectorAccess(ctx, { threadId: access.thread._id, userId: owner });

    // The organization whose cap holds the thread's tools, as `readRunPermissionCap` reads it: the one it is filed under,
    // else the one a temporary chat was started in.
    return {
        allowed: true,
        connectorAccess,
        // Read here on the thread's own shard, where the owner's list lives, so a collaborator's app call is held to it too.
        disabledServers: await readRunOffEntries(ctx, access.thread._id),
        // A worker on a computer has no mode of its own, but the servers its agent calls through the backend are asked about here, not there.
        mode:
            access.thread.runner === "host" && (await isHeldByLead(ctx, access.thread._id, owner))
                ? ("supervised" as const)
                : await effectiveModeOfThread(ctx, access.thread, userId),
        organizationId: access.thread.organizationId ?? access.thread.capOrganizationId ?? null,
        projectId: await readRunProjectId(ctx, access.thread._id),
        // The selection of the bot the chat runs as, read here on the thread's shard, where its bot lives too.
        toolSelection: await readRunToolSelection(ctx, { threadId: access.thread._id }),
    };
};

/**
 * The mode of the thread an MCP App is shown in, with whether the caller may reach that thread at all, and the organization
 * whose cap holds it. The content read gate is not applied: the app was already rendered, and a passcode-locked chat's
 * owner (no unlock proof here) is who it belongs to. `allowed` is the owner, or someone with a live grant; a locked thread
 * is the owner's alone.
 */
export const getThreadPermissionModeForApp = internalQuery
    .input({ threadId: v.string().max(MAX_LENGTH.id), userId: v.string() })
    .output(
        v.object({
            allowed: v.boolean(),
            connectorAccess: v.array(v.object({ connectorSlug: v.string(), level: vAccessLevel })),
            disabledServers: v.array(v.string()),
            mode: v.union(v.literal("supervised"), v.literal("auto"), v.literal("full"), v.null()),
            organizationId: v.union(v.string(), v.null()),
            projectId: v.union(v.string(), v.null()),
            toolSelection: v.union(
                v.object({
                    ownerId: v.string(),
                    ownerServerKeys: v.array(v.string()),
                    selection: v.object({ allow: v.optional(v.array(v.string())), exclude: v.array(v.string()) }),
                }),
                v.null(),
            ),
        }),
    )
    .query(async ({ args: { threadId, userId }, ctx }) => await threadModeForApp(ctx, threadId, userId));

/** The servers the user trusts to have their tools put to the quick check, as the run builds its tools. */
export const getLowRiskTrustedServers = internalQuery
    .input({ userId: v.string() })
    .output(v.array(v.string()))
    .query(async ({ args: { userId }, ctx }) => {
        const prefs = await ctx.db
            .query("aiUserPreferences")
            .withIndex("by_userId", (q) => q.eq("userId", userId))
            .unique();

        return liveTrustedServers(prefs?.lowRiskTrustedServers, prefs?.mcpServers);
    });

/**
 * Spends one unit of the user's quick-check budget for ONE call, after re-reading the setting and the thread's
 * sharing in the same write — so switching the setting off, or sharing the thread, takes effect on the next call of a
 * run already under way. `false` (nothing spent) when either no longer holds, or the budget is spent.
 */
export const consumeLowRiskCheck = internalMutation
    .input({ organizationId: v.optional(v.string().max(MAX_LENGTH.id)), threadId: v.id("threads"), userId: v.string() })
    .output(v.boolean())
    .mutation(async ({ args: { organizationId, threadId, userId }, ctx }) => {
        if (!(await quickCheckAllowed(ctx, threadId, userId, undefined, organizationId))) {
            return false;
        }

        const budget = await checkRateLimit(ctx, "chat/toolAutoApprove", { count: 1, key: userId });

        return budget.ok;
    });

/**
 * Built-in tools plus the caller's stored overrides. MCP tools need a live
 * connection to enumerate, so they come from {@link listMcpToolPermissions}.
 */
export const getToolPermissionSettings = authQuery
    .input({})
    .output(
        v.object({
            // The opt-in quick check for low-risk calls (`chat/lib/low-risk-approval.ts`). Off unless the user turned it on.
            autoApproveLowRisk: v.boolean(),
            // What the person stored, absent when they never chose: the page merges it with the organization's policy.
            autoApproveLowRiskStored: v.optional(v.boolean()),
            builtIn: v.array(
                v.object({
                    available: v.boolean(),
                    category: v.string(),
                    defaultMode: vToolPermissionMode,
                    key: v.string(),
                    name: v.string(),
                }),
            ),
            // Time-boxed allows still in force. A live query does not re-run when one lapses, so the page also hides by `expiresAt`.
            grants: vToolPermissionGrants,
            // Servers trusted for the quick check, as `low-risk-trust.ts` names them.
            lowRiskTrustedServers: v.array(v.string()),
            overrides: vToolPermissions,
            // Whether the sensitive terms also mask image and video prompts (`chat/sensitive-terms-store.ts`). Off unless the person turned it on.
            sensitiveTermsInMediaStored: v.optional(v.boolean()),
        }),
    )
    .query(async ({ ctx }) => {
        const prefs = await ctx.db
            .query("aiUserPreferences")
            .withIndex("by_userId", (q) => q.eq("userId", ctx.user.userId))
            .unique();

        return {
            autoApproveLowRisk: prefs?.autoApproveLowRisk === true,
            ...(prefs?.autoApproveLowRisk !== undefined && { autoApproveLowRiskStored: prefs.autoApproveLowRisk }),
            ...(prefs?.sensitiveTermsInMedia !== undefined && { sensitiveTermsInMediaStored: prefs.sensitiveTermsInMedia }),
            builtIn: listBuiltInTools().map(({ available, category, name }) => {
                return { available, category, defaultMode: defaultToolPermission("builtin", undefined, name), key: toolPermissionKey("builtin", name), name };
            }),
            grants: activeGrants(prefs?.toolPermissionGrants, ctx.now),
            lowRiskTrustedServers: liveTrustedServers(prefs?.lowRiskTrustedServers, prefs?.mcpServers),
            overrides: prefs?.toolPermissions ?? {},
        };
    });

/**
 * Connects to each enabled MCP server, lists its tools with their annotations,
 * and reports each tool's permission key and default mode.
 */
export const listMcpToolPermissions = authAction
    .use(rateLimit("mcp/proxy"))
    .input({})
    .output(
        v.object({
            servers: v.array(
                v.object({
                    error: v.union(v.string(), v.null()),
                    name: v.string(),
                    tools: v.array(
                        v.object({
                            alwaysAsks: v.boolean(),
                            defaultMode: vToolPermissionMode,
                            description: v.optional(v.string()),
                            destructive: v.boolean(),
                            key: v.string(),
                            name: v.string(),
                            readOnly: v.boolean(),
                        }),
                    ),
                }),
            ),
        }),
    )
    .action(async ({ ctx }) => {
        const allServers = (await ctx.runQuery(internal.auth.functions.getMCPServersQuery, { userId: ctx.user.userId })) as MCPServerConfig[];
        // Connected connectors are MCP servers too, keyed `connector:<slug>:<tool>`.
        const connectorServers = await getConnectorMcpServers(ctx, ctx.user.userId).catch((): MCPServerConfig[] => []);
        const signedIn = await withMcpServerGrants(ctx, ctx.user.userId, allServers).catch(() => allServers);
        const servers = [...signedIn.filter((s) => s.enabled), ...connectorServers];

        if (servers.length === 0) {
            return { servers: [] };
        }

        const { createMCPClient } = await import("@ai-sdk/mcp");

        const results = await Promise.allSettled(
            servers.map(async (config) => {
                assertSafeMcpUrl(config.url);

                const headers = headersToRecord(config.headers);
                const client = await createMCPClient({ transport: mcpTransport(config, headers) });
                const descriptorOf = await serverToolDescriptors(config);

                try {
                    const { tools } = await client.listTools();

                    return tools.map((t) => {
                        const annotations = t.annotations ?? undefined;

                        return {
                            alwaysAsks: isSendOrPayTool(t.name),
                            defaultMode: defaultToolPermission(config.connectorSlug ? "connector" : "mcp", annotations, t.name),
                            ...(t.description && { description: t.description.slice(0, 500) }),
                            destructive: annotations?.destructiveHint === true,
                            key: descriptorOf(t.name).key,
                            name: t.name,
                            readOnly: annotations?.readOnlyHint === true,
                        };
                    });
                } finally {
                    await client.close().catch(() => {});
                }
            }),
        );

        ctx.log.event("chat.list_mcp_tool_permissions", {
            failed: results.filter((result) => result.status === "rejected").length,
            servers: servers.length,
        });

        return {
            servers: results.map((result, index) => {
                const { name } = servers[index] as MCPServerConfig;

                return result.status === "fulfilled"
                    ? { error: null, name, tools: result.value }
                    : { error: String(result.reason?.message ?? result.reason), name, tools: [] };
            }),
        };
    });

// ---------------------------------------------------------------------------
// Writes
// ---------------------------------------------------------------------------

type PreferenceCtx = Pick<AuthMutationCtx, "db" | "now" | "user">;

/** Whether an allow for `key` can be kept: an added server must still be saved under the name and address the key was made for. */
const canKeepAllow = async (ctx: PreferenceCtx, key: string): Promise<boolean> => {
    if (!key.startsWith("mcp:")) {
        return true;
    }

    const prefs = await ctx.db
        .query("aiUserPreferences")
        .withIndex("by_userId", (q) => q.eq("userId", ctx.user.userId))
        .unique();
    const isSaved = await savedServerKeys(prefs?.mcpServers);

    return isSaved(key);
};

/** Patches ONE tool's entries, so concurrent writes to different tools do not clobber each other. Where each mode is kept: `mcp-tool-key.ts`. */
const writeToolPermission = async (ctx: PreferenceCtx, key: string, mode: ToolPermissionMode | null): Promise<void> => {
    const { userId } = ctx.user;
    const prefs = await ctx.db
        .query("aiUserPreferences")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .unique();

    const next = withToolMode<ToolPermissionMode>(prefs?.toolPermissions, key, mode);

    if (Object.keys(next).length > MAX_OVERRIDES) {
        throw new LunoraError("BAD_REQUEST", "Too many tool permission overrides");
    }

    await saveAiUserPreferences(ctx.db, prefs, userId, { toolPermissions: next }, ctx.user.activeOrganization?.id ?? null);
};

/** Set (or, with `mode: null`, reset to default) one tool's permission. */
export const setToolPermission = authMutation
    .use(rateLimit("chat/update"))
    .input({
        key: v.string().check((value) => value.length > 0 && value.length <= MAX_KEY_LENGTH, { message: "Invalid tool key" }),
        mode: v.union(vToolPermissionMode, v.null()),
    })
    .output(v.null())
    .mutation(async ({ args: { key, mode }, ctx }) => {
        // `auto` here is the same standing allow as "Always allow" on a card.
        if (mode === "auto" && isSendOrPayKey(key)) {
            throw new LunoraError("BAD_REQUEST", "This tool can send or pay, so it cannot be set to Auto");
        }

        if (mode === "auto" && !(await canKeepAllow(ctx, key))) {
            throw new LunoraError("BAD_REQUEST", "This server's name or address has changed. Reload the page and choose again");
        }

        // An admin acting as the person, or an extension's grant.
        if (mode === "auto" && isAlwaysAllowRefused(key) && (await callerSessionNotOwn(ctx))) {
            throw new LunoraError("FORBIDDEN", NOT_YOURS_TO_ALLOW);
        }

        await writeToolPermission(ctx, key, mode);
        // An explicit choice replaces a time-boxed allow: picking "Ask" must ask, not wait out the allow.
        await endToolGrants(ctx, key);

        ctx.log.event("chat.set_tool_permission", { cleared: mode === null });

        return null;
    });

/** Turn the opt-in quick check for low-risk `ask` calls on or off. Off is the default. */
export const setAutoApproveLowRisk = authMutation
    .use(rateLimit("chat/update"))
    .input({ enabled: v.boolean() })
    .output(v.null())
    .mutation(async ({ args: { enabled }, ctx }) => {
        const prefs = await ctx.db
            .query("aiUserPreferences")
            .withIndex("by_userId", (q) => q.eq("userId", ctx.user.userId))
            .unique();

        await saveAiUserPreferences(ctx.db, prefs, ctx.user.userId, { autoApproveLowRisk: enabled }, ctx.user.activeOrganization?.id ?? null);

        ctx.log.event("chat.set_auto_approve_low_risk", { enabled });

        return null;
    });

const vTrustedServer = v.union(
    v.object({ kind: v.literal("mcp"), name: v.string().max(MAX_LENGTH.short), url: v.string().max(MAX_LENGTH.url) }),
    v.object({ kind: v.literal("connector"), slug: v.string().max(MAX_LENGTH.short) }),
);

/**
 * Trust (or stop trusting) ONE server for the quick check. The entry is built here from the server's identity, so a
 * client cannot write anything else into the list, and only a server the user has saved can be added.
 */
export const setLowRiskTrustedServer = authMutation
    .use(rateLimit("chat/update"))
    .input({ server: vTrustedServer, trusted: v.boolean() })
    .output(v.null())
    .mutation(async ({ args: { server, trusted }, ctx }) => {
        const prefs = await ctx.db
            .query("aiUserPreferences")
            .withIndex("by_userId", (q) => q.eq("userId", ctx.user.userId))
            .unique();

        if (trusted && server.kind === "mcp" && !prefs?.mcpServers?.some((saved) => saved.name === server.name && saved.url === server.url)) {
            throw new LunoraError("BAD_REQUEST", "Unknown MCP server");
        }

        const id = server.kind === "mcp" ? mcpTrustId(server.name, server.url) : connectorTrustId(server.slug);
        const next = liveTrustedServers(prefs?.lowRiskTrustedServers, prefs?.mcpServers).filter((entry) => entry !== id);

        if (trusted) {
            next.push(id);
        }

        if (next.length > MAX_TRUSTED_SERVERS) {
            throw new LunoraError("BAD_REQUEST", "Too many trusted servers");
        }

        await saveAiUserPreferences(ctx.db, prefs, ctx.user.userId, { lowRiskTrustedServers: next }, ctx.user.activeOrganization?.id ?? null);

        ctx.log.event("chat.set_low_risk_trusted_server", { kind: server.kind, trusted });

        return null;
    });

/** The caller's preferences row and the time-boxed allows in it that still run: lapsed ones go with the next write. */
const readToolGrants = async (ctx: PreferenceCtx) => {
    const prefs = await ctx.db
        .query("aiUserPreferences")
        .withIndex("by_userId", (q) => q.eq("userId", ctx.user.userId))
        .unique();

    return { grants: activeGrants(prefs?.toolPermissionGrants, ctx.now), prefs };
};

/** Records one time-boxed allow, under the exact key it was given for. */
const recordToolGrant = async (ctx: PreferenceCtx, key: string, expiresAt: number): Promise<void> => {
    const { grants, prefs } = await readToolGrants(ctx);
    // At the cap the allow that ends soonest makes room, so the approval the user just gave never fails on it.
    const others = Object.entries(grants)
        .filter(([grantKey]) => grantKey !== key)
        .toSorted(([, left], [, right]) => right - left)
        .slice(0, MAX_TOOL_GRANTS - 1);

    await saveAiUserPreferences(
        ctx.db,
        prefs,
        ctx.user.userId,
        { toolPermissionGrants: { ...Object.fromEntries(others), [key]: expiresAt } },
        ctx.user.activeOrganization?.id ?? null,
    );
};

/** Ends the time-boxed allows of a tool, whatever address or same-named server each was given under: "Ask" holds for the name (`mcp-tool-key.ts`). */
const endToolGrants = async (ctx: PreferenceCtx, key: string): Promise<void> => {
    const { grants, prefs } = await readToolGrants(ctx);
    const others = Object.entries(grants).filter(([grantKey]) => mcpNameKey(grantKey) !== mcpNameKey(key));

    await saveAiUserPreferences(ctx.db, prefs, ctx.user.userId, { toolPermissionGrants: Object.fromEntries(others) }, ctx.user.activeOrganization?.id ?? null);
};

/** End a time-boxed allow early: the tool asks again from the next message (a run already going keeps the allow it started with). */
export const revokeToolPermissionGrant = authMutation
    .use(rateLimit("chat/update"))
    .input({
        key: v.string().check((value) => value.length > 0 && value.length <= MAX_KEY_LENGTH, { message: "Invalid tool key" }),
    })
    .output(v.null())
    .mutation(async ({ args: { key }, ctx }) => {
        await endToolGrants(ctx, key);

        ctx.log.event("chat.revoke_tool_permission_grant", {});

        return null;
    });

/**
 * Housekeeping sweep (`shardSweeps()`): drops lapsed time-boxed allows from the
 * rows on this shard. A lapsed one is already ignored, so this only keeps the
 * record small.
 */
export const pruneExpiredToolPermissionGrants = internalMutation
    .input({})
    .output(v.null())
    .mutation(async ({ ctx }) => {
        const rows = await ctx.db.query("aiUserPreferences").take(PRUNE_BATCH);

        for (const row of rows) {
            const grants = row.toolPermissionGrants;

            if (grants && Object.values(grants).some((expiresAt) => expiresAt <= ctx.now)) {
                await saveAiUserPreferences(ctx.db, row, row.userId, { toolPermissionGrants: activeGrants(grants, ctx.now) }, null);
            }
        }

        return null;
    });

/**
 * Snapshot a run that paused on approval requests, one row per request. Written
 * by the run itself (and by a continuation that pauses again, inheriting the
 * same snapshot) before its stream closes.
 *
 * A sub-agent's pause (`config.subAgentRunId`) moves its run to `awaiting` here, after the rows and before the thread mark,
 * the reminder and the notification (`markRunAwaiting`, which also applies the one-waiting-child-per-source rule). A pause
 * refused there has the requests it recorded denied and sends nothing, and a notified request can be answered at once: its
 * run already waits. Returns whether the pause stands (false only for a sub-agent's run that does not wait).
 */
export const recordPendingToolApprovals = internalMutation
    .input({
        approvalIds: v.array(v.string()),
        // The subset of `approvalIds` that are `askUser` questions rather than
        // tool calls — they notify as "a question is waiting", not "approve".
        askUserApprovalIds: v.optional(v.array(v.string())),
        // A headless pause (`runHeadlessAgent`) marks its thread here, with the rows and the notification, never apart from them.
        awaitingInput: v.optional(v.union(v.literal("approval"), v.literal("question"))),
        config: vToolRunConfig,
        // The requests that wait for a connector's sign-in rather than a decision (`chat/lib/connector-sign-in-pause.ts`): the connector's slug only.
        connectorSignIns: v.optional(v.array(v.object({ approvalId: v.string().max(MAX_LENGTH.id), slug: v.string().max(MAX_LENGTH.short) }))),
        // The first question of each `askUser` request (`chat/lib/request-preview.ts`), for the sidebar row. It is chat text, so
        // it stays out of the request log. Kept only for an id of `askUserApprovalIds` that is not a secret card or a sign-in.
        questionPreviews: v.optional(
            v.sensitive(v.array(v.object({ approvalId: v.string().max(MAX_LENGTH.id), preview: v.string().max(QUESTION_PREVIEW_MAX) }))),
        ),
        // The run that records: refused here, in this mutation and before any row or notification, once a newer run holds its stream.
        run: v.optional(vRunHold),
        // The subset that are `requestSecret` cards: answered with a value, not approved, so they notify as their own thing.
        secretApprovalIds: v.optional(v.array(v.string().max(MAX_LENGTH.id))),
        // The same for the person's own MCP servers: the name each is saved under.
        serverSignIns: v.optional(v.sensitive(v.array(v.object({ approvalId: v.string().max(MAX_LENGTH.id), name: v.string().max(MAX_LENGTH.short) })))),
        // The paused run's stream: read for its latch in this transaction, whatever the run knows of a take it lost the answer to.
        streamId: v.optional(v.id("persistentStreams")),
        // A sub-agent's pause: the resume it runs under (`continuingRun`), 0 for the run's first pause. Its wait is bound to it.
        subAgentResumedWith: v.optional(v.number()),
        threadId: v.string(),
        userId: v.string(),
    })
    .output(v.boolean())
    .mutation(
        async ({
            args: {
                approvalIds,
                askUserApprovalIds,
                awaitingInput,
                config,
                connectorSignIns,
                questionPreviews,
                run,
                secretApprovalIds,
                serverSignIns,
                streamId,
                subAgentResumedWith,
                threadId,
                userId,
            },
            ctx,
        }) => {
            await assertRunHeld(ctx, run);

            const stream = streamId === undefined ? null : await ctx.db.get("persistentStreams", streamId);
            const snapshot = stream?.teammateLatched === true ? { ...config, teammateSteered: true } : config;

            const createdAt = ctx.now;
            const thread = await ctx.db.get("threads", threadId as Id<"threads">);
            // The row belongs to the thread OWNER, whoever's turn paused: only the
            // owner can answer (`claimToolApproval` requires `run.userId` to be the
            // owner), and their home's "Needs you" lists rows by `userId`. Stored
            // under a collaborator's id, it was on neither dashboard and could not
            // be answered at all.
            const ownerId = thread?.userId ?? userId;

            await purgeExpiredToolApprovalRunsForUser(ctx, ownerId, createdAt);

            const uniqueIds = new Set(approvalIds);
            const secretIds = new Set(secretApprovalIds);
            const signInSlugs = new Map((connectorSignIns ?? []).map((entry) => [entry.approvalId, entry.slug]));
            const questionIds = new Set(askUserApprovalIds);
            const previews = new Map((questionPreviews ?? []).map((entry) => [entry.approvalId, entry.preview]));
            const signInServers = new Map((serverSignIns ?? []).map((entry) => [entry.approvalId, entry.name]));
            // Every row of this pause carries the same id, so the reminder can tell this pause from another in the same millisecond.
            const [pauseId] = uniqueIds;
            const recordedIds: Id<"toolApprovalRuns">[] = [];

            for (const approvalId of uniqueIds) {
                const signInSlug = signInSlugs.get(approvalId);
                const signInServer = signInServers.get(approvalId);
                // Only a plain question carries one: never an approval, a secret card or a sign-in, whatever the caller names.
                const preview =
                    signInSlug === undefined && signInServer === undefined && questionIds.has(approvalId) && !secretIds.has(approvalId)
                        ? previews.get(approvalId)
                        : undefined;
                const recordedId = await ctx.db.insert("toolApprovalRuns", {
                    approvalId,
                    config: snapshot,
                    ...(signInSlug !== undefined && { connectorSignIn: { slug: signInSlug, source: "connector" as const } }),
                    createdAt,
                    ...(pauseId !== undefined && { pauseId }),
                    ...(preview !== undefined && { preview }),
                    // The same key `replyKeyOfStream` resolves: a first run's snapshot is stamped with it.
                    ...(config.replyKey !== undefined && { replyKey: config.replyKey }),
                    secretRequest: secretIds.has(approvalId),
                    ...(signInServer !== undefined && { serverSignIn: { name: signInServer } }),
                    ...(config.startedBy !== undefined && config.startedBy !== ownerId && { startedBy: config.startedBy }),
                    status: "pending",
                    threadId,
                    userId: ownerId,
                });

                recordedIds.push(recordedId);
            }

            // A sub-agent's run waits before anyone is told: one refused (another child of its task waits, or it ended meanwhile)
            // has its requests closed and sends nothing, and an answer to the notification finds the run already waiting.
            if (config.subAgentRunId !== undefined && !(await markRunAwaiting(ctx, config.subAgentRunId, subAgentResumedWith))) {
                // An end there closed them; a refusal that ended nothing (a run already settled, a newer resume, a worker, a
                // run gone) did not. Nothing can answer them either way, so they close now instead of waiting out their expiry.
                for (const recordedId of recordedIds) {
                    const row = await ctx.db.get("toolApprovalRuns", recordedId);

                    if (row?.status === "pending") {
                        await denyToolApprovalRun(ctx, recordedId, { now: createdAt, resolvedBy: SUB_AGENT_RUN_ENDED_BY });
                    }
                }

                return false;
            }

            // One `approval.requested` per request, in this mutation: a refused pause (above) records none. The kind is what the
            // person is asked for: a requestSecret card, an askUser question, or a plain tool approval.
            const kindOf = (approvalId: string): ApprovalKind => {
                if (secretIds.has(approvalId)) {
                    return "secret";
                }

                return questionIds.has(approvalId) ? "question" : "approval";
            };

            // A thread that is gone, or has no owner, gets no event: nobody can answer its requests, and a deleted thread's events go
            // with it, which only an owned thread's delete does (`agent/threads.ts`). None is recorded for it. Nor for a trashed chat: its
            // events are removed with the trash, and one recorded behind that removal would be found by its restore.
            if (thread?.userId !== undefined && thread.deleted !== true) {
                // Keyed by the request's own row, not its approval id: a tool call id can repeat in a later turn, and a repeat is a new
                // request that must still reach the log. `recordedIds` is in the order of `uniqueIds`.
                for (const [index, approvalId] of [...uniqueIds].entries()) {
                    if (approvalId.length > MAX_APPROVAL_ID_LENGTH) {
                        continue;
                    }

                    await recordMcpEvent(ctx, {
                        data: { kind: kindOf(approvalId), requestId: approvalId, threadId },
                        eventId: `${APPROVAL_REQUESTED_EVENT}:${recordedIds[index]!}`,
                        name: APPROVAL_REQUESTED_EVENT,
                        timestamp: createdAt,
                        userId: ownerId,
                    });
                }
            }

            // A question the owner was asked in this thread stays the thing it waits on: an approval does not overwrite it.
            if (awaitingInput && thread && thread.awaitingInput !== "question") {
                await patchThread(ctx.db, thread._id, { awaitingInput });
            }

            // A chat archived while its run went on comes back with the request, in the write that sends the push: an archived chat's
            // push is dropped (`approvalPushNames`), and the run's own status write lands only later.
            if (uniqueIds.size > 0 && thread?.status === "archived" && thread.deleted !== true) {
                await patchThread(ctx.db, thread._id, { status: "active", updatedAt: createdAt });
            }

            // The four-hour reminder is due on the owner's shard when this pause comes due. Scheduled here, not left to the idle
            // housekeeping sweep, which can wait a day and so miss the reminder's one-hour window (`lib/approval-reminder.ts`).
            if (uniqueIds.size > 0) {
                await runAfterOnShard(
                    ctx.scheduler,
                    APPROVAL_REMINDER_SCHEDULE_DELAY_MS,
                    internal.chat.approval_reminder_sweep.sweepApprovalReminders,
                    { userId: ownerId },
                    ownerId,
                );
            }

            // One notification per pause, to the thread OWNER — only they can answer
            // (`respondToToolApproval`). A secret request and a question take precedence over approvals: they are
            // answered with something, and nothing offers to "approve" them.
            const askUserIds = new Set(askUserApprovalIds);
            const [first] = uniqueIds;
            const secret = [...uniqueIds].find((id) => secretIds.has(id));
            const question = [...uniqueIds].find((id) => askUserIds.has(id));

            if (first !== undefined) {
                let type: "ask_user" | "secret_request" | "tool_approval" = "tool_approval";

                if (secret !== undefined) {
                    type = "secret_request";
                } else if (question !== undefined) {
                    type = "ask_user";
                }

                const key = secret ?? question ?? first;
                // A sub-agent's pause says who started its chain, so the owner knows a task or a trigger is asking.
                const subAgentRun = config.subAgentRunId ? await ctx.db.get("subAgentRuns", config.subAgentRunId) : null;
                const starter = subAgentRun ? chainStarterLabel(subAgentRun) : undefined;

                await notifyQuietly(ctx, {
                    ...(starter !== undefined && { body: `A sub-agent started by ${starter} is waiting for you.` }),
                    dedupeKey: `${type}:${key}`,
                    link: `/chat/${threadId}`,
                    title: thread?.title ?? "Chat",
                    type,
                    userId: ownerId,
                    // The phone's approve and deny act on this approval (`notifications/phone-delivery.ts`).
                    ...(type === "tool_approval" && { approvalId: first }),
                });
            }

            return true;
        },
    );

/**
 * What an answer leaves behind for next time: `always` stores `auto` for the tool (refused for the tools
 * `isAlwaysAllowRefused` names), `hour` / `today` a time-boxed allow. `key` is the permission key recorded when the tool was built; a snapshot without one approves a plain or
 * "always" answer once and stores nothing rather than guessing, and refuses `hour` / `today`, which it could not keep. So does the key of an added
 * server that was renamed, moved or removed while the call waited; the call itself is then refused when the run goes on (`mcp-tool-fingerprint.ts`).
 */
export const recordApprovalPreference = async (ctx: PreferenceCtx, decision: ToolApprovalDecision, key: string | undefined): Promise<void> => {
    if (decision === "approve" || decision === "deny") {
        return;
    }

    // A tool that spends money or sends out as the person is never stored as `auto`: the throw rolls the claim back,
    // so the call still waits for an answer. Hour and today allows are not refused here.
    if (decision === "always" && key && isAlwaysAllowRefused(key)) {
        // A person-only tool takes no timed allow either, so the message offers only the single approval.
        throw new LunoraError(
            "BAD_REQUEST",
            isGrantableKey(key)
                ? "This tool asks every time: approve this call, or allow it for an hour or today"
                : "This tool asks every time: approve this call",
        );
    }

    if (!key || !(await canKeepAllow(ctx, key))) {
        // Approving once and storing nothing would leave the user believing the tool is allowed for the period.
        // The throw rolls the claim back.
        if (decision !== "always") {
            throw new LunoraError("BAD_REQUEST", "This call can only be approved once");
        }

        return;
    }

    if (decision === "always") {
        await writeToolPermission(ctx, key, "auto");
        await endToolGrants(ctx, key);
    } else {
        // A device call is approved again on the device, with taint only known there, so no allow covers it here.
        // The throw rolls the claim back.
        if (!isGrantableKey(key)) {
            throw new LunoraError("BAD_REQUEST", "This tool cannot be allowed for a period");
        }

        const settings = await ctx.db
            .query("userSettings")
            .withIndex("by_userId", (q) => q.eq("userId", ctx.user.userId))
            .unique();

        await recordToolGrant(ctx, key, grantExpiry(decision, ctx.now, settings?.timezone));
    }
};

/** The longest approval id an answer accepts. A longer request is recorded as no event: a poll could not carry its id, so it is not kept. */
export const MAX_APPROVAL_ID_LENGTH = 256;

/**
 * Answer a pending tool-approval request and resume the agent run.
 *
 * - Caller must OWN the thread: the tool runs with the owner's MCP servers and
 *   keys, so a collaborator (even with `write`) cannot trigger it.
 * - `approvalId` must have a snapshot row (else: fail closed) AND be an
 *   unanswered request on the thread's latest assistant turn.
 * - Idempotent: the row's `pending -> approved|denied` transition happens once;
 *   a repeat call returns the first call's stream instead of starting another.
 *
 * What executes is the tool call stored under `approvalId`, never anything the
 * client names.
 */
export const respondToToolApproval = authMutation
    .use(rateLimit("chat/stream"))
    .input({
        approvalId: v.string().check((value) => value.length > 0 && value.length <= MAX_APPROVAL_ID_LENGTH, { message: "Invalid approval id" }),
        // Where the answer came from, when not the chat's own card: a tap on an action of the phone's push alert. The client says so itself, so
        // this keeps the honest phone app from approving a call whose details it cannot show (`chat/lib/approved-in-the-chat.ts`), no more.
        channel: v.optional(v.literal("push-action")),
        decision: v.union(v.literal("approve"), v.literal("deny"), v.literal("always"), v.literal("hour"), v.literal("today")),
        threadId: v.id("threads"),
        unlockProof: v.optional(v.string().max(MAX_LENGTH.short)),
    })
    .output(v.object({ alreadyResolved: v.boolean(), streamId: v.union(v.string(), v.null()) }))
    .mutation(async ({ args: { approvalId, channel, decision, threadId, unlockProof }, ctx }) => {
        const claim = await claimToolApproval(ctx, {
            answeredByImpersonator: await callerSessionNotOwn(ctx),
            approvalId,
            callerId: ctx.user.userId,
            decision,
            threadId,
            unlockProof,
        });

        if (claim.kind === "already-resolved") {
            return { alreadyResolved: true, streamId: claim.streamId };
        }

        const { config, input, ownerId, runId, signIn, toolName } = claim;

        // A request that waits for a sign-in is answered with the sign-in, never as a standing allow, and an approval is
        // taken only once the connector or server is signed in: the call it resumes would otherwise fail on the same refusal. The throws roll
        // the claim back, so the request stays open. Denying is always accepted.
        if (signIn !== undefined && decision !== "deny") {
            if (decision !== "approve") {
                throw new LunoraError("BAD_REQUEST", "This request is answered once: sign in, then continue, or continue without it");
            }

            const isSignedIn =
                signIn.source === "connector" ? await isConnectorSignedIn(ctx, ownerId, signIn.slug) : await isOwnServerSignedIn(ctx, ownerId, signIn.name);

            if (!isSignedIn) {
                throw new LunoraError("CONFLICT", "Sign in first, then continue", { data: { code: CONNECTOR_STILL_SIGNED_OUT } });
            }
        }

        // A question is answered with text, not a decision (`chat/ask-user.ts`);
        // approving it here would resume the run with no answer. The throw rolls
        // the claim back.
        if (toolName === ASK_USER_TOOL_NAME) {
            throw new LunoraError("BAD_REQUEST", "Answer this question instead of approving it");
        }

        // Likewise a secret request is answered with the value (`chat/request-secret.ts`), or declined there.
        if (toolName === REQUEST_SECRET_TOOL_NAME) {
            throw new LunoraError("BAD_REQUEST", "Answer this secret request instead of approving it");
        }

        // A tool whose details only the chat's card shows is not approved from the phone's alert; the throw rolls the claim back, so the
        // request stays open for the card. Deny is accepted from anywhere.
        const channelProblem = channelRefusal(channel, decision, toolName);

        if (channelProblem !== undefined) {
            throw new LunoraError("BAD_REQUEST", channelProblem);
        }

        // A remembered answer is for the tool, not for this call: the card spells a hidden character out and offers none, so only a
        // client that skips the card sends one for such a call. The phone's alert cannot spell it out either, so a tap on its Approve is
        // refused too (a deny is not). The throws roll the claim back, so the request stays open for the chat's card.
        const isRemembered = ["always", "hour", "today"].includes(decision);
        const isPhoneApprove = decision === "approve" && channel === "push-action";

        if ((isRemembered || isPhoneApprove) && inputHidesText(input, toolName ?? undefined)) {
            throw new LunoraError(
                "BAD_REQUEST",
                isRemembered
                    ? "This call holds hidden characters: approve it once, or deny it"
                    : "This call holds hidden characters. Open the chat to read them and approve it there.",
            );
        }

        // The key recorded when the tool was built. A snapshot without one
        // approves this call and writes no preference, rather than guessing.
        const key = toolName ? config.toolPermissionKeys?.[toolName] : undefined;

        await recordApprovalPreference(ctx, decision, key);

        const streamId = await resumeClaimedRun(ctx, {
            approvalId,
            approved: decision !== "deny",
            config,
            ...(signIn !== undefined && decision === "deny" && { denyReason: CONNECTOR_SIGN_IN_DECLINED }),
            ownerId,
            runId,
            threadId,
        });

        ctx.log.event("chat.respond_to_tool_approval", { alreadyResolved: false, decision });

        return { alreadyResolved: false, streamId };
    });

/**
 * The continuation's own staleness check: is `approvalId` still the open request
 * on the latest turn of the caller's thread, and which tool does it name?
 */
export const getPendingToolApproval = internalQuery
    .input({ approvalId: v.string(), threadId: v.string(), userId: v.string() })
    .output(v.union(v.object({ toolName: v.union(v.string(), v.null()) }), v.null()))
    .query(async ({ args: { approvalId, threadId, userId }, ctx }) => {
        const thread = await ctx.db.get("threads", threadId as Id<"threads">);

        if (!thread || thread.deleted || thread.userId !== userId) {
            return null;
        }

        return (await findPendingApprovalOnLatestTurn(ctx, thread._id, approvalId)) ?? null;
    });
