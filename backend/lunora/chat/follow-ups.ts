/**
 * Follow-ups the chat agent proposes (`chat/tools/schedule-follow-up.ts`): a reminder (a one-shot time watcher) or a recurring
 * task, created only after the person approves the exact card.
 *
 * The feature is OPT-IN (`userSettings.followUpsEnabled`, absent = off). Creation goes through the same inserters the screens and the
 * public API use (`insertTask`, `insertTrigger`), so their validation and caps apply. Everything that makes a stored prompt safe is
 * decided HERE, in the one write that creates it, never trusted from the tool: the setting, a chat that is the owner's alone, the
 * text (the form the card showed, no secret), the cap, and a claim on the tool call so a redelivered approval creates once.
 *
 * A coding agent on the person's computer proposes one through `createFollowUpFromComputer` (`acp/own-tools.ts`). Only two things differ: whose words
 * the request can come from is judged by the turn, since what such an agent read is not in the chat, and a task's runs get the public lookups alone.
 */
import { DEFAULT_CHAT_MODEL } from "@neore/ai/constants";
import { MODEL_LOOKUP } from "@neore/ai/models";
import type { Infer } from "lunorash/server";
import { v } from "lunorash/server";

import type { Doc, Id } from "../_generated/dataModel";
import { internalMutation, internalQuery } from "../_generated/server";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { NOT_OWN_WORDS, runsOnOwnWords } from "../acp/lib/own-words";
import { getMemberByOrganizationAndUser } from "../auth/lib/better-auth-queries";
import { LEFT_ORGANIZATION_MESSAGE } from "../auth/lib/organization-policy";
import { claimOnce, hasClaim } from "../lib/claim-once";
import { PUBLIC_LOOKUP_TOOLS } from "../sub-agents/logic";
import { loadTaskAccount, taskAccessProblem } from "../tasks/account";
import { insertTask } from "../tasks/functions";
import { isTaskModelAllowed } from "../tasks/logic";
import { insertTrigger } from "../triggers/functions";
import { agentCapRefusal } from "./follow-up-cap";
import { readHistoryRefusal } from "./history-refusal";
import { type FollowUpInput, followUpProblem, parseFollowUpInstant } from "./lib/follow-up-input";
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

/** Where the agent that asks runs: the cloud's tool is not for a coding agent's chat on a paired computer, and that one's is for no other. */
type Place = "cloud" | "computer";

/**
 * Why `thread` cannot hold a follow-up of its owner, or `undefined`: not the owner's alone (shared, public, locked, temporary, a group
 * or messenger chat, or one an agent runs in), or one that runs in the other place. One rule for the offer and for the write,
 * so a chat switched to a computer between the two is refused.
 */
const followUpRefusal = async (
    ctx: Pick<QueryCtx, "db">,
    thread: Doc<"threads"> | null,
    userId: string,
    now: number,
    place: Place,
): Promise<string | undefined> => {
    if (thread === null || (thread.runner === "host") !== (place === "computer") || (await requestedChatRefusal(ctx, thread, userId, now)) !== undefined) {
        return CHAT_REFUSAL;
    }

    return undefined;
};

/** Whether the person may have follow-ups at all: the setting is on, and a guest (anonymous) account cannot hold tasks or watchers. */
const mayHoldFollowUps = async (ctx: QueryCtx, userId: string): Promise<boolean> =>
    (await readFollowUpsEnabled(ctx, userId)) && taskAccessProblem(await loadTaskAccount(ctx, userId)) === undefined;

/**
 * Whether a run in this chat is offered the tool: the setting is on and the chat is the owner's alone (not shared, public, locked,
 * temporary, a group or messenger chat, or one an agent runs in). Read at the start of an interactive run; a failed read offers nothing.
 */
export const followUpOffered = internalQuery
    .input({ threadId: v.id("threads"), userId: v.string() })
    .output(v.boolean())
    .query(async ({ args: { threadId, userId }, ctx }) => {
        if (!(await mayHoldFollowUps(ctx, userId))) {
            return false;
        }

        const thread = await ctx.db.get("threads", threadId);

        return (await followUpRefusal(ctx, thread, userId, ctx.now, "cloud")) === undefined;
    });

/** The same of a coding agent's chat on the person's computer. `null`: a session with no chat yet, which may see the tool and call nothing. */
export const followUpOfferedOnComputer = internalQuery
    .input({ threadId: v.union(v.id("threads"), v.null()), userId: v.string() })
    .output(v.boolean())
    .query(async ({ args: { threadId, userId }, ctx }) => {
        if (!(await mayHoldFollowUps(ctx, userId))) {
            return false;
        }

        return threadId === null || (await followUpRefusal(ctx, await ctx.db.get("threads", threadId), userId, ctx.now, "computer")) === undefined;
    });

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

