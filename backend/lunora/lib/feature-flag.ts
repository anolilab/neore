/**
 * A PostHog feature flag, read from the backend.
 *
 * For rollouts of background work that has no client to ask: the project's public key evaluates the flag for one
 * distinct id (a user id). **Fails closed**: no key, a slow or failing answer, or a shape this does not know all
 * read as OFF, so a rollout never turns on by accident.
 */
import { env } from "cloudflare:workers";

import type { FetchWithDeadlineInit } from "./fetch-timeout";
import { FETCH_TIMEOUT_SHORT_MS, fetchWithDeadline } from "./fetch-timeout";

interface FlagEnv {
    POSTHOG_API_KEY?: string;
    POSTHOG_HOST?: string;
}

interface FlagOptions {
    env?: FlagEnv;
    fetchImpl?: FetchWithDeadlineInit["via"];
}

const DEFAULT_HOST = "https://eu.i.posthog.com";
const TRAILING_SLASH = /\/$/u;

export const isFeatureFlagEnabled = async (flag: string, distinctId: string, options: FlagOptions = {}): Promise<boolean> =>
    (await readFeatureFlag(flag, distinctId, options)) === true;

/** The same, with `undefined` for a flag PostHog said nothing of: for a caller that would undo something on "off" and must not on a failed read. */
export const readFeatureFlag = async (flag: string, distinctId: string, options: FlagOptions = {}): Promise<boolean | undefined> => {
    const config = options.env ?? (env as FlagEnv);
    const apiKey = config.POSTHOG_API_KEY?.trim();

    if (!apiKey) {
        return false;
    }

    const host = (config.POSTHOG_HOST?.trim() || DEFAULT_HOST).replace(TRAILING_SLASH, "");

    try {
        const body = JSON.stringify({ api_key: apiKey, distinct_id: distinctId, flag_keys_to_evaluate: [flag] });
        const init = { body, headers: { "Content-Type": "application/json" }, method: "POST" };
        const response = await fetchWithDeadline(`${host}/flags?v=2`, {
            ...init,
            timeoutMs: FETCH_TIMEOUT_SHORT_MS,
            ...(options.fetchImpl && { via: options.fetchImpl }),
        });

        if (!response.ok) {
            await response.body?.cancel();

            return undefined;
        }

        const answer = (await response.json()) as { featureFlags?: Record<string, unknown>; flags?: Record<string, { enabled?: boolean }> };

        return answer.flags?.[flag]?.enabled === true || answer.featureFlags?.[flag] === true;
    } catch {
        return undefined;
    }
};
