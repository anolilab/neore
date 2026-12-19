/**
 * A sign-in page that returns to a snapshot link (`/auth/sign-in?redirectTo=%2Fsnapshot%2F<token>`) holds the link's token in its own address.
 * PostHog stores that address and the person's first page, and sends the person properties in the feature-flag request after `identify` and
 * `group`, which never pass `before_send`. Nothing it keeps or sends may name the token.
 */
import { posthog } from "posthog-js";
import { describe, expect, it, vi } from "vitest";

import { everythingStoredOrSent, flagRequestBodies, startPostHogOn } from "@/lib/analytics/posthog-snapshot-test-kit";

vi.mock("@c15t/react", () => {
    return {
        useEffectivePermissions: () => {
            return { measurement: true };
        },
    };
});

const TOKEN = "56".repeat(32);

describe("PostHog on a sign-in page that returns to a snapshot link", () => {
    it("keeps the token out of the flag requests after identify and group, its events, its cookie and its storage", async () => {
        const started = startPostHogOn(`/auth/sign-in?redirectTo=%2Fsnapshot%2F${TOKEN}`, {
            referrer: `${globalThis.location.origin}/snapshot/${TOKEN}`,
        });

        posthog.capture("$pageview");
        posthog.identify("user-1", { email: "viewer@example.test" });
        await vi.waitFor(() => {
            expect(flagRequestBodies(started).length).toBeGreaterThanOrEqual(1);
        });

        const afterIdentify = flagRequestBodies(started).length;

        posthog.group("organization", "org-1");
        await vi.waitFor(() => {
            expect(flagRequestBodies(started).length).toBeGreaterThan(afterIdentify);
        });

        expect(started.events.length).toBeGreaterThanOrEqual(1);
        expect(JSON.stringify(flagRequestBodies(started))).not.toContain(TOKEN);
        expect(everythingStoredOrSent(started)).not.toContain(TOKEN);
    });
});
