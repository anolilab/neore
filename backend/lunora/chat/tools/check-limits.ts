/**
 * Check Limits tool.
 *
 * What is left for the person whose run it is, read before a delegation or a paid tool spends it (`usage/run-limits.ts`). It takes
 * nothing. The person is the run's own user, whom every charging tool of the run is charged to: a collaborator's turn reads the
 * collaborator's limits, not the owner's. Their numbers are told only in a chat they alone read; elsewhere the answer says only
 * whether each limit still has room, which a refused call would show anyway.
 */
import z from "zod/v4";

import { internal } from "../../_generated/internal";
import type { ToolCtx as ToolContext } from "../../agent/client";
import { createTool } from "../../agent/client";
import { callOnShard } from "../../lib/cross-shard";
import { toolsLogger } from "../../lib/logger";
import type { RateLimitKey } from "../../lib/rate-limiter";
import { SUB_AGENT_MAX_CONCURRENT, SUB_AGENT_TOOL_NAME } from "../../sub-agents/logic";
import type { DailyLimitKind } from "../lib/daily-limit";
import { dailyLimitKeyOf, dailyLimitTierOf, isPlatformAdmin, onUserShard } from "../lib/daily-limit";
import type { DelegationLeft, LimitRow, LimitsOutput } from "../lib/limits-output";
import { withoutNumbers } from "../lib/limits-output";
import { leadToolNames } from "./delegate-to-sub-agent";
import { readDailyLimitUser } from "./image-quota";
import { toolLimitKey } from "./tool-limits";
import toonEncodeOutput from "./toon-encode";

const DAILY: ReadonlyArray<readonly ["images" | "messages", DailyLimitKind]> = [
    ["messages", "Text"],
    ["images", "Image"],
];

/** Counted on the shard the run is on, where these tools charge them. */
const TOOL_LIMITS = [
    ["videos", "chat/dailyVideo"],
    ["music", "chat/dailyMusic"],
    ["sandboxRuns", "sandbox/execute"],
    ["browserActions", "browser/action"],
] as const;

const unknownRow = (limit: LimitRow["limit"]): LimitRow => {
    return { limit, state: "unknown" };
};

/** The daily limits and what background work spends, from the person's own shard, judged as their charges judge them. */
const readAccountRows = async (context: ToolContext, userId: string): Promise<LimitRow[]> => {
    try {
        const user = await readDailyLimitUser(context, userId);
        const isExempt = isPlatformAdmin(user);
        const keyed = DAILY.map(([limit, kind]) => {
            return { key: isExempt ? undefined : dailyLimitKeyOf(kind, dailyLimitTierOf(user)), limit };
        });
        const args = { keys: keyed.filter((row): row is { key: RateLimitKey; limit: "images" | "messages" } => row.key !== undefined), userId };
        const rows = onUserShard(userId)
            ? await context.runQuery(internal.usage.run_limits.readAccountLimits, args)
            : await callOnShard(internal.usage.run_limits.readAccountLimits, args, { shardKey: userId });

        return [
            ...keyed.flatMap(({ key, limit }): LimitRow[] => (key === undefined ? [{ limit, state: isExempt ? "unlimited" : "not_allowed" }] : [])),
            ...(rows as LimitRow[]),
        ];
    } catch (error) {
        toolsLogger.warn("[CHECK_LIMITS] The account's limits are unavailable:", error);

        return [unknownRow("messages"), unknownRow("images"), unknownRow("taskRuns")];
    }
};

type RunLimits = Pick<LimitsOutput, "codingAgents" | "credits" | "limits" | "space" | "subAgents"> & { ownChat: boolean };

const UNREAD_RUN: RunLimits = {
    codingAgents: { state: "unknown" },
    credits: { state: "unknown" },
    limits: TOOL_LIMITS.map(([limit]) => unknownRow(limit)),
    ownChat: false,
    space: "unknown",
    subAgents: { state: "unknown" },
};

