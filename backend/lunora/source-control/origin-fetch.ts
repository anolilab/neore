/**
 * The one way a driver reaches a host with a token: a requester bound to ONE
 * origin. It sends the token to that origin only. A path that resolves anywhere
 * else is refused, and a redirect of a read is followed only while it stays on the
 * origin (a renamed repository answers 301 on the same host); one that leaves it is
 * an error and the token never goes along. A redirect of a WRITE is never followed:
 * it would resend the body, and a write must not run twice. Every response has a deadline, and a
 * failed response's body is cancelled before the error is thrown.
 */
import type { FetchWithDeadlineInit } from "../lib/fetch-timeout";
import { assertOk, FETCH_TIMEOUT_MS, fetchWithDeadline, HttpError } from "../lib/fetch-timeout";

/** A host request that did not succeed. `status` is the host's; `0` means the request itself was refused. */
export class HostApiError extends Error {
    /** The host's own words for a refusal, untrusted text; set for a write the host answered, and for a read it answered 401 or 403. */
    public readonly detail: string | undefined;

    /**
     * The host's whole error body of a write it answered 409, untrusted: a driver reads a field of it (the id of a merge already waiting).
     * Not enumerable, so a logged error does not print it; never shown.
     */
    declare public readonly hostBody: string | undefined;

    public readonly rateLimited: boolean;

    /** When the host says a rate-limited caller may ask again (epoch ms), if it said. */
    public readonly retryAt: number | undefined;

    public readonly status: number;

    /** A write that may have reached the host: the answer never arrived, so the host may have acted on it. */
    public readonly unconfirmed: boolean;

    public constructor(
        message: string,
        status: number,
        rateLimited = false,
        extra: { detail?: string; hostBody?: string; retryAt?: number; unconfirmed?: boolean } = {},
    ) {
        super(message);
        this.name = "HostApiError";
        this.detail = extra.detail;
        Object.defineProperty(this, "hostBody", { enumerable: false, value: extra.hostBody });
        this.rateLimited = rateLimited;
        this.retryAt = extra.retryAt;
        this.status = status;
        this.unconfirmed = extra.unconfirmed ?? false;
    }
}

/** The first text in what a host sends as its reason: text, a list of them, or lists by field (`{ title: ["can't be blank"] }`). */
const firstText = (reason: unknown): string | undefined => {
    if (typeof reason === "string") {
        return reason;
    }

    if (typeof reason !== "object" || reason === null) {
        return undefined;
    }

    for (const [field, value] of Object.entries(reason)) {
        const text = firstText(value);

        if (text !== undefined) {
            // `base` is the change as a whole, and a list has no field names.
            return Array.isArray(reason) || field === "base" ? text : `${field} ${text}`;
        }
    }

    return undefined;
};

/** `message` of a JSON error body that was cut off before its end, as a long one is. */
const CUT_MESSAGE = /"message":("(?:[^"\\]|\\.)*")/u;

const cutMessageOf = (body: string | undefined): string | undefined => {
    try {
        return JSON.parse(CUT_MESSAGE.exec(body ?? "")?.[1] ?? "") as string;
    } catch {
        return undefined;
    }
};

/** The host's words in a JSON error body: `message`, OAuth's `error_description`, the first of GraphQL's `errors`, else `error`. */
const messageOf = (body: string | undefined): string | undefined => {
    try {
        const parsed = JSON.parse(body ?? "") as { error?: unknown; error_description?: unknown; errors?: unknown; message?: unknown };
        const message = firstText(parsed.message);

        if (message !== undefined) {
            return message;
        }

        if (typeof parsed.error_description === "string") {
            return parsed.error_description;
        }

        const [first] = Array.isArray(parsed.errors) ? (parsed.errors as unknown[]) : [];

        if (typeof first === "string") {
            return first;
        }

        const nested = (first as { message?: unknown } | null | undefined)?.message;

        if (typeof nested === "string") {
            return nested;
        }

        return typeof parsed.error === "string" ? parsed.error : undefined;
    } catch {
        return cutMessageOf(body);
    }
};

export interface HostRequestOptions {
    /** The form of the answer to ask for, instead of the requester's own `Accept`. */
    accept?: string;
    /**
     * Called before each redirect this request follows, once per hop: a hop is one more request to the host (a Worker
     * subrequest), so a caller counting its requests counts it here. A throw stops the request before the hop is sent
     * and reaches the caller as it is.
     */
    beforeRedirect?: () => void;
    /**
     * A conditional read: the ETag of the answer the caller already holds. A `304` then RESOLVES (its status is the
     * "unchanged" answer, and the host does not count it against the rate limit); without this a `304` is an error,
     * since nobody asked for it. GET only: a conditional write has no meaning here.
     */
    ifNoneMatch?: string;
    /** A JSON body. Sent only with a non-GET method, and never replayed after a redirect. */
    json?: unknown;
    /** `GET` unless a write says otherwise. */
    method?: "DELETE" | "GET" | "PATCH" | "POST" | "PUT";
    query?: Record<string, number | string>;
    /** Asks for a part of a file (`bytes=0-99`). The answer is a 206, or a 200 with all of it from a host that serves no parts. */
    range?: string;
    /**
     * `return`: a redirect of this GET is answered as it is (status and `location`, body cancelled), not followed. For a
     * host that hands a large download to another origin through a signed address: the caller fetches that address
     * itself, without the token. Unset, a redirect is followed on the origin only.
     */
    redirect?: "return";
    /** This request's deadline, when it must be shorter than the requester's own: a caller with a time budget of its own. */
    timeoutMs?: number;
}

