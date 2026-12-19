/**
 * The app records some captures before PostHog has started (`posthog-client.ts`): the landing page view, events tracked early and the errors
 * the boundaries catch, which wait in memory and, for events, in sessionStorage across a page load. On `/snapshot/<token>` none of them
 * may name the token, kept or sent: the queue's storage is checked before the flush, the events PostHog sends after it.
 */
import type { CaptureResult } from "posthog-js";
import { posthog } from "posthog-js";
import { describe, expect, it, vi } from "vitest";

import {
    captureException,
    flushPendingCaptures,
    PENDING_EVENTS_KEY,
    queueEvent,
    recordLandingPageview,
    setMeasurementConsent,
} from "@/lib/analytics/posthog-client";
import { posthogOptionsForPath } from "@/lib/analytics/redact-prompt";
import { POSTHOG_OPTIONS } from "@/providers/analytics-provider";

vi.mock("@c15t/react", () => {
    return {
        useEffectivePermissions: () => {
            return { measurement: true };
        },
    };
});

const TOKEN = "12".repeat(32);

describe("the captures queued before PostHog starts, on a snapshot link", () => {
    it("keeps the token out of the queue's storage and out of what the flush sends", async () => {
        const events: CaptureResult[] = [];

        vi.stubGlobal(
            "fetch",
            vi.fn(async () => new Response("{}")),
        );
        globalThis.history.replaceState(null, "", `/snapshot/${TOKEN}`);
        Object.defineProperty(document, "referrer", {
            configurable: true,
            value: `${globalThis.location.origin}/auth/sign-in?redirectTo=%2Fsnapshot%2F${TOKEN}`,
        });
        setMeasurementConsent(true);

        // As the page and its boundaries do while PostHog's chunk loads: the landing view, an early event, the route boundary's report.
        recordLandingPageview();
        queueEvent("page_load_timing", { route_section: "snapshot" });
        captureException(new Error(`Failed to load ${globalThis.location.href}`), {
            referrer: document.referrer,
            route: globalThis.location.pathname,
            url: globalThis.location.href,
        });

        const queued = [globalThis.sessionStorage.getItem(PENDING_EVENTS_KEY) ?? "", JSON.stringify({ ...globalThis.localStorage }), document.cookie].join(
            "\n",
        );

        expect(queued).toContain("page_load_timing");
        expect(queued).not.toContain(TOKEN);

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
        flushPendingCaptures(posthog);

        await vi.waitFor(() => {
            expect(events.map((event) => event.event)).toEqual(expect.arrayContaining(["$pageview", "page_load_timing", "$exception"]));
        });

        const sent = [
            JSON.stringify(events),
            globalThis.sessionStorage.getItem(PENDING_EVENTS_KEY) ?? "",
            JSON.stringify({ ...globalThis.localStorage }),
            document.cookie,
        ].join("\n");

        expect(sent).not.toContain(TOKEN);
        vi.unstubAllGlobals();
    });
});
