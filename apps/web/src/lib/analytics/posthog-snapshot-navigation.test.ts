/**
 * A snapshot link reached by navigating inside the app (a link in a chat, a router push) lands in a session PostHog started on an earlier page:
 * its persisted address and referrer are that page's. From there on, whatever it sends or stores while the person is on `/snapshot/<token>`
 * (page view, page leave, a click on the link, an error report, the previous page's path) must not carry the token. The page load that starts
 * on the link is `posthog-snapshot-token.test.ts`.
 */
import type { CaptureResult } from "posthog-js";
import { posthog } from "posthog-js";
import { describe, expect, it, vi } from "vitest";

import { posthogOptionsForPath } from "@/lib/analytics/redact-prompt";
import { POSTHOG_OPTIONS } from "@/providers/analytics-provider";

vi.mock("@c15t/react", () => {
    return {
        useEffectivePermissions: () => {
            return { measurement: true };
        },
    };
});

const TOKEN = "ef".repeat(32);

describe("PostHog after an in-app navigation to a snapshot link", () => {
    it("keeps the link token out of its cookie, its storage and the events sent from the link's page and after it", async () => {
        const events: CaptureResult[] = [];

        vi.stubGlobal(
            "fetch",
            vi.fn(async () => new Response("{}")),
        );
        globalThis.history.replaceState(null, "", "/chat");

        posthog.init("phc_test", {
            ...POSTHOG_OPTIONS,
            ...posthogOptionsForPath(globalThis.location.pathname),
            api_host: "https://posthog.test",
            before_send: (event) => {
                const sent = POSTHOG_OPTIONS.before_send(event);

                if (sent) {
                    events.push(sent);
                }

                return sent;
            },
        });
        posthog.opt_in_capturing();
        posthog.capture("$pageview");

        // The router pushes the link's address; the person leaves it for another page in the app, which names the link as its referrer.
        globalThis.history.pushState(null, "", `/snapshot/${TOKEN}`);
        posthog.capture("$pageview");
        posthog.capture("$autocapture", { $elements_chain: `a:href="/snapshot/${TOKEN}"nth-child="1"`, $event_type: "click" });
        posthog.captureException(new Error(`Failed to load ${globalThis.location.href}`), {
            route: globalThis.location.pathname,
            url: globalThis.location.href,
        });
        posthog.capture("$pageleave");
        globalThis.history.pushState(null, "", "/chat");
        posthog.capture("$pageview");

        await vi.waitFor(() => {
            expect(events.length).toBeGreaterThanOrEqual(7);
        });

        const stored = [
            document.cookie,
            JSON.stringify({ ...globalThis.localStorage }),
            JSON.stringify({ ...globalThis.sessionStorage }),
            JSON.stringify(events),
        ].join("\n");

        expect(stored).not.toContain(TOKEN);
        vi.unstubAllGlobals();
    });
});
