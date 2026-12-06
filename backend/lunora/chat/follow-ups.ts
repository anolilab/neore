/**
 * Follow-ups the chat agent proposes (`chat/tools/schedule-follow-up.ts`): a reminder (a one-shot time watcher) or a recurring
 * task, created only after the person approves the exact card.
 *
 * The feature is OPT-IN (`userSettings.followUpsEnabled`, absent = off). Creation goes through the same inserters the screens and the
 * public API use (`insertTask`, `insertTrigger`), so their validation and caps apply. Everything that makes a stored prompt safe is
 * decided HERE, in the one write that creates it, never trusted from the tool: the setting, a chat that is the owner's alone, the
 * text (the form the card showed, no secret), the cap, and a claim on the tool call so a redelivered approval creates once.
 */
import { DEFAULT_CHAT_MODEL } from "@neore/ai/constants";
import { MODEL_LOOKUP } from "@neore/ai/models";
import type { Infer } from "lunorash/server";
import { v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation, internalQuery } from "../_generated/server";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { walkPath } from "../agent/branch-rows";
import { listMessagesPage } from "../agent/messages";
import { DEFAULT_RECENT_MESSAGES } from "../agent/shared";
import { attachmentTaint, threadHandoffTaint, threadSummaryTaint } from "../agent/thread-summary-taint";
import { getMemberByOrganizationAndUser } from "../auth/lib/better-auth-queries";
import { LEFT_ORGANIZATION_MESSAGE } from "../auth/lib/organization-policy";
import { mergeTaint } from "../devices/lib/taint";
import { claimOnce, hasClaim } from "../lib/claim-once";
import { loadTaskAccount, taskAccessProblem } from "../tasks/account";
import { insertTask } from "../tasks/functions";
import { isTaskModelAllowed } from "../tasks/logic";
import { insertTrigger } from "../triggers/functions";
import { historyProblem, holdsToolCall } from "./lib/follow-up-context";
import { agentCapRefusal } from "./follow-up-cap";
import { followUpProblem, parseFollowUpInstant } from "./lib/follow-up-input";
import { requestedChatRefusal } from "./lib/private-chat";

/** The claim on one tool call: a redelivered approval finds it and creates nothing more. */
const FOLLOW_UP_CLAIM_SCOPE = "agent-follow-up";

const FOLLOW_UP_CLAIM_TTL_MS = 24 * 60 * 60 * 1000;

/** Whether the person turned the feature on. OPT-IN: absent means off. */
const readFollowUpsEnabled = async (ctx: Pick<QueryCtx, "db">, userId: string): Promise<boolean> => {
    const settings = await ctx.db
        .query("userSettings")
        .withIndex("by_userId", (q) => q.eq("userId", userId))
        .unique();

    return settings?.followUpsEnabled === true;
};

const CHAT_REFUSAL = "A follow-up can be set only in a chat that is the person's alone.";

/**
 * Why `thread` cannot hold a follow-up of its owner, or `undefined`: not the owner's alone (shared, public, locked, temporary, a group
 * or messenger chat, or one an agent runs in), or a coding agent's chat on a paired computer. One rule for the offer and for the write,
 * so a chat switched to a computer between the two is refused.
 */
const followUpRefusal = async (ctx: Pick<QueryCtx, "db">, thread: Doc<"threads"> | null, userId: string, now: number): Promise<string | undefined> => {
    if (thread === null || thread.runner === "host" || (await requestedChatRefusal(ctx, thread, userId, now)) !== undefined) {
        return CHAT_REFUSAL;
    }

    return undefined;
};

/**
 * Whether a run in this chat is offered the tool: the setting is on and the chat is the owner's alone (not shared, public, locked,
 * temporary, a group or messenger chat, or one an agent runs in). Read at the start of an interactive run; a failed read offers nothing.
 */
export const followUpOffered = internalQuery
    .input({ threadId: v.id("threads"), userId: v.string() })
    .output(v.boolean())
    .query(async ({ args: { threadId, userId }, ctx }) => {
        // A guest (anonymous) account cannot hold tasks or watchers, so it is never offered the tool.
        if (!(await readFollowUpsEnabled(ctx, userId)) || taskAccessProblem(await loadTaskAccount(ctx, userId)) !== undefined) {
            return false;
        }

        const thread = await ctx.db.get("threads", threadId);

        return (await followUpRefusal(ctx, thread, userId, ctx.now)) === undefined;
    });

