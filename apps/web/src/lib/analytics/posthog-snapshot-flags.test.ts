/**
 * PostHog's feature-flag request carries the person's properties, which include the first page address and referrer it stored
 * (`$initial_current_url`, `$initial_pathname`, `$initial_referrer`). PostHog sends it itself after `identify` and `group`, it never passes
 * `before_send`, and a signed-in viewer on a snapshot link makes it. Its body must not name the link's token.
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

const TOKEN = "34".repeat(32);

describe("PostHog's flag requests on a snapshot link", () => {
    it("keeps the link token out of the person properties it sends after identify and after group", async () => {
        const started = startPostHogOn(`/snapshot/${TOKEN}`, {
            referrer: `${globalThis.location.origin}/auth/sign-in?redirectTo=%2Fsnapshot%2F${TOKEN}`,
        });

        // A signed-in viewer: the app identifies the user and groups the organization once PostHog has started (`syncIdentity`).
        posthog.identify("user-1", { email: "viewer@example.test" });
        await vi.waitFor(() => {
            expect(flagRequestBodies(started).length).toBeGreaterThanOrEqual(1);
        });

        const afterIdentify = flagRequestBodies(started).length;

        posthog.group("organization", "org-1");
        await vi.waitFor(() => {
            expect(flagRequestBodies(started).length).toBeGreaterThan(afterIdentify);
        });

        expect(JSON.stringify(flagRequestBodies(started))).not.toContain(TOKEN);
        expect(everythingStoredOrSent(started)).not.toContain(TOKEN);
        vi.restoreAllMocks();
    });
});
