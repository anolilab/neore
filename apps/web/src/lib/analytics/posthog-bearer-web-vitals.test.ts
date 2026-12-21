/**
 * A web-vitals observer already running when the router moves onto a snapshot link: `set_config` never reaches it (the extension reads
 * `capture_performance` only when it starts), so the guard (`guardBearerPage`) stops it. Run against the real posthog-js; jsdom cannot run
 * the lazy `web-vitals` script, so fake observers are seeded where PostHog looks for preloaded ones and the extension starts them for real.
 */
import { posthog } from "posthog-js";
import { afterEach, describe, expect, it, vi } from "vitest";

import { REMOTE_CONFIG_ALL_ON, startPostHogOn } from "@/lib/analytics/posthog-snapshot-test-kit";
import { BEARER_PAGE_EXTENSION_OPTIONS, guardBearerPage } from "@/providers/analytics-provider";

vi.mock("@c15t/react", () => {
    return {
        useEffectivePermissions: () => {
            return { measurement: true };
        },
    };
});

const TOKEN = "56".repeat(32);

type Report = (metric: { name: string; value: number }) => void;

/** The `onReport` callback the extension handed each fake observer when it started them. */
const reporters: Partial<Record<string, Report>> = {};

const fakeObserver = (name: string) => (onReport: Report) => {
    reporters[name] = onReport;
};

const fakeCallbacks = {
    onCLS: fakeObserver("CLS"),
    onFCP: fakeObserver("FCP"),
    onINP: fakeObserver("INP"),
    onLCP: fakeObserver("LCP"),
};

const webVitalsEvents = (events: { event: string }[]) => events.filter((event) => event.event === "$web_vitals");

/** A metric the observer reports, then the page being hidden: what flushes the extension's buffer at once. */
const reportAndHide = (name: string, value: number) => {
    reporters[name]?.({ name, value });
    globalThis.dispatchEvent(new Event("pagehide"));
};

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
});

describe("moving from a normal page to a snapshot link while web vitals are being observed", () => {
    it("stops the running observer at the move and leaves it stopped when the location leaves bearer pages", async () => {
        // Every flavour is preloaded, so the extension starts the fake observers without asking the CDN for the script.
        vi.stubGlobal("__PosthogExtensions__", {
            postHogWebVitalsCallbacksByFlavor: {
                "web-vitals": fakeCallbacks,
                "web-vitals-soft-navs": fakeCallbacks,
                "web-vitals-with-attribution": fakeCallbacks,
                "web-vitals-with-attribution-soft-navs": fakeCallbacks,
            },
        });

        const started = startPostHogOn("/chat", { answer: (url) => (url.includes("/config") ? REMOTE_CONFIG_ALL_ON : undefined) });

        // The extension was started by the remote config and handed its callbacks to the observers.
        await vi.waitFor(() => {
            expect(reporters.LCP).toBeTypeOf("function");
        });

        // The control: on a normal page a reported metric is captured once the page is hidden.
        reportAndHide("LCP", 1200);

        expect(webVitalsEvents(started.events)).toHaveLength(1);

        // A metric buffered before the move waits for the extension's flush timer (5 s by default).
        vi.useFakeTimers();
        reporters.CLS?.({ name: "CLS", value: 0.02 });

        guardBearerPage(posthog, `/snapshot/${TOKEN}`, "");

        expect(posthog.config.capture_performance).toBe(BEARER_PAGE_EXTENSION_OPTIONS.capture_performance);

        // Neither the buffered metric nor a later one is captured: not by the timer, nor by the page being hidden.
        vi.advanceTimersByTime(60_000);
        reporters.INP?.({ name: "INP", value: 80 });
        globalThis.dispatchEvent(new Event("pagehide"));

        expect(webVitalsEvents(started.events)).toHaveLength(1);

        // Off the bearer pages the option is back, but the observer that was stopped stays stopped (a fresh one would report what the
        // snapshot page recorded).
        guardBearerPage(posthog, "/chat", "");
        reportAndHide("LCP", 900);
        reportAndHide("FCP", 300);

        expect(webVitalsEvents(started.events)).toHaveLength(1);
    });
});
