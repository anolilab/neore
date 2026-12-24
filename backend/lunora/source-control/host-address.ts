/**
 * The address a person types for a Git server, as the origin its token is bound to and the folder it is mounted under.
 * Pure. Nothing here is asked over the network: whether a server answers there is the token check's business.
 */
import { validateCustomEndpointUrl } from "../chat/lib/custom-providers";

export interface HostAddress {
    /** `/gitlab` for a server under `https://example.com/gitlab`, else empty. */
    basePath: string;
    origin: string;
}

export type HostAddressProblem = "invalid_address" | "not_https" | "private_address";

const SCHEME = /^[a-z][a-z\d+.-]*:\/\//iu;
const BASE_PATH = /^(?:\/[\w.~-]+)*$/u;
/** Hosted services: they are at their root, so a pasted project or settings page still names the server. */
const HOSTED_ORIGINS: ReadonlySet<string> = new Set(["https://gitlab.com"]);

export const parseHostAddress = (input: string): HostAddress | { problem: HostAddressProblem } => {
    const trimmed = input.trim();
    let url: URL;

    try {
        url = new URL(SCHEME.test(trimmed) ? trimmed : `https://${trimmed}`);
    } catch {
        return { problem: "invalid_address" };
    }

    if (url.protocol === "http:") {
        return { problem: "not_https" };
    }

    const hasCredentials = Boolean(url.username || url.password);

    // A host ending in a dot is the same server under a second origin.
    if (url.protocol !== "https:" || hasCredentials || url.hostname.endsWith(".")) {
        return { problem: "invalid_address" };
    }

    if (HOSTED_ORIGINS.has(url.origin)) {
        return { basePath: "", origin: url.origin };
    }

    let basePath = url.pathname;

    while (basePath.endsWith("/")) {
        basePath = basePath.slice(0, -1);
    }

    if (!BASE_PATH.test(basePath)) {
        return { problem: "invalid_address" };
    }

    return "error" in validateCustomEndpointUrl(url.origin) ? { problem: "private_address" } : { basePath, origin: url.origin };
};
