/**
 * Server errors to PostHog Error Tracking — the same project the web app reports
 * to. Lunora's `webhookSink` hands us every failed RPC (worker side) and every
 * `ctx.log` line (shard side), each with the thrown error's real name, message
 * and stack; this keeps an RPC that failed with a 5xx (a 4xx is the caller's
 * mistake, not ours) and a log line that carried an error, as one `$exception`
 * capture each (lunora docs: concepts/error-tracking).
 *
 * A log line knows whose work it was. The person is named by the hash analytics uses (`usage/run-analytics-logic.ts`), never by their
 * account id, which the shard key is too; account deletion erases that hash. A report does not ask for their analytics consent, but when
 * an organization of theirs has telemetry off it says nothing of them: no id, and no message, which can quote what they wrote. What
 * broke, and where, is still reported: the service has to run. A failed RPC knows only the shard it ran on, which is its owner's id.
 *
 * Without `POSTHOG_API_KEY` there is no sink, and nothing is sent.
 */
import type { LogEvent, ObservabilitySink, ReportedError } from "lunorash/runtime";
import { parseStackFrames, webhookSink } from "lunorash/runtime";

import { readPolicyState } from "../lunora/auth/lib/organization-policy";
import { ROOT_SHARD_KEY } from "../lunora/lib/shard-context";
import { analyticsIdOf } from "../lunora/usage/run-analytics-logic";

const DEFAULT_HOST = "https://eu.i.posthog.com";
const TRAILING_SLASH = /\/$/u;
const SERVER_ERROR = 500;

/** The slice of D1 the policy lookup uses: the sink has no `ctx.db`. */
interface PolicyDatabase {
    prepare: (statement: string) => { bind: (...values: string[]) => { all: () => Promise<{ results: unknown[] }> } };
}

interface PostHogEnv {
    DB?: PolicyDatabase;
    ENVIRONMENT?: string;
    POSTHOG_API_KEY?: string;
    POSTHOG_HOST?: string;
}

/** Whether an organization of the person has telemetry off. One that cannot be read counts as off, as everywhere. */
const isTelemetryOffFor = async (database: PolicyDatabase | undefined, userId: string): Promise<boolean> => {
    if (!database) {
        return true;
    }

    try {
        const { results } = await database
            .prepare(
                `SELECT p."document" AS "document" FROM "member" m JOIN "organizationPolicies" p ON p."organizationId" = m."organizationId" WHERE m."userId" = ?`,
            )
            .bind(userId)
            .all();

        return results.some((row) => {
            const state = readPolicyState((row as { document: string }).document);

            return state.kind === "unreadable" || (state.kind === "policy" && state.policy.telemetry === "off");
        });
    } catch {
        return true;
    }
};

const withoutMessage = <T extends { error?: { message: string } }>(event: T): T => (event.error ? { ...event, error: { ...event.error, message: "" } } : event);

/** The log line as it may be reported: the person's hash instead of their id, or nothing of them at all. */
const withoutAccount = async (event: LogEvent, database: PolicyDatabase | undefined): Promise<LogEvent> => {
    const { userId } = event;
    // The shard is named by the account id.
    const rest: LogEvent = { ...event, shardKey: undefined, userId: undefined };

    if (userId === undefined) {
        return rest;
    }

    if (await isTelemetryOffFor(database, userId)) {
        return withoutMessage(rest);
    }

    return { ...rest, userId: await analyticsIdOf(userId) };
};

export const posthogErrorSink = (env: PostHogEnv): ObservabilitySink | undefined => {
    const apiKey = env.POSTHOG_API_KEY?.trim();

    if (!apiKey) {
        return undefined;
    }

    const capture = (error: ReportedError, properties: { code?: string; function_path: string; trace_id?: string }, distinctId?: string) => {
        return {
            api_key: apiKey,
            distinct_id: distinctId ?? "neore-backend",
            event: "$exception",
            properties: {
                ...properties,
                $exception_level: "error",
                $exception_list: [
                    {
                        mechanism: { handled: false, synthetic: false },
                        stacktrace: {
                            frames: parseStackFrames(error.stack).map((frame) => {
                                return { ...frame, lang: "javascript", platform: "custom" };
                            }),
                            type: "raw",
                        },
                        type: error.name ?? error.code ?? "Error",
                        value: error.message,
                    },
                ],
                // Server-side: no person profile for a capture without a user. One with a user keeps it: deletion finds the events by it.
                ...(distinctId === undefined && { $process_person_profile: false }),
                // The Worker's address would be read as the person's place.
                $geoip_disable: true,
                environment: env.ENVIRONMENT ?? "unknown",
                source: "backend",
            },
        };
    };

    const sink = webhookSink({
        transform: (event) =>
            event.error && event.error.status >= SERVER_ERROR
                ? capture(event.error, { code: event.error.code, function_path: event.functionPath, trace_id: event.traceId })
                : null,
        transformLog: (event) => (event.error ? capture(event.error, { function_path: event.functionPath, trace_id: event.traceId }, event.userId) : null),
        url: `${(env.POSTHOG_HOST?.trim() || DEFAULT_HOST).replace(TRAILING_SLASH, "")}/i/v0/e/`,
    });

    return {
        ...sink,
        onLog: (event, context) => {
            if (!event.error) {
                return;
            }

            const report = withoutAccount(event, env.DB)
                .then((anonymous) => sink.onLog?.(anonymous, context))
                // A report that cannot be made must not surface to the caller.
                .catch(() => undefined);

            context?.waitUntil?.(report);
        },
        onRpc: (event, context) => {
            if (!event.error || event.error.status < SERVER_ERROR) {
                return;
            }

            const owner = event.shardKey === ROOT_SHARD_KEY ? undefined : event.shardKey;
            const report = (owner === undefined ? Promise.resolve(false) : isTelemetryOffFor(env.DB, owner))
                .then((isOff) => sink.onRpc?.(isOff ? withoutMessage(event) : event, context))
                .catch(() => undefined);

            context?.waitUntil?.(report);
        },
    };
};