/** Resolves with an OK response, or throws {@link HostApiError}. */
export type HostRequest = (path: string, options?: HostRequestOptions) => Promise<Response>;

export interface BoundRequesterConfig {
    /** The `Authorization` header for the token; `Bearer <token>` when left out. */
    authorization?: (token: string) => string;
    headers?: Record<string, string>;
    /** Redirects followed (same origin only) before giving up. */
    maxRedirects?: number;
    origin: string;
    timeoutMs?: number;
    token: string;
    via?: FetchWithDeadlineInit["via"];
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const isRateLimited = (response: Response, body: string | undefined): boolean =>
    response.status === 429 ||
    (response.status === 403 &&
        (response.headers.get("x-ratelimit-remaining") === "0" ||
            response.headers.has("retry-after") ||
            // A secondary limit can answer a bare 403 whose only signal is its message. A plain substring test: linear, no pattern.
            (body?.toLowerCase().includes("rate limit") ?? false)));

/** When a rate-limited answer says the caller may ask again: `retry-after`, else the reset of a spent budget. */
export const retryAtOf = (headers: Headers, now = Date.now()): number | undefined => {
    const seconds = Number(headers.get("retry-after") ?? NaN);

    if (Number.isFinite(seconds) && seconds > 0) {
        return now + seconds * 1000;
    }

    const reset = Number(headers.get("x-ratelimit-reset") ?? NaN);

    return headers.get("x-ratelimit-remaining") === "0" && Number.isFinite(reset) ? reset * 1000 : undefined;
};

const bearer = (token: string): string => `Bearer ${token}`;

export const createBoundRequester = ({
    authorization = bearer,
    headers = {},
    maxRedirects = 2,
    origin,
    timeoutMs = FETCH_TIMEOUT_MS,
    token,
    via,
}: BoundRequesterConfig): HostRequest => {
    const bound = new URL(origin);
    const boundOrigin = bound.origin;

    return async (path, options = {}) => {
        // A token never travels in cleartext, whatever origin a caller derived.
        if (bound.protocol !== "https:") {
            throw new HostApiError("A host token is only sent over https", 0);
        }

        if (!path.startsWith("/") || path.startsWith("//")) {
            throw new HostApiError("A host path must start with a single slash", 0);
        }

        const method = options.method ?? "GET";

        if (options.ifNoneMatch !== undefined && method !== "GET") {
            throw new HostApiError("Only a read can be conditional", 0);
        }

        const body = method === "GET" || options.json === undefined ? undefined : JSON.stringify(options.json);
        let url = new URL(path, boundOrigin);

        const queryEntries = Object.entries(options.query ?? {});

        for (const [name, value] of queryEntries) {
            url.searchParams.set(name, String(value));
        }

        // A request's own deadline covers all of it, redirects included, not each hop afresh.
        const until = options.timeoutMs === undefined ? undefined : Date.now() + options.timeoutMs;

        for (let hop = 0; ; hop += 1) {
            if (url.origin !== boundOrigin) {
                throw new HostApiError("The request left the host's origin", 0);
            }

            const response = await fetchWithDeadline(url, {
                body,
                headers: {
                    ...headers,
                    ...(options.accept !== undefined && { Accept: options.accept }),
                    ...(options.range !== undefined && { Range: options.range }),
                    ...(body !== undefined && { "Content-Type": "application/json" }),
                    ...(options.ifNoneMatch !== undefined && { "If-None-Match": options.ifNoneMatch }),
                    Authorization: authorization(token),
                },
                method,
                // Followed by hand below, so a Location header cannot carry the token elsewhere.
                redirect: "manual",
                timeoutMs: until === undefined ? timeoutMs : Math.max(1, until - Date.now()),
                via,
            }).catch(() => {
                throw new HostApiError("The host could not be reached", 0, false, { unconfirmed: method !== "GET" });
            });

            if (response.status === 304 && options.ifNoneMatch !== undefined) {
                await response.body?.cancel().catch(() => undefined);

                return response;
            }

            if (!REDIRECT_STATUSES.has(response.status)) {
                try {
                    // Read on a GET too: a 403 is a refusal or a rate limit, a 401 an expired token or a wrong one, and only the message tells.
                    return await assertOk(response, "Host API error", { includeBody: method !== "GET" || response.status === 401 || response.status === 403 });
                } catch (error) {
                    if (!(error instanceof HttpError)) {
                        throw error;
                    }

                    const rateLimited = isRateLimited(response, error.body);

                    throw new HostApiError(error.message, error.status, rateLimited, {
                        detail: messageOf(error.body),
                        ...(error.status === 409 && { hostBody: error.body }),
                        ...(rateLimited && { retryAt: retryAtOf(response.headers) }),
                    });
                }
            }

            const location = response.headers.get("location");

            // A body that fails to cancel is already gone: the redirect is judged on its headers alone.
            await response.body?.cancel().catch(() => undefined);

            if (method === "GET" && options.redirect === "return") {
                return new Response(null, { headers: location === null ? {} : { location }, status: response.status });
            }

            if (method !== "GET") {
                // The request reached the host, which may have acted before it redirected: the caller must not retry blind.
                throw new HostApiError("The host redirected a write", 0, false, { unconfirmed: true });
            }

            if (location === null || hop >= maxRedirects) {
                throw new HostApiError("The host redirected the request too many times", 0);
            }

            try {
                url = new URL(location, url);
            } catch {
                throw new HostApiError("The host sent a redirect that is not a URL", 0);
            }

            // Judged before the hop is charged: a redirect elsewhere is refused whatever the caller has left.
            if (url.origin !== boundOrigin) {
                throw new HostApiError("The request left the host's origin", 0);
            }

            options.beforeRedirect?.();
        }
    };
};
