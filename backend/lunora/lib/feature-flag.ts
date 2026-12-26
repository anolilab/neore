/**
 * A PostHog feature flag, read from the backend.
 *
 * For code with no `ctx` (a queue job, a sweep): new code in a handler reads flags through `ctx.flags` (`lunora/flags.ts`, `lib/posthog-flag-provider.ts`), which
 * asks PostHog the same way. The project's public key evaluates the flag for one distinct id (a user id). **Fails closed**: no key, a slow or failing answer, or
 * a shape this does not know all read as OFF, so a rollout never turns on by accident.
 */
import { env } from "cloudflare:workers";

import type { FetchWithDeadlineInit } from "./fetch-timeout";
import { FETCH_TIMEOUT_SHORT_MS, fetchWithDeadline } from "./fetch-timeout";

interface FlagEnv {
    POSTHOG_API_KEY?: string;
    POSTHOG_HOST?: string;
}

export interface FlagOptions {
    env?: FlagEnv;
    fetchImpl?: FetchWithDeadlineInit["via"];
    /** PostHog groups to evaluate the flag for beside the person, under the group types the web app sends (`organization`). */
    groups?: Record<string, string>;
}

/** PostHog's `/flags?v=2` answer, in either shape (`flags`, or the older `featureFlags` and `featureFlagPayloads`). Every field is read defensively. */
export interface FlagAnswer {
    featureFlagPayloads?: Record<string, unknown>;
    featureFlags?: Record<string, unknown>;
    flags?: Record<string, { enabled?: boolean; metadata?: { payload?: unknown }; reason?: { code?: unknown }; variant?: unknown } | undefined>;
}

/** `noKey`: nothing was asked. `failed`: PostHog could not be asked or answered no usable document. */
type FlagLookup = { answer: FlagAnswer; status: "answered" } | { status: "failed" } | { status: "noKey" };

const DEFAULT_HOST = "https://eu.i.posthog.com";
const TRAILING_SLASH = /\/$/u;

/** The one request to PostHog for one flag and one person. Never throws. */
export const lookUpFlag = async (flag: string, distinctId: string, options: FlagOptions = {}): Promise<FlagLookup> => {
    const config = options.env ?? (env as FlagEnv);
    const apiKey = config.POSTHOG_API_KEY?.trim();

    if (!apiKey) {
        return { status: "noKey" };
    }

    const host = (config.POSTHOG_HOST?.trim() || DEFAULT_HOST).replace(TRAILING_SLASH, "");

    try {
        const body = JSON.stringify({
            api_key: apiKey,
            distinct_id: distinctId,
            flag_keys_to_evaluate: [flag],
            ...(options.groups && { groups: options.groups }),
        });
        const init = { body, headers: { "Content-Type": "application/json" }, method: "POST" };
        const response = await fetchWithDeadline(`${host}/flags?v=2`, {
            ...init,
            timeoutMs: FETCH_TIMEOUT_SHORT_MS,
            ...(options.fetchImpl && { via: options.fetchImpl }),
        });

        if (!response.ok) {
            await response.body?.cancel();

            return { status: "failed" };
        }

        const answer = (await response.json()) as FlagAnswer | null;

        return answer === null ? { status: "failed" } : { answer, status: "answered" };
    } catch {
        return { status: "failed" };
    }
};

export const isFeatureFlagEnabled = async (flag: string, distinctId: string, options: FlagOptions = {}): Promise<boolean> =>
    (await readFeatureFlag(flag, distinctId, options)) === true;

/** The same, with `undefined` for a flag PostHog said nothing of: for a caller that would undo something on "off" and must not on a failed read. */
export const readFeatureFlag = async (flag: string, distinctId: string, options: FlagOptions = {}): Promise<boolean | undefined> => {
    const lookup = await lookUpFlag(flag, distinctId, options);

    if (lookup.status === "noKey") {
        return false;
    }

    if (lookup.status === "failed") {
        return undefined;
    }

    return isFlagOn(lookup.answer, flag);
};

/** Only `enabled: true` (or the older `true`) is on: a variant's name alone is not. */
export const isFlagOn = (answer: FlagAnswer, flag: string): boolean => answer.flags?.[flag]?.enabled === true || answer.featureFlags?.[flag] === true;
