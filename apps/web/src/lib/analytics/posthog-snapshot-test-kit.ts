/**
 * Shared start-up for the `posthog-snapshot-*.test.ts` files: PostHog started with the app's own options on a given page, nothing sent over
 * the network, every event it would send (after `before_send`) and every request it makes recorded. The files stay separate because each
 * runs against the one `posthog` singleton and must pass alone.
 */
import type { CaptureResult } from "posthog-js";
import { posthog } from "posthog-js";

import { POSTHOG_OPTIONS, posthogOptionsForPath } from "@/providers/analytics-provider";

export interface StartedPostHog {
    /** Every event `before_send` let through, as it would be sent. */
    events: CaptureResult[];
    /** Every request PostHog handed to its transport (events, flags, config): where it goes and what it carries. */
    requests: { body: unknown; url: string }[];
}

export interface StartOptions {
    /** What PostHog's own servers answer a request to `url` (its remote config, for one); an empty success when not given. */
    answer?: (url: string) => unknown;
    /** The `document.referrer` of the page load. */
    referrer?: string;
}

/** The text of everything the page keeps or sends: its cookie, both storages, the events and the request bodies. */
export const everythingStoredOrSent = ({ events, requests }: StartedPostHog): string =>
    [
        document.cookie,
        JSON.stringify({ ...globalThis.localStorage }),
        JSON.stringify({ ...globalThis.sessionStorage }),
        JSON.stringify(events),
        JSON.stringify(requests),
    ].join("\n");

/** The bodies of the requests PostHog made to its feature-flag endpoint. */
export const flagRequestBodies = ({ requests }: StartedPostHog): unknown[] =>
    requests.filter((request) => request.url.includes("/flags/")).map((request) => request.body);

/** The page load: its address, and the page it came from. */
export const openPage = (path: string, { referrer }: StartOptions = {}): void => {
    globalThis.history.replaceState(null, "", path);

    if (referrer !== undefined) {
        Object.defineProperty(document, "referrer", { configurable: true, value: referrer });
    }
};

/** Starts PostHog on the page that is open the way `AnalyticsProvider` does, with the measurement consent given. */
export const startPostHog = ({ answer }: Pick<StartOptions, "answer"> = {}): StartedPostHog => {
    const started: StartedPostHog = { events: [], requests: [] };

    // Nothing leaves the test: every request is recorded at the transport's door and answered as an empty success.
    // Each test file has its own module graph, so the override ends with the file.
    posthog._send_request = (options) => {
        started.requests.push({ body: options.data, url: options.url });
        options.callback?.({ json: answer?.(options.url) ?? {}, statusCode: 200 });
    };
    posthog.init("phc_test", {
        ...POSTHOG_OPTIONS,
        ...posthogOptionsForPath(globalThis.location.pathname, globalThis.location.search),
        api_host: "https://posthog.test",
        before_send: (event) => {
            const sent = POSTHOG_OPTIONS.before_send(event);

            if (sent) {
                started.events.push(sent);
            }

            return sent;
        },
    });
    // As the app does once measurement consent is given (`PostHogConsentSync`).
    posthog.opt_in_capturing();

    return started;
};

/** Opens the page at `path` and starts PostHog on it. */
export const startPostHogOn = (path: string, options: StartOptions = {}): StartedPostHog => {
    openPage(path, options);

    return startPostHog(options);
};

/** PostHog's remote config with the recorder and every lazily loaded extension turned on, as a project may have them. */
export const REMOTE_CONFIG_ALL_ON = {
    autocaptureExceptions: true,
    capturePerformance: { network_timing: true, web_vitals: true },
    heatmaps: true,
    sessionRecording: { endpoint: "/s/" },
    surveys: true,
};

/** The file names of the PostHog scripts (recorder and extensions) the page has asked for, in the order they were added. */
export const extensionScripts = (): string[] =>
    [...document.querySelectorAll("script[src]")].map((script) => (script as HTMLScriptElement).src.split("/").pop() ?? "");
