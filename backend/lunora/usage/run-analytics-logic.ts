/**
 * What an ended run may tell product analytics, for a person who opted in (`gdpr/consent.ts`). The event names, the features and the
 * properties below are the whole of it: no prompt, title, thread id, file name, address or account id ever goes in, and a new event is
 * added here, never sent ad hoc.
 */
import { v } from "lunorash/server";

import { sha256Hex } from "../lib/crypto";
import { type SavedRowLike, summariseReply } from "./activity-logic";
import type { RunFeature } from "./run-features";
import { vRunFeature } from "./run-features";

export type RunEnding = "completed" | "failed" | "stopped";

/** What a run knows of itself. `organizationId` decides whether anything is sent, and is never sent. */
export interface RunFacts {
    /** The reasoning effort the run asked for, 0 to 100; absent for the model's own. */
    effort?: number;
    feature: RunFeature;
    /** Absent where the app picked a model of its own (the Daily Brief). */
    model?: string;
    /** The space the run was in (`policyOrganizationOf`). */
    organizationId: string | null;
}

export interface RunCounts {
    reasoningTokens?: number;
    tokens: number;
}

export interface EndedRun extends RunCounts, RunFacts {
    outcome: RunEnding;
}

export const vEndedRun = v.object({
    effort: v.optional(v.number()),
    feature: vRunFeature,
    model: v.optional(v.string()),
    organizationId: v.union(v.string(), v.null()),
    outcome: v.union(v.literal("completed"), v.literal("failed"), v.literal("stopped")),
    reasoningTokens: v.optional(v.number()),
    tokens: v.number(),
});

/** Thinking tokens stay unset while no part reported any: unknown is not zero. */
export const addCounts = (left: RunCounts, right: RunCounts | undefined): RunCounts => {
    const reasoningTokens =
        left.reasoningTokens === undefined && right?.reasoningTokens === undefined ? undefined : (left.reasoningTokens ?? 0) + (right?.reasoningTokens ?? 0);

    return { tokens: left.tokens + (right?.tokens ?? 0), ...(reasoningTokens !== undefined && { reasoningTokens }) };
};

/** The tokens of everything a run saved, on top of what it had used before a pause. */
export const countsOfRows = (rows: ReadonlyArray<SavedRowLike>, before?: RunCounts): RunCounts => {
    const { reasoningTokens, tokens } = summariseReply(rows) ?? { tokens: 0 };

    return addCounts({ tokens, ...(reasoningTokens !== undefined && { reasoningTokens }) }, before);
};

/**
 * The id a person has in analytics the server sends: a hash of the account id, which is random, so it cannot be guessed back. Account
 * deletion hashes the same way to find what to erase (`gdpr/steps/posthog-steps.ts`): never change it without erasing both.
 */
export const analyticsIdOf = async (userId: string): Promise<string> => await sha256Hex(`neore-analytics:${userId}`);

interface AnalyticsEvent {
    event: "feature_used" | "run_completed";
    properties: Record<string, boolean | number | string>;
}

/** Features the web app sees used itself. */
const BROWSER_FEATURES: ReadonlySet<RunFeature> = new Set<RunFeature>(["chat", "group"]);

/**
 * The events of one run. `isKnownModel`: a person's own endpoint or an unlisted model can carry a private name, so it is only
 * `custom`.
 */
export const eventsOfRun = (run: EndedRun, isKnownModel: (model: string) => boolean): AnalyticsEvent[] => {
    const { effort, feature, model, outcome, reasoningTokens, tokens } = run;
    const events: AnalyticsEvent[] = [
        {
            event: "run_completed",
            properties: {
                feature,
                outcome,
                tokens,
                ...(model !== undefined && { model: isKnownModel(model) ? model : "custom" }),
                ...(reasoningTokens !== undefined && { reasoning_tokens: reasoningTokens }),
                ...(effort !== undefined && { effort }),
            },
        },
    ];

    if (!BROWSER_FEATURES.has(feature)) {
        events.push({ event: "feature_used", properties: { feature } });
    }

    return events;
};