/** An approved call, as it was saved or signed. `userId` and `threadId` come from the run or the verified computer, never from a client. */
const vApprovedCall = {
    cron: v.optional(v.string()),
    instructions: v.string(),
    kind: v.union(v.literal("reminder"), v.literal("task")),
    threadId: v.id("threads"),
    timezone: v.optional(v.string()),
    title: v.string(),
    // A call id names one call: an empty one would be shared by every call, so none is taken.
    toolCallId: v.string().min(1).max(256),
    userId: v.string(),
    when: v.optional(v.string()),
};

interface ApprovedCall extends FollowUpInput {
    threadId: Id<"threads">;
    toolCallId: string;
    userId: string;
}

/**
 * Creates the automation of an approved call, in one transaction with its claim. `judgeWords` says why the request could come from words that are not the
 * person's, or `undefined`. A refusal is a result the model reads and tells the person.
 */
const createApproved = async (
    ctx: MutationCtx,
    args: ApprovedCall,
    { judgeWords, place, taskTools }: { judgeWords: (thread: Doc<"threads">) => Promise<string | undefined>; place: Place; taskTools?: ReadonlyArray<string> },
): Promise<FollowUpResult> => {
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

    const chatProblem = await followUpRefusal(ctx, thread, userId, now, place);

    if (thread === null || chatProblem !== undefined) {
        return refused(chatProblem ?? CHAT_REFUSAL);
    }

    // A chat on a computer can be held by an organization that it is not filed in, as the admission of its agent's calls reads it (`organization-cap.ts`).
    const organizationId = place === "computer" ? thread.organizationId || thread.capOrganizationId : thread.organizationId;

    // The automation is created in the chat's organization, whose policy caps its tools: an owner who has left it since the card was
    // shown cannot create one there (a run would refuse it later), the same check a run makes (`LEFT_ORGANIZATION_MESSAGE`).
    if (organizationId && !(await getMemberByOrganizationAndUser(ctx, organizationId, userId, "primary"))) {
        return refused(LEFT_ORGANIZATION_MESSAGE);
    }

    const wordsRefusal = await judgeWords(thread);

    if (wordsRefusal !== undefined) {
        return refused(wordsRefusal);
    }

    const input = { cron: args.cron, instructions: args.instructions, kind: args.kind, timezone: args.timezone, title: args.title, when: args.when };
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
        agentOrigin: {
            ...(place === "computer" && { fromComputer: true as const }),
            sourceThreadId: args.threadId as string,
            sourceToolCallId: args.toolCallId,
        },
        now,
        organizationId,
        userId,
    };

    if (args.kind === "task") {
        const { taskId } = await insertTask(ctx, identity, {
            cronExpression: args.cron,
            dependsOn: [],
            instructions: args.instructions,
            ...(taskTools && { scope: { tools: [...taskTools] } }),
            timezone: args.timezone,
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
};

/** Creates the automation of an approved `scheduleFollowUp` call of a cloud chat. */
export const createFollowUp = internalMutation
    .input({
        ...vApprovedCall,
        // The run's own prompt (`runTurn`, recorded by the server): where the model's window ended. Everything on the path after it, up to
        // the proposal, is judged too (`readHistory`).
        promptMessageId: v.id("messages"),
    })
    .output(vFollowUpResult)
    .mutation(
        async ({ args: { promptMessageId, ...call }, ctx }) =>
            await createApproved(ctx, call, {
                judgeWords: async (thread) => await readHistoryRefusal(ctx, thread, call.userId, call.toolCallId, promptMessageId),
                place: "cloud",
            }),
    );

/**
 * Creates the automation of a `schedule_follow_up` call the person approved on their computer. What a coding agent read there is not in the chat, so the
 * history cannot be judged: the turn has to be one their own words alone began. What it read in that turn can still have shaped the text, which the person
 * read whole, so its runs reach nothing of theirs: no profile and no memory (`fromComputer`), a task's the public lookups alone, a reminder's no tools.
 */
export const createFollowUpFromComputer = internalMutation
    // `turnId`: the turn the call was admitted in.
    .input({ ...vApprovedCall, turnId: v.string() })
    .output(vFollowUpResult)
    .mutation(
        async ({ args: { turnId, ...call }, ctx }) =>
            await createApproved(ctx, call, {
                judgeWords: async (thread) => ((await runsOnOwnWords(ctx, { threadId: thread._id, turnId, userId: call.userId })) ? undefined : NOT_OWN_WORDS),
                place: "computer",
                taskTools: PUBLIC_LOOKUP_TOOLS,
            }),
    );