/**
 * The row the call being approved was proposed in, found among the thread's newest tool rows by the call's id (a call id is the model's
 * SDK's own, never its to choose), whatever its status. The model's read of the run ended at or below it: a continuation after an
 * earlier approval of the same reply saves its rows ABOVE the prompt the run's snapshot still names, so the prompt is no anchor.
 */
const proposalRow = async (ctx: MutationCtx, threadId: Id<"threads">, toolCallId: string): Promise<Doc<"messages"> | undefined> => {
    const { page } = await listMessagesPage(
        ctx,
        { order: "desc", paginationOpts: { cursor: null, numItems: DEFAULT_RECENT_MESSAGES }, threadId },
        { toolOnly: true },
    );

    return page.find((row) => holdsToolCall(row.message, toolCallId));
};

/**
 * A superset of the rows the model's recent context held when it proposed the call, from server-owned rows only. The model reads the
 * newest `DEFAULT_RECENT_MESSAGES` successful rows up to its own latest row with tool-result rows and the rest MERGED by position, so a
 * row it saw can rank below 100 once the proposal's own rows are saved (the proposal shares the prompt's position). A row in the merged
 * top N is in the top N of its own kind, so reading the newest N of each kind apart (never more than twice N rows) can only add rows.
 * The limits: it judges up to 2N rows, so it may refuse for a row the model did not see, never the other way round; it assumes the run's
 * context is the default N (`contextOptions.recentMessages`, which the interactive chat run does not change, and no run turns on the
 * context's text or vector search, whose hits would sit outside both reads). Its rows are those of every branch; the caller keeps the
 * ones on the proposal's path (`candidatesOnPath`).
 */
const rowsTheModelCouldHaveRead = async (ctx: MutationCtx, threadId: Id<"threads">, proposal: Doc<"messages">): Promise<Doc<"messages">[]> => {
    const args = {
        order: "desc" as const,
        paginationOpts: { cursor: null, numItems: DEFAULT_RECENT_MESSAGES },
        statuses: ["success" as const],
        threadId,
        upToAndIncludingMessageId: proposal._id,
    };
    const { page: plain } = await listMessagesPage(ctx, { ...args, excludeToolMessages: true });
    const { page: tool } = await listMessagesPage(ctx, args, { toolOnly: true });

    return [...plain, ...tool].toSorted((a, b) => a.order - b.order || a.stepOrder - b.stepOrder);
};

/** What the walk up the proposal's path may read: far under a transaction's limit, which the candidate rows have already used some of. */
const PATH_WALK_BYTES = 8 * 1024 * 1024;

/** The most path rows the walk visits, from the proposal down to the oldest candidate. */
const PATH_WALK_ROWS = 1000;

/**
 * The candidates that lie on the path the run read: the proposal's ancestors (the prompt's and the chain of the reply that led to the
 * proposal), as the model's own read filters its page (`agent/client/search.ts`, `contextPathIds`). A chat that was never branched has
 * every row on its one path. Rows of an edited-away or regenerated branch are not on it, so what an abandoned branch fetched or who
 * wrote there cannot refuse a follow-up proposed on the branch the person kept. `undefined` when the path cannot be established (the
 * proposal is not found at the top of the walk, or the walk was cut by its budget before the oldest candidate): the caller refuses.
 */
const candidatesOnPath = async (
    ctx: MutationCtx,
    thread: Doc<"threads">,
    proposal: Doc<"messages">,
    candidates: Doc<"messages">[],
): Promise<Doc<"messages">[] | undefined> => {
    if (!thread.activeLeafMessageId || candidates.length === 0) {
        return candidates;
    }

    const stopBelowOrder = Math.min(...candidates.map((row) => row.order));
    const meter = { limit: PATH_WALK_BYTES, used: 0 };
    const { next, rows } = await walkPath(ctx, thread._id, proposal, { limit: PATH_WALK_ROWS, meter, stopBelowOrder });

    if (rows[0]?._id !== proposal._id || (next !== null && next.order >= stopBelowOrder)) {
        return undefined;
    }

    const onPath = new Set(rows.map((row) => row._id as string));

    return candidates.filter((row) => onPath.has(row._id as string));
};

