/**
 * The app records some captures before PostHog has started (`posthog-client.ts`): the landing page view, events tracked early and the errors
 * the boundaries catch, which wait in memory and, for events, in sessionStorage across a page load. When PostHog starts on
 * `/snapshot/<token>` and flushes them, neither what it sends nor what it keeps may name the token.
 */
import { posthog } from "posthog-js";
import { describe, expect, it, vi } from "vitest";

import { captureException, flushPendingCaptures, queueEvent, recordLandingPageview, setMeasurementConsent } from "@/lib/analytics/posthog-client";
import { everythingStoredOrSent, openPage, startPostHog } from "@/lib/analytics/posthog-snapshot-test-kit";

vi.mock("@c15t/react", () => {
    return {
        useEffectivePermissions: () => {
            return { measurement: true };
        },
    };
});

const TOKEN = "12".repeat(32);

describe("the captures queued before PostHog starts, on a snapshot link", () => {
    it("keeps the token out of what the flush sends and what PostHog keeps", async () => {
        openPage(`/snapshot/${TOKEN}`, { referrer: `${globalThis.location.origin}/auth/sign-in?redirectTo=%2Fsnapshot%2F${TOKEN}` });
        setMeasurementConsent(true);

        // As the page and its boundaries do while PostHog's chunk loads: the landing view, an early event, the route boundary's report.
        recordLandingPageview();
        queueEvent("page_load_timing", { route_section: "snapshot" });
        captureException(new Error(`Failed to load ${globalThis.location.href}`), {
            referrer: document.referrer,
            route: globalThis.location.pathname,
            url: globalThis.location.href,
        });

        const started = startPostHog();

        flushPendingCaptures(posthog);

        await vi.waitFor(() => {
            expect(started.events.map((event) => event.event)).toEqual(expect.arrayContaining(["$pageview", "page_load_timing", "$exception"]));
        });

        expect(everythingStoredOrSent(started)).not.toContain(TOKEN);
        vi.restoreAllMocks();
    });
});
