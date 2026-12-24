import type { LunoraClient } from "@lunora/client";
import { isRateLimitedError, isUnauthorizedError } from "@lunora/client";

import { isNetworkFailure } from "@/offline/connectivity";

/** An action has no default timeout: a read of the Git host that has not answered by now is aborted and counted as unanswered. */
export const HOST_READ_TIMEOUT_MS = 45_000;

/**
 * Why a read of the Git host brought nothing. The first six are the server's own statuses. `unreachable`: no answer. `signed_out`: the
 * sign-in lapsed. `changed`: the pull request moved to another comparison than the one on screen.
 */
export type HostFailure
    = "changed" | "forbidden" | "host_error" | "needs_reconnect" | "not_connected" | "not_found" | "rate_limited" | "signed_out" | "unreachable";

export type HostResult<T> = { status: "ok"; value: T } | { status: HostFailure };

/** The slice of the client these reads use, so tests can fake it. */
export type HostClient = Pick<LunoraClient, "action">;

export interface AskContext {
    reportRead: (outcome: "failed" | "succeeded") => void;
    signal: AbortSignal;
}

const DENIALS: ReadonlySet<HostFailure> = new Set(["forbidden", "needs_reconnect", "not_connected", "not_found"]);

/** The account may not see this (any more): what was read before leaves the screen too. Any other failure keeps it, with its age. */
export const isDenial = (failure: HostFailure): boolean => DENIALS.has(failure);

const failureOfError = (error: unknown): "host_error" | "rate_limited" | "signed_out" => {
    if (isUnauthorizedError(error)) {
        return "signed_out";
    }

    return isRateLimitedError(error) ? "rate_limited" : "host_error";
};

/**
 * One read of the Git host through an action, bounded in time. It answers with a status, never by throwing. An answer and a failure on
 * the network are reported to the connection state; a thrown refusal is no news about it, and neither is a read its screen gave up.
 */
export const askHost = async <R extends { status: string }>(
    ask: (signal: AbortSignal) => Promise<R>,
    { reportRead, signal }: AskContext,
): Promise<R | { status: "host_error" | "rate_limited" | "signed_out" | "unreachable" }> => {
    const controller = new AbortController();
    const giveUp = (): void => controller.abort();
    let hasTimedOut = false;
    const timer = setTimeout(() => {
        hasTimedOut = true;
        controller.abort();
    }, HOST_READ_TIMEOUT_MS);

    signal.addEventListener("abort", giveUp, { once: true });

    try {
        const answer = await ask(controller.signal);

        if (!signal.aborted) {
            reportRead("succeeded");
        }

        return answer;
    } catch (error) {
        if (signal.aborted) {
            return { status: "unreachable" };
        }

        if (hasTimedOut || isNetworkFailure(error)) {
            reportRead("failed");

            return { status: "unreachable" };
        }

        return { status: failureOfError(error) };
    } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", giveUp);
    }
};
