/** What `checkLimits` answers, shared by the tool, the save check that may cut it (`private-tool-results.ts`) and the web card. No imports. */

export const CHECK_LIMITS_TOOL_NAME = "checkLimits";

export type LimitName =
    /** The daily messages background work is charged to, when that is another count than the chat's own. */
    | "backgroundMessages"
    | "browserActions"
    | "deepResearch"
    | "images"
    | "messages"
    | "music"
    | "sandboxRuns"
    /** Rounds of tasks, goals and routines, and sub-agent starts. */
    | "taskRuns"
    | "videos"
    /** Messages to this conversation's workers, when its owner set an hourly cap. */
    | "workerMessages";

export interface LimitRow {
    cap?: number;
    left?: number;
    limit: LimitName;
    /** Epoch ms; absent while nothing was used, and for a limit over a rolling hour. */
    resetsAt?: number;
    state: "available" | "not_allowed" | "unknown" | "unlimited" | "used_up";
    used?: number;
}

export interface CreditsLeft {
    cap?: number;
    left?: number;
    resetsAt?: number;
    state: "available" | "not_charged" | "unknown" | "used_up";
    used?: number;
}

/** Whether one more of a delegation may start now; `reason` is what a refused start would say. */
export interface DelegationLeft {
    canStartNow?: number;
    reason?: string;
    running?: number;
    state: "available" | "refused" | "unknown";
}

export interface LimitsOutput {
    codingAgents: DelegationLeft;
    credits: CreditsLeft;
    limits: LimitRow[];
    /** Set in a chat other people can read, or in a turn someone else started: only whether each limit has room is told. */
    numbersWithheld?: true;
    space: "organization" | "personal" | "unknown";
    subAgents: DelegationLeft & { maxAtOnce?: number };
}

/** The answer as a chat other people can read may hold it: whether there is room, and none of the person's numbers. */
export const withoutNumbers = (output: LimitsOutput | undefined): LimitsOutput => {
    const { codingAgents, credits, limits, space, subAgents } = output ?? {};
    const delegation = (left: DelegationLeft | undefined): DelegationLeft => {
        return { state: left?.state ?? "unknown", ...(left?.reason !== undefined && { reason: left.reason }) };
    };

    return {
        codingAgents: delegation(codingAgents),
        credits: { state: credits?.state ?? "unknown" },
        limits: (limits ?? []).map(({ limit, state }) => {
            return { limit, state };
        }),
        numbersWithheld: true,
        space: space ?? "unknown",
        subAgents: delegation(subAgents),
    };
};