const readRun = async (context: ToolContext, threadId: string, userId: string): Promise<RunLimits> => {
    try {
        return await context.runQuery(internal.usage.run_limits.readRunLimits, {
            ...(context.chainSource !== undefined && { chainSource: context.chainSource }),
            ...(context.organizationId && { organizationId: context.organizationId }),
            threadId,
            toolKeys: TOOL_LIMITS.map(([limit, name]) => {
                return { key: toolLimitKey(name, context.userTier), limit };
            }),
            userId,
        });
    } catch (error) {
        toolsLogger.warn("[CHECK_LIMITS] The run's limits are unavailable:", error);

        return UNREAD_RUN;
    }
};

/** A run without the tool starts none, whatever the limits say. */
const offeredOnly = (context: ToolContext, tool: string, left: DelegationLeft): DelegationLeft =>
    leadToolNames(context)?.includes(tool) === false ? { canStartNow: 0, reason: `This run does not have ${tool}.`, state: "refused" } : left;

const iso = (at: number | undefined): string | null => (at === undefined ? null : new Date(at).toISOString());

const NOTE =
    "Reading this took nothing. unknown: it could not be read, so assume neither that something is left nor that it is used up. " +
    "resetsAt null: nothing is used yet, or the limit counts a rolling hour. " +
    "Credits pay for voice, workflow videos and coding agents on a computer that run on the organization; replies, sub-agents and the other tools do not spend them.";

/** The model's copy: every row with the same fields, so TOON prints one table. */
const forModel = (output: LimitsOutput) => {
    const { codingAgents, credits, limits, numbersWithheld, space, subAgents } = output;

    return {
        codingAgents,
        codingAgentsOnThisPersonsComputer: "unknown: their own plan's quota is known only on that computer",
        credits: { ...credits, ...(credits.resetsAt !== undefined && { resetsAt: iso(credits.resetsAt) }) },
        limits: limits.map((row) =>
            numbersWithheld
                ? row
                : { cap: row.cap ?? null, left: row.left ?? null, limit: row.limit, resetsAt: iso(row.resetsAt), state: row.state, used: row.used ?? null },
        ),
        note: numbersWithheld ? `${NOTE} The numbers are left out because this chat is not this person's alone: do not guess them.` : NOTE,
        space,
        subAgents,
    };
};

const checkLimitsTool = createTool<Record<string, never>, LimitsOutput, ToolContext>({
    description:
        "Read what is left of the person's limits before you delegate or start expensive work, or when they ask. " +
        "Returns, for the person this run is for: messages, images, videos, music, sandbox runs, browser actions and task rounds (used, left, cap and when each resets), " +
        "how many sub-agents may start now, whether a cloud coding agent may start, and their credits in the organization of this chat. " +
        "It takes nothing and starts nothing. Call it once, not before every call.",
    execute: async (context) => {
        const { startedBy, threadId, userId } = context;

        // No person or no chat: nobody whose limits these are, and no chat to judge who reads them.
        if (!userId || !threadId) {
            return withoutNumbers(undefined);
        }

        const [account, { ownChat, ...run }] = await Promise.all([readAccountRows(context, userId), readRun(context, threadId, userId)]);
        const output: LimitsOutput = {
            ...run,
            codingAgents: offeredOnly(context, "delegateToCodingAgent", run.codingAgents),
            limits: [...account, ...run.limits, { limit: "deepResearch", state: "unlimited" }],
            subAgents: { ...offeredOnly(context, SUB_AGENT_TOOL_NAME, run.subAgents), maxAtOnce: SUB_AGENT_MAX_CONCURRENT },
        };

        // A continuation runs as the chat's owner, whoever started the turn: the owner's numbers are not for that person.
        return ownChat && (startedBy === undefined || startedBy === userId) ? output : withoutNumbers(output);
    },
    inputSchema: z.object({}).strict(),
    title: "Check Limits",
    toModelOutput: (_context, { output }) => toonEncodeOutput(forModel(output)),
});

export default checkLimitsTool;
