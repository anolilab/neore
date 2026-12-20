/**
 * A normal page the router then moves off to a snapshot link: PostHog started with the page's own options, so the guard
 * (`guardBearerPage`) must switch the recording and every lazy extension off on the live client, and put back only what it switched off
 * when the location leaves bearer pages. Run against the real posthog-js, answering its remote config with every extension turned on.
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

const TOKEN = "56".repeat(32);

const heldOptions = () => Object.fromEntries(Object.keys(BEARER_PAGE_EXTENSION_OPTIONS).map((key) => [key, (posthog.config as Record<string, unknown>)[key]]));

describe("moving from a normal page to a snapshot link inside the app", () => {
    it("stops the recording and the lazy extensions at the move, and starts nothing the guard did not stop on the way back", async () => {
        const started = startPostHogOn("/chat", { answer: (url) => (url.includes("/config") ? REMOTE_CONFIG_ALL_ON : undefined) });

        // The control: on a normal page PostHog does ask for the recorder and the extensions the project turned on.
        await vi.waitFor(() => {
            expect(extensionScripts()).toEqual(
                expect.arrayContaining(["lazy-recorder.js", "surveys.js", "dead-clicks-autocapture.js", "web-vitals-with-attribution.js"]),
            );
        });

        const before = heldOptions();
        const scriptsBefore = extensionScripts();

        expect(started.requests.length).toBeGreaterThan(0);
        expect(posthog.config.disable_session_recording).toBeFalsy();

        // The router moves to the snapshot link (the address is read by `isBearerPage`, here with the token in the path).
        guardBearerPage(posthog, `/snapshot/${TOKEN}`, "");

        expect(heldOptions()).toStrictEqual(BEARER_PAGE_EXTENSION_OPTIONS);
        // The recorder reads the option again: a recording that was running stops, and none is started while the page stays.
        expect(posthog.sessionRecordingStarted()).toBe(false);

        // Another move inside bearer pages keeps what the first one held: the way back puts back the original values, not the table's.
        guardBearerPage(posthog, `/snapshot/${"78".repeat(32)}`, "");
        expect(heldOptions()).toStrictEqual(BEARER_PAGE_EXTENSION_OPTIONS);

        expect(extensionScripts()).toStrictEqual(scriptsBefore);

        // Off the bearer pages: each option is as it was before the move, and no other option was touched.
        guardBearerPage(posthog, "/chat", "");

        expect(heldOptions()).toStrictEqual(before);
        expect(posthog.config.persistence).not.toBe("memory");
    });

    it("also guards a sign-in page whose destination is the snapshot link", () => {
        guardBearerPage(posthog, "/auth/sign-in", `?redirectTo=${encodeURIComponent(`/snapshot/${TOKEN}`)}`);

        expect(posthog.config.disable_session_recording).toBe(true);
        expect(posthog.config.disable_external_dependency_loading).toBe(true);

        guardBearerPage(posthog, "/chat", "");

        expect(posthog.config.disable_session_recording).toBeFalsy();
    });

    it("does nothing before PostHog has loaded", () => {
        const notLoaded = { __loaded: false, set_config: vi.fn() } as never;

        guardBearerPage(notLoaded, `/snapshot/${TOKEN}`, "");
        guardBearerPage(undefined, `/snapshot/${TOKEN}`, "");

        expect((notLoaded as { set_config: ReturnType<typeof vi.fn> }).set_config).not.toHaveBeenCalled();
    });
});