/** Rows read for the rows one call made in one chat (one expected): the index names the person, the chat and the call, so no other chat's row is in the way. */
const CALL_LOOKUP_ROWS = 20;

/**
 * Whether this call already created its automation. The claim says so for a day; the row itself says so for as long as it exists,
 * which covers an approval retried after the claim lapsed (saving its result can fail and be tried again much later), because the
 * created task or trigger carries the call's id and its chat.
 */
const createdByCall = async (ctx: MutationCtx, userId: string, threadId: string, toolCallId: string): Promise<boolean> => {
    const tasks = await ctx.db
        .query("tasks")
        .withIndex("by_user_and_source_thread_call", (q) => q.eq("userId", userId).eq("sourceThreadId", threadId).eq("sourceToolCallId", toolCallId))
        .take(CALL_LOOKUP_ROWS);
    const triggers = await ctx.db
        .query("triggers")
        .withIndex("by_userId_sourceThreadId_sourceToolCallId", (q) => q.eq("userId", userId).eq("sourceThreadId", threadId).eq("sourceToolCallId", toolCallId))
        .take(CALL_LOOKUP_ROWS);

    return [...tasks, ...triggers].some((row) => row.createdBy === "agent");
};

const vFollowUpResult = v.object({
    at: v.optional(v.number()),
    reason: v.optional(v.string()),
    status: v.union(v.literal("already_handled"), v.literal("created"), v.literal("refused")),
    taskId: v.optional(v.string()),
    triggerId: v.optional(v.string()),
});

export type FollowUpResult = Infer<typeof vFollowUpResult>;

const refused = (reason: string): FollowUpResult => {
    return { reason, status: "refused" };
};

/**
 * Creates the automation of an approved `scheduleFollowUp` call, in one transaction with its claim. `userId` and `threadId` come from
 * the run (never a client), and the input is the saved call's own. A refusal is a result the model reads and tells the person.
 */
