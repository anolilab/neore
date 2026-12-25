/**
 * An OpenFeature provider over PostHog's `/flags?v=2`, for `ctx.flags` (`lunora/flags.ts`). It runs on the Worker: the project's public key evaluates one flag for
 * one distinct id (the evaluation's `targetingKey`, which `flags.ts` sets to the signed-in user id, the id the web app identifies PostHog with). The request is
 * `lookUpFlag`, shared with `feature-flag.ts`.
 *
 * **Fails closed.** A missing key, a failed or slow answer, a flag PostHog does not know, or a value of the wrong type resolves with the caller's default value
 * and an error code, never a throw and never "on" by guess. A boolean flag that is off is `false`; a string, number or object flag that is off is the default.
 */
import type { EvaluationContext, JsonValue, Provider, ResolutionDetails } from "@openfeature/server-sdk";
import { ErrorCode, StandardResolutionReasons } from "@openfeature/server-sdk";

import type { FlagAnswer, FlagOptions } from "./feature-flag";
import { isFlagOn, lookUpFlag } from "./feature-flag";

type Entry = NonNullable<FlagAnswer["flags"]>[string];

/** What one flag looks like for this person: PostHog's `flags` entry and the older `featureFlags` value of the same key. */
interface Found {
    answer: FlagAnswer;
    entry: Entry;
    legacy: unknown;
    payload: unknown;
}

const failure = <T>(value: T, errorCode: ErrorCode, errorMessage: string): ResolutionDetails<T> => {
    return { errorCode, errorMessage, reason: StandardResolutionReasons.ERROR, value };
};

const isOn = ({ entry, legacy }: Found): boolean => entry?.enabled === true || legacy === true || (typeof legacy === "string" && legacy.length > 0);

const variantOf = ({ entry, legacy }: Found): string | undefined => {
    if (typeof entry?.variant === "string") {
        return entry.variant;
    }

    return typeof legacy === "string" ? legacy : undefined;
};

/** The flag's payload as PostHog sends it: a JSON text, or already parsed. `undefined` when there is none or it does not parse. */
const parsedPayload = (payload: unknown): JsonValue | undefined => {
    if (typeof payload !== "string") {
        return (payload ?? undefined) as JsonValue | undefined;
    }

    try {
        return JSON.parse(payload) as JsonValue;
    } catch {
        return undefined;
    }
};

const found = (flag: string, answer: FlagAnswer): Found | undefined => {
    const entry = answer.flags?.[flag];
    const legacy = answer.featureFlags?.[flag];

    return entry === undefined && legacy === undefined
        ? undefined
        : { answer, entry, legacy, payload: entry?.metadata?.payload ?? answer.featureFlagPayloads?.[flag] };
};

export const createPostHogFlagProvider = (options: FlagOptions = {}): Provider => {
    /** One resolution: ask PostHog, then `read` the value out of the flag, `undefined` meaning the wrong type. */
    const resolve = async <T>(
        flag: string,
        defaultValue: T,
        context: EvaluationContext,
        read: (flagFound: Found) => T | undefined,
    ): Promise<ResolutionDetails<T>> => {
        const distinctId = context.targetingKey?.trim();

        if (!distinctId) {
            return failure(defaultValue, ErrorCode.TARGETING_KEY_MISSING, "no person to evaluate the flag for");
        }

        const lookup = await lookUpFlag(flag, distinctId, options);

        if (lookup.status === "noKey") {
            return failure(defaultValue, ErrorCode.PROVIDER_NOT_READY, "PostHog is not configured");
        }

        if (lookup.status === "failed") {
            return failure(defaultValue, ErrorCode.GENERAL, "PostHog did not answer");
        }

        const flagFound = found(flag, lookup.answer);

        if (flagFound === undefined) {
            return failure(defaultValue, ErrorCode.FLAG_NOT_FOUND, "PostHog does not know the flag");
        }

        const value = read(flagFound);

        if (value === undefined) {
            return failure(defaultValue, ErrorCode.TYPE_MISMATCH, "the flag has no value of this type");
        }

        const variant = variantOf(flagFound);
        const code = flagFound.entry?.reason?.code;

        return {
            ...(typeof code === "string" && { flagMetadata: { reason: code } }),
            reason: StandardResolutionReasons.TARGETING_MATCH,
            value,
            ...(variant !== undefined && { variant }),
        };
    };

    /** A string, number or object flag that is off for the person is the default, not a mismatch. */
    const resolveValue = async <T>(flag: string, defaultValue: T, context: EvaluationContext, read: (flagFound: Found) => T | undefined) =>
        await resolve(flag, defaultValue, context, (flagFound) => (isOn(flagFound) ? read(flagFound) : defaultValue));

    return {
        metadata: { name: "posthog-flags" },
        // The same reading as `readFeatureFlag`: only `enabled: true` (or the older `true`) is on.
        resolveBooleanEvaluation: async (flag, defaultValue, context) => await resolve(flag, defaultValue, context, ({ answer }) => isFlagOn(answer, flag)),
        resolveNumberEvaluation: async (flag, defaultValue, context) =>
            await resolveValue(flag, defaultValue, context, ({ payload }) => {
                const parsed = parsedPayload(payload);

                return typeof parsed === "number" && Number.isFinite(parsed) ? parsed : undefined;
            }),
        resolveObjectEvaluation: async <T extends JsonValue>(flag: string, defaultValue: T, context: EvaluationContext) =>
            await resolveValue<T>(flag, defaultValue, context, ({ payload }) => {
                const parsed = parsedPayload(payload);

                return typeof parsed === "object" && parsed !== null ? (parsed as T) : undefined;
            }),
        resolveStringEvaluation: async (flag, defaultValue, context) => await resolveValue(flag, defaultValue, context, variantOf),
        runsOn: "server",
    };
};
