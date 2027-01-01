/**
 * The deployment this shell wraps, and every URL derived from it (`site.test.ts`).
 *
 * The origin is fixed at BUILD time (`NEORE_SITE_URL`, see `scripts/build.mjs`).
 * It is also the only origin granted IPC, so a runtime override would let
 * whoever controls the environment point an IPC-capable window at another site.
 */

/** `pnpm dev` compiles against the local Vite server; release builds must set the origin. */
const DEFAULT_SITE_URL = "http://localhost:5173";
const DEFAULT_BACKEND_URL = "http://localhost:8788";
const DEFAULT_GATEWAY_URL = "http://localhost:8787";

/**
 * Thread ids are Lunora document ids. Anything else in a deep link is refused
 * rather than escaped, so a link can never smuggle a path, query or `..`.
 */
const THREAD_ID_PATTERN = /^[\w-]+$/u;

const isValidThreadId = (id: string): boolean => id !== "" && id.length <= 128 && THREAD_ID_PATTERN.test(id);

export type DeepLink = { kind: "compose"; text: string } | { kind: "focus" } | { kind: "open"; url: URL };

export const SCHEME = "neore";

/** Hard cap on text arriving from outside the app (deep links, share sheet). */
export const MAX_COMPOSE_CHARS = 32_000;

/** Strips path, query and fragment. `undefined` for anything but http(s). */
export const originOf = (url: URL): URL | undefined => {
    if (!["http:", "https:"].includes(url.protocol) || url.hostname === "") {
        return undefined;
    }

    return new URL(`${url.origin}/`);
};

/** The origin the shell loads. Throws on a non-http(s) value: that is a build error, not a runtime one. */
export const siteOrigin = (raw: string | undefined = process.env.NEORE_SITE_URL ?? DEFAULT_SITE_URL): URL => {
    const origin = originOf(new URL(raw));

    if (!origin) {
        throw new Error("NEORE_SITE_URL must be an http(s) origin");
    }

    return origin;
};

export const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]", "localhost"]);

/**
 * An origin the main process sends private data to, fixed at BUILD time (`name` is the build variable) and never taken from the page: a page that could pick
 * it would have a way to send what goes there elsewhere. Plain http is admitted for a loopback development server only.
 */
const secureOrigin = (name: string, raw: string): URL => {
    const origin = originOf(new URL(raw));

    if (!origin) {
        throw new Error(`${name} must be an http(s) origin`);
    }

    if (origin.protocol !== "https:" && !LOOPBACK_HOSTS.has(origin.hostname)) {
        throw new Error(`${name} must be https unless it points at this machine`);
    }

    return origin;
};

/**
 * The backend the main process posts a coding agent's output to (`NEORE_BACKEND_URL`). Prompts, output and tool data ride in those posts, so plain http is
 * admitted for a loopback dev backend only.
 */
export const backendOrigin = (raw: string | undefined = process.env.NEORE_BACKEND_URL ?? DEFAULT_BACKEND_URL): URL => secureOrigin("NEORE_BACKEND_URL", raw);

/**
 * The gateway's origin (`NEORE_GATEWAY_URL`), handed to the core with a minted token: a token is a credential, and whoever chose this address would receive
 * it. Its public price list is read from it too, with no credential (`acp/agent-prices.ts`), and nothing else. An origin with no path (the core refuses
 * anything else), as the string the core takes. `undefined` when the build has none (a release without the variable): no session then asks for a token.
 */
export const gatewayOrigin = (raw: string | undefined = process.env.NEORE_GATEWAY_URL ?? DEFAULT_GATEWAY_URL): string | undefined =>
    raw === undefined || raw === "" ? undefined : secureOrigin("NEORE_GATEWAY_URL", raw).origin;

const DOMAIN = /^(?:[a-z\d](?:[a-z\d-]*[a-z\d])?\.)+[a-z]{2,}$/u;

/**
 * The domain of the relay that shows a dev server on the person's other devices (`NEORE_PREVIEW_DOMAIN`), the only one this computer ever connects a share
 * to: an answer of the backend names a share, never a host. `undefined` in a build without it, and sharing is not offered then.
 */
export const previewDomain = (raw: string | undefined = process.env.NEORE_PREVIEW_DOMAIN): string | undefined => {
    if (raw === undefined || raw === "") {
        return undefined;
    }

    if (!DOMAIN.test(raw)) {
        throw new Error("NEORE_PREVIEW_DOMAIN must be a domain, such as example.net");
    }

    return raw;
};

/** The URL pattern a remote capability would match: every path on the origin. */
export const remotePattern = (origin: URL): string => `${origin.origin}/*`;

export const isSameOrigin = (origin: URL, url: URL): boolean => url.origin === origin.origin;

export const newChatUrl = (origin: URL): URL => new URL("chat", origin);

/** The page route a page window loads. Same character rule as a thread id (`isValidThreadId`); unlike threads, `default` is not reserved. */
export const pageUrl = (origin: URL, id: string): URL | undefined => (isValidThreadId(id) ? new URL(`pages/${id}`, origin) : undefined);

export const threadUrl = (origin: URL, id: string): URL | undefined => {
    if (id === "default" || !isValidThreadId(id)) {
        return undefined;
    }

    return new URL(`chat/${id}`, origin);
};

/** Trims, then clamps by code points (not UTF-16 units, not bytes). */
export const clampText = (text: string, maxChars: number): string => [...text.trim()].slice(0, maxChars).join("");

/**
 * Maps an incoming `neore://` URL onto an action. Anything unrecognised is
 * `undefined` and ignored: a deep link is untrusted input from any other app.
 */
export const parseDeepLink = (origin: URL, link: URL): DeepLink | undefined => {
    if (link.protocol !== `${SCHEME}:`) {
        return undefined;
    }

    const segments = link.pathname.split("/").filter((part) => part !== "");

    if (link.hostname === "thread" && segments.length === 1) {
        const url = threadUrl(origin, segments[0]);

        return url ? { kind: "open", url } : undefined;
    }

    if (link.hostname === "new" && segments.length === 0) {
        const text = link.searchParams.get("text") ?? undefined;
        const clamped = text === undefined ? "" : clampText(text, MAX_COMPOSE_CHARS);

        return clamped === "" ? { kind: "focus" } : { kind: "compose", text: clamped };
    }

    if (link.hostname === "" && segments.length === 0) {
        return { kind: "focus" };
    }

    return undefined;
};
