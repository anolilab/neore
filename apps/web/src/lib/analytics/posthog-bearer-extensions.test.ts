/**
 * A page load that starts on a snapshot link, with the project's remote config turning the recorder and every lazy extension on: none of
 * their scripts may be requested (`BEARER_PAGE_EXTENSION_OPTIONS`; before them, `surveys.js`, `dead-clicks-autocapture.js` and
 * `web-vitals-with-attribution.js` were requested here, with only the recorder off). The control, a normal page asking for all of them, is
 * `posthog-bearer-guard.test.ts`.
 */
import { posthog } from "posthog-js";
import { describe, expect, it, vi } from "vitest";

import { extensionScripts, REMOTE_CONFIG_ALL_ON, startPostHogOn } from "@/lib/analytics/posthog-snapshot-test-kit";
import { BEARER_PAGE_EXTENSION_OPTIONS, guardBearerPage } from "@/providers/analytics-provider";

vi.mock("@c15t/react", () => {
    return {
        useEffectivePermissions: () => {
            return { measurement: true };
        },
    };
});

const TOKEN = "9a".repeat(32);

describe("PostHog started on a snapshot link", () => {
    it("requests no script of its own, whatever the project's remote config turns on", async () => {
        const started = startPostHogOn(`/snapshot/${TOKEN}`, { answer: (url) => (url.includes("/config") ? REMOTE_CONFIG_ALL_ON : undefined) });

        // The config has arrived and been acted on: the flags request follows it.
        await vi.waitFor(() => {
            expect(started.requests.some((request) => request.url.includes("/flags/"))).toBe(true);
        });
        await new Promise((resolve) => {
            setTimeout(resolve, 50);
        });

        expect(extensionScripts()).toStrictEqual([]);

        for (const [key, value] of Object.entries(BEARER_PAGE_EXTENSION_OPTIONS)) {
            expect((posthog.config as Record<string, unknown>)[key], key).toBe(value);
        }

        expect(posthog.sessionRecordingStarted()).toBe(false);
    });

    it("stays as start-up left it when the viewer moves on inside the app: the guard turns on nothing it did not turn off", () => {
        guardBearerPage(posthog, "/chat", "");

        for (const [key, value] of Object.entries(BEARER_PAGE_EXTENSION_OPTIONS)) {
            expect((posthog.config as Record<string, unknown>)[key], key).toBe(value);
        }

        expect(extensionScripts()).toStrictEqual([]);
    });
});
