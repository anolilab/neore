/**
 * A snapshot link's token is the last segment of `/snapshot/<token>`: a bearer credential, as a guest link's fragment is. PostHog writes
 * the page address into its cookie and storage (`$initial_person_info`, session properties) before any event, out of `before_send`'s reach,
 * and names it in the page view, the referrer, an autocaptured link and an error report. With the app's own options the token must be in
 * none of them, nor in the load-timing event, which names only the route's section.
 */
import type { CaptureResult } from "posthog-js";
import { posthog } from "posthog-js";
import { describe, expect, it, vi } from "vitest";

import { loadTimingProperties } from "@/lib/analytics/load-timing/report-load-timing";
import { posthogOptionsForPath } from "@/lib/analytics/redact-prompt";
import { POSTHOG_OPTIONS } from "@/providers/analytics-provider";

vi.mock("@c15t/react", () => {
    return {
        useEffectivePermissions: () => {
            return { measurement: true };
        },
    };
});

const TOKEN = "cd".repeat(32);
const ORIGIN = globalThis.location.origin;

describe("PostHog on a snapshot link", () => {
    it("keeps the link token out of its cookie, its storage and every kind of event it sends", async () => {
        const events: CaptureResult[] = [];

        vi.stubGlobal(
            "fetch",
            vi.fn(async () => new Response("{}")),
        );
        // The page the person is on, and the one they came from: a snapshot opened from another snapshot, or from a sign-in that returns to it.
        globalThis.history.replaceState(null, "", `/snapshot/${TOKEN}`);
        Object.defineProperty(document, "referrer", { configurable: true, value: `${ORIGIN}/auth/sign-in?redirectTo=%2Fsnapshot%2F${TOKEN}` });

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
        // As the app does once measurement consent is given (`PostHogConsentSync`).
        posthog.opt_in_capturing();

        const address = `${ORIGIN}/snapshot/${TOKEN}`;

        posthog.capture("$pageview");
        posthog.capture("$pageleave");
        // What an autocaptured click on the link reports, and what a route error report names (`route-error-boundary.tsx`).
        posthog.capture("$autocapture", { $elements_chain: `a:href="/snapshot/${TOKEN}"nth-child="1"`, $event_type: "click" });
        posthog.captureException(new Error(`Failed to load ${address}`), {
            componentStack: `at SnapshotRoute (${address})`,
            referrer: document.referrer,
            route: `/snapshot/${TOKEN}`,
            url: address,
        });
        await vi.waitFor(() => {
            expect(events.length).toBeGreaterThanOrEqual(4);
        });

        const stored = [
            document.cookie,
            JSON.stringify({ ...globalThis.localStorage }),
            JSON.stringify({ ...globalThis.sessionStorage }),
            JSON.stringify(events),
        ].join("\n");

        expect(stored).not.toContain(TOKEN);
        expect(events.some((event) => (event.properties.$current_url as string | undefined)?.includes("/snapshot/redacted"))).toBe(true);
        vi.unstubAllGlobals();
    });

    it("names only the route's section in the load-timing event", () => {
        const properties = loadTimingProperties({
            firstHiddenAt: undefined,
            firstInputAt: undefined,
            marks: {},
            navigationType: "navigate",
            pathname: `/snapshot/${TOKEN}`,
            vitals: { FCP: 120, LCP: 300 },
        });

        expect(JSON.stringify(properties)).not.toContain(TOKEN);
        expect(properties.route_section).toBe("snapshot");
    });
});
