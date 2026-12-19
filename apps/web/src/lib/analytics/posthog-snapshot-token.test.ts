/**
 * A snapshot link's token is the last segment of `/snapshot/<token>`: a bearer credential, as a guest link's fragment is. PostHog writes
 * the page address into its cookie and storage (`$initial_person_info`, session properties) before any event, out of `before_send`'s reach,
 * and names it in the page view, the referrer, an autocaptured link and an error report. With the app's own options the token must be in
 * none of them.
 */
import { posthog } from "posthog-js";
import { describe, expect, it, vi } from "vitest";

import { everythingStoredOrSent, startPostHogOn } from "@/lib/analytics/posthog-snapshot-test-kit";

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
        // The page the person is on, and the one they came from: a snapshot opened from another snapshot, or from a sign-in that returns to it.
        const started = startPostHogOn(`/snapshot/${TOKEN}`, { referrer: `${ORIGIN}/auth/sign-in?redirectTo=%2Fsnapshot%2F${TOKEN}` });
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
            expect(started.events.length).toBeGreaterThanOrEqual(4);
        });

        expect(everythingStoredOrSent(started)).not.toContain(TOKEN);
        expect(started.events.some((event) => (event.properties.$current_url as string | undefined)?.includes("/snapshot/redacted"))).toBe(true);
        vi.restoreAllMocks();
    });
});
