import { describe, expect, it, vi } from "vitest";

import { AUTH_PAGES, DESTINATIONS, PATHS, searchOf, spellingNamed } from "@/lib/snapshot-link-test-kit";
import { posthogOptionsForPath } from "@/providers/analytics-provider";

vi.mock("@c15t/react", () => {
    return {
        useEffectivePermissions: () => {
            return { measurement: true };
        },
    };
});

/** Nothing of the page written or saved, and the recorder and every lazy extension off (the lazy scripts a bearer page was seen requesting among them). */
const MEMORY_ONLY = {
    capture_dead_clicks: false,
    capture_exceptions: false,
    capture_heatmaps: false,
    capture_performance: false,
    disable_conversations: true,
    disable_external_dependency_loading: true,
    disable_product_tours: true,
    disable_session_recording: true,
    disable_surveys: true,
    disable_web_experiments: true,
    enable_heatmaps: false,
    persistence: "memory",
    save_campaign_params: false,
    save_referrer: false,
};

/** A short token, as a link in a mail or a chat may carry: the table builds every spelling from whatever token it is given. */
const TOKEN = "abc123";

// The spellings are the table in `lib/snapshot-link-test-kit.ts`.
describe("posthogOptionsForPath", () => {
    it.each(PATHS)(
        "keeps a page load that starts on a snapshot link in memory, out of recordings and without a stored first address, and no other page: $name",
        (spelling) => {
            expect(posthogOptionsForPath(spelling.path(TOKEN))).toStrictEqual(spelling.snapshot ? MEMORY_ONLY : {});
        },
    );

    it.each(DESTINATIONS)(
        "does the same for a page whose redirect target is a snapshot link, and not for one whose target is something else: $name",
        (spelling) => {
            expect(posthogOptionsForPath("/auth/sign-in", searchOf(spelling, TOKEN))).toStrictEqual(spelling.snapshot ? MEMORY_ONLY : {});
        },
    );

    it("does the same on every auth page, and keeps the defaults when there is no destination", () => {
        for (const page of AUTH_PAGES) {
            for (const name of ["plain", "encoded twice"]) {
                const search = searchOf(spellingNamed(name), TOKEN);

                expect(posthogOptionsForPath(page, search), `${page} ${name}`).toStrictEqual(MEMORY_ONLY);
            }

            expect(posthogOptionsForPath(page, ""), page).toStrictEqual({});
        }
    });
});
