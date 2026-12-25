import type { ContainerClient } from "./runner";

/** The host the container's own fetch is addressed to; the Durable Object routes by instance, not by name. */
// eslint-disable-next-line sonarjs/no-clear-text-protocols -- the Durable Object addresses its own container by this placeholder host; it never leaves the machine
export const CONTAINER_ORIGIN = "http://container";

const HTTP_PROTOCOL = /^https?:$/u;

export interface ContainerHooks {
    destroy: () => Promise<void>;
    fetch: (url: string, init?: RequestInit) => Promise<Response>;
    stop: () => Promise<void>;
}

/**
 * How the job reaches the native server. With `DOC_PARSER_DEV_URL` set (a server started by hand on a laptop) it is plain
 * `fetch` to that URL and nothing is started or stopped; otherwise it is the Durable Object's own container, the only
 * way in. A dev URL that is not an http(s) URL is ignored: a mistyped value must not send a job anywhere else.
 */
export const resolveContainer = (developmentUrl: string | undefined, hooks: ContainerHooks, directFetch: typeof fetch = fetch): ContainerClient => {
    const base = developmentUrl?.trim() ?? "";

    if (base !== "" && URL.canParse(base) && HTTP_PROTOCOL.test(new URL(base).protocol)) {
        return {
            destroy: async () => {},
            fetch: (path, init) => directFetch(new URL(path, base).href, init),
            stop: async () => {},
        };
    }

    return {
        destroy: () => hooks.destroy(),
        fetch: (path, init) => hooks.fetch(`${CONTAINER_ORIGIN}${path}`, init),
        stop: () => hooks.stop(),
    };
};

export interface Placement {
    country: string | null;
    durableObjectId: string;
    location: string | null;
    region: string | null;
}

const textOrNull = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

/**
 * Asks the container's `GET /health` where the runtime put it (`placement`, read from the `CLOUDFLARE_*` variables inside the
 * container; null fields when it has none). Throws when the container does not answer, so a probe never reports a place it did not see.
 */
export const readPlacement = async (container: Pick<ContainerClient, "fetch">, durableObjectId: string): Promise<Placement> => {
    const response = await container.fetch("/health");

    if (!response.ok) {
        throw new Error(`The container's /health answered ${response.status}`);
    }

    const body = (await response.json()) as { placement?: { country?: unknown; location?: unknown; region?: unknown } | null };
    const placement = body.placement ?? {};

    return { country: textOrNull(placement.country), durableObjectId, location: textOrNull(placement.location), region: textOrNull(placement.region) };
};
