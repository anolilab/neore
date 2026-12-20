/**
 * A sign-in page's `redirectTo` may name the snapshot path with a letter of the segment percent-encoded and carry a second, plainly spelled
 * snapshot path after it (`%2F%73napshot%2F<token>%3Fnext%3D%2Fsnapshot%2Fdecoy`). The plain one must not stand in for the real one: the token
 * of the destination the router reads stays out of every address an event carries and out of everything PostHog stores or sends.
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

const TOKEN = "7d".repeat(32);
const ORIGIN = globalThis.location.origin;
const SEARCH = searchOf(spellingNamed("a plain decoy after a path with a letter of the segment encoded"), TOKEN);

describe("a snapshot destination followed by a decoy snapshot path", () => {
    it("keeps the token out of the page view, the referrer and everything PostHog stores or sends", async () => {
        const started = startPostHogOn(`/auth/sign-in${SEARCH}`, { referrer: `${ORIGIN}/auth/sign-in${SEARCH}` });

        posthog.capture("$pageview");
        posthog.capture("$pageleave");
        await vi.waitFor(() => {
            expect(started.events.length).toBeGreaterThanOrEqual(2);
        });

        expect(everythingStoredOrSent(started)).not.toContain(TOKEN);
        expect(everythingStoredOrSent(started)).not.toContain(TOKEN.slice(-20));
        expect(started.events.some((event) => (event.properties.$current_url as string | undefined)?.includes("redacted"))).toBe(true);
    });
});
