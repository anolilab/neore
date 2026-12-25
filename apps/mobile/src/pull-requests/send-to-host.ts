import { isRateLimitedError, isUnauthorizedError } from "@lunora/client";
import { isPreHostRefusal } from "@neore/client-runtime";

/** An action has no default timeout. Past this a write counts as unanswered: it may have gone through. */
export const HOST_WRITE_TIMEOUT_MS = 90_000;

const failureOfError = (error: unknown): "host_error" | "rate_limited" | "signed_out" | "unconfirmed" => {
    if (isRateLimitedError(error)) {
        return "rate_limited";
    }

    if (isUnauthorizedError(error)) {
        return "signed_out";
    }

    return isPreHostRefusal(error) ? "host_error" : "unconfirmed";
};

/**
 * Asks the server ONCE to write to the Git host, and answers with a status, never by throwing. An answer that never came is
 * `unconfirmed`, since the host may have taken the write; only an error the server throws before it calls the host is a plain failure.
 * Nothing here tries again, and an action is never queued while offline.
 */
export const sendToHost = async <R extends { status: string }>(
    send: (signal: AbortSignal) => Promise<R>,
): Promise<R | { status: "host_error" | "rate_limited" | "signed_out" | "unconfirmed" }> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HOST_WRITE_TIMEOUT_MS);

    try {
        return await send(controller.signal);
    } catch (error) {
        return { status: failureOfError(error) };
    } finally {
        clearTimeout(timer);
    }
};
