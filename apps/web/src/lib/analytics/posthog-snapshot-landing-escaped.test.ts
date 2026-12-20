/**
 * The landing page view is recorded before PostHog starts (`recordLandingPageview`) with the page's address as its `$current_url`. On a
 * sign-in page whose `redirectTo` is a JSON string with Unicode escapes (`"\u002fsnapshot\u002f<token>"`, which the router reads as the
 * snapshot path), neither the view the flush sends nor anything PostHog keeps may name the token.
 */
import { posthog } from "posthog-js";
import { describe, expect, it, vi } from "vitest";

import { flushPendingCaptures, recordLandingPageview, setMeasurementConsent } from "@/lib/analytics/posthog-client";
import { everythingStoredOrSent, openPage, startPostHog } from "@/lib/analytics/posthog-snapshot-test-kit";
import { searchOf, spellingNamed } from "@/lib/snapshot-link-test-kit";

vi.mock("@c15t/react", () => {
    return {
        useEffectivePermissions: () => {
            return { measurement: true };
        },
    };
});

const TOKEN = "5c".repeat(32);
const SEARCH = searchOf(spellingNamed("Unicode escapes"), TOKEN);
const SIGN_IN_WITH_REDACTED_DESTINATION = /\/auth\/sign-in\?redirectTo=redacted$/u;

describe("the landing page view of a sign-in page that returns to a snapshot link through an escaped destination", () => {
    it("keeps the token out of the `$current_url` it sends and of what PostHog keeps", async () => {
        openPage(`/auth/sign-in${SEARCH}`);
        setMeasurementConsent(true);
        recordLandingPageview();

        const started = startPostHog();

        flushPendingCaptures(posthog);

        await vi.waitFor(() => {
            expect(started.events.some((event) => event.event === "$pageview")).toBe(true);
        });

        const view = started.events.find((event) => event.event === "$pageview");

        expect(view?.properties.$current_url).toMatch(SIGN_IN_WITH_REDACTED_DESTINATION);
        expect(everythingStoredOrSent(started)).not.toContain(TOKEN);
        expect(everythingStoredOrSent(started)).not.toContain(TOKEN.slice(-20));
    });
});