export const createFollowUp = internalMutation
    .input({
        cron: v.optional(v.string()),
        instructions: v.string(),
        kind: v.union(v.literal("reminder"), v.literal("task")),
        threadId: v.id("threads"),
        title: v.string(),
        // A call id names one call: an empty one would be shared by every call, so none is taken.
        toolCallId: v.string().min(1).max(256),
        userId: v.string(),
        when: v.optional(v.string()),
    })
    .output(vFollowUpResult)
    .mutation(async ({ args, ctx }) => {
        const { userId } = args;
        const { now } = ctx;
        const claimKey = `${userId}:${args.threadId}:${args.toolCallId}`;

        // A claim is taken in the transaction that inserts, so a held one means this call already created its automation. Answered
        // BEFORE the checks below: they judge a NEW call (the cap now counts that automation, a reminder time may be under a
        // minute away, a summary may have been written since), and a refusal would tell the model nothing was created.
        if ((await hasClaim(ctx, FOLLOW_UP_CLAIM_SCOPE, claimKey)) || (await createdByCall(ctx, userId, args.threadId, args.toolCallId))) {
            return { status: "already_handled" };
        }

        if (!(await readFollowUpsEnabled(ctx, userId))) {
            return refused("Follow-ups are turned off. The person can turn them on in Settings.");
        }

        const accountProblem = taskAccessProblem(await loadTaskAccount(ctx, userId));

        if (accountProblem !== undefined) {
            return refused(accountProblem);
        }

        const thread = await ctx.db.get("threads", args.threadId);

        const chatProblem = await followUpRefusal(ctx, thread, userId, now);

        if (thread === null || chatProblem !== undefined) {
            return refused(chatProblem ?? CHAT_REFUSAL);
        }

        // The automation is created in the chat's organization, whose policy caps its tools: an owner who has left it since the card was
        // shown cannot create one there (a run would refuse it later), the same check a run makes (`LEFT_ORGANIZATION_MESSAGE`).
        if (thread.organizationId && !(await getMemberByOrganizationAndUser(ctx, thread.organizationId, userId, "primary"))) {
            return refused(LEFT_ORGANIZATION_MESSAGE);
        }

        // What the run READ. An approved call runs with no messages (`agent/client/tool-approval.ts`), so the evidence is the thread's
        // saved rows, which the model cannot alter, judged as of the row the call was proposed in (rows saved after it, while the card
        // waited, move nothing): see `rowsTheModelCouldHaveRead`. A file attached to a message the person sent counts as untrusted text.
        const proposed = await proposalRow(ctx, args.threadId, args.toolCallId);

        if (proposed === undefined) {
            return refused("What this chat held when the follow-up was proposed could not be read, so it cannot be judged. Ask the person to set it up again.");
        }

        const rows = await candidatesOnPath(ctx, thread, proposed, await rowsTheModelCouldHaveRead(ctx, args.threadId, proposed));

        if (rows === undefined) {
            return refused("The path this follow-up was proposed on could not be read, so it cannot be judged. Ask the person to set it up again.");
        }

        // Words someone else typed in this chat (a collaborator of a chat shared for editing, private again since) could have written the
        // request, and the owner's own check of the chat cannot see them: the row names its author (as `quickCheckAllowed` reads it).
        if (rows.some((row) => row.userId !== undefined && row.userId !== userId)) {
            return refused("Someone else wrote in this chat, and their words could have written the request. Ask the person to set it up in a new chat.");
        }

        const readProblem = historyProblem(
            rows.map((row) => row.message),
            attachmentTaint(rows).length > 0,
        );

        if (readProblem !== undefined) {
            return refused(readProblem);
        }

        // The model's notes of the older turns, and a takeover from a coding agent, were shaped by rows and attachments that are no longer
        // among the messages the tool saw. Read here, when the call is created, so a summary written while the card waited counts too.
        if (mergeTaint(await threadSummaryTaint(ctx, args.threadId), await threadHandoffTaint(ctx, args.threadId)).length > 0) {
            return refused(
                "Earlier parts of this chat were summarised from attached text or content from a page, document or earlier chat. Ask the person to set it up in a new chat.",
            );
        }

        const input = { cron: args.cron, instructions: args.instructions, kind: args.kind, title: args.title, when: args.when };
        const problem = followUpProblem(input, now);

        if (problem !== undefined) {
            return refused(problem);
        }

        const capRefusal = await agentCapRefusal(ctx, userId);

        if (capRefusal !== undefined) {
            return refused(capRefusal);
        }

        // After every refusal, in the transaction that inserts: a redelivery finds the claim and creates nothing more.
        if (!(await claimOnce(ctx, FOLLOW_UP_CLAIM_SCOPE, claimKey, FOLLOW_UP_CLAIM_TTL_MS, userId))) {
            return { status: "already_handled" };
        }

        // The chat's stored organization caps the automation's tools as it capped this run's.
        const identity = {
            agentOrigin: { sourceThreadId: args.threadId as string, sourceToolCallId: args.toolCallId },
            now,
            organizationId: thread.organizationId,
            userId,
        };

        if (args.kind === "task") {
            const { taskId } = await insertTask(ctx, identity, {
                cronExpression: args.cron,
                dependsOn: [],
                instructions: args.instructions,
                title: args.title,
            });

            ctx.log.event("chat.follow_up_created", { kind: "task" });

            return { status: "created", taskId: taskId as string };
        }

        const at = parseFollowUpInstant(args.when ?? "") ?? 0;
        // The model the chat now runs on when automations may run it, else the platform default. A switched chat keeps its creation
        // model in `model` and caches the active path's agent in `activeAgent` (`agent/agent-switch.ts`), which decides.
        const chatModel = thread.activeAgent?.model ?? thread.model;
        const model = chatModel !== undefined && isTaskModelAllowed(chatModel, (id) => MODEL_LOOKUP.get(id)) ? chatModel : DEFAULT_CHAT_MODEL;
        const { triggerId } = await insertTrigger(
            ctx,
            { ...identity, armed: true },
            { eventSource: { at, kind: "time" }, inputTemplate: args.instructions, model, name: args.title, type: "event" },
        );

        ctx.log.event("chat.follow_up_created", { kind: "reminder" });

        return { at, status: "created", triggerId: triggerId as string };
    });
