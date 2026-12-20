/**
 * A sign-in page's `redirectTo` may spell the destination as a JSON string with escapes (`"\u002fsnapshot\u002f<token>"`), which the router
 * reads as the snapshot path. The page address is a credential then as much as the plain spelling is, so nothing PostHog keeps or sends may
 * name the token. How `before_send` redacts each spelling is held to the shared table in `redact-snapshot-link.test.ts`; this is the start-up
 * of PostHog itself on such a page.
 */
import { posthog } from "posthog-js";
import { describe, expect, it, vi } from "vitest";

import { everythingStoredOrSent, startPostHogOn } from "@/lib/analytics/posthog-snapshot-test-kit";
import { searchOf, spellingNamed } from "@/lib/snapshot-link-test-kit";

vi.mock("@c15t/react", () => {
    return {
        useEffectivePermissions: () => {
            return { measurement: true };
        },
    };
});

const TOKEN = "9a".repeat(32);
const ORIGIN = globalThis.location.origin;
const SEARCH = searchOf(spellingNamed("Unicode escapes"), TOKEN);

describe("a Unicode-escaped snapshot destination on the page PostHog starts on", () => {
    it("keeps the token out of the page view, the referrer and everything PostHog stores or sends from such a sign-in page", async () => {
        const started = startPostHogOn(`/auth/sign-in${SEARCH}`, { referrer: `${ORIGIN}/auth/sign-in${SEARCH}` });

        posthog.capture("$pageview");
        posthog.capture("$pageleave");
        await vi.waitFor(() => {
            expect(started.events.length).toBeGreaterThanOrEqual(2);
        });

        expect(everythingStoredOrSent(started)).not.toContain(TOKEN);
        expect(started.events.some((event) => (event.properties.$current_url as string | undefined)?.includes("redirectTo=redacted"))).toBe(true);
    });
});
