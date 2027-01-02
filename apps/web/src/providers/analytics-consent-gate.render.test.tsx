/**
 * Nothing is measured before the choice is known. The real `posthog-js`, provider, consent code and library, with the consent code's
 * chunk held back: PostHog keeps its own stored consent and would act on it from `init` on, so it must not start until the choice has
 * been read.
 */
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { PostHog } from "posthog-js";
import { posthog } from "posthog-js";
import type { ComponentType } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ConsentIslandProps } from "@/lib/consent/consent-island";
import { clearStoredChoice } from "@/lib/consent/consent-test-kit";

vi.mock("@/lib/env", () => {
    return { default: {} };
});

vi.mock("@/providers/measurement-consent-record", () => {
    return { default: () => null };
});

const reportFirstNativeLaunch = vi.hoisted(() => vi.fn());

vi.mock("@/lib/analytics/first-native-launch", () => {
    return { reportFirstNativeLaunch };
});

vi.mock("@/lib/analytics/load-timing/report-load-timing", () => {
    return { reportLoadTiming: () => {} };
});

const POSTHOG_OWN_CONSENT = "__ph_opt_in_out_phc_test";

interface Page {
    arrive: () => Promise<void>;
    /** What was asked of PostHog, in order. */
    calls: string[];
    client: PostHog;
    /** Every event `before_send` let through. */
    events: string[];
    flags: () => string | null;
    modules: typeof import("@/lib/analytics/posthog-client");
    requests: string[];
    /** Loses the consent code for good, as a blocked chunk does. */
    unmount: () => void;
}

const passTime = async (): Promise<void> => {
    await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
    });
};

/** What PostHog keeps for the visitor: its consent and its identity. */
const posthogStored = () => {
    return {
        consent: localStorage.getItem(POSTHOG_OWN_CONSENT),
        cookie: document.cookie.split("; ").filter((cookie) => cookie.startsWith("ph_phc_test")),
        identity: localStorage.getItem("ph_phc_test_posthog"),
    };
};

/** Whether the held-back chunk loads after all, on a page where it was blocked. */
const network = { isReachable: false };

/** A page load: fresh modules and a fresh PostHog, with the consent code held back until `arrive`. */
const loadPage = async ({ isChunkBlocked = false }: { isChunkBlocked?: boolean } = {}): Promise<Page> => {
    vi.resetModules();

    const calls: string[] = [];
    const events: string[] = [];
    const requests: string[] = [];
    const client = new (posthog.constructor as new () => PostHog)();
    const init = client.init.bind(client);

    client.init = ((token: string, config: Parameters<PostHog["init"]>[1]) => {
        calls.push("init");
        client._send_request = (options) => {
            requests.push(options.url);
            options.callback?.({ json: {}, statusCode: 200 });
        };

        return init(token, {
            ...config,
            before_send: (event) => {
                if (event) {
                    events.push(event.event);
                }

                return event;
            },
        });
    }) as PostHog["init"];

    for (const method of ["opt_in_capturing", "opt_out_capturing"] as const) {
        const original = client[method].bind(client);

        client[method] = ((...args: unknown[]) => {
            calls.push(method);

            return (original as (...rest: unknown[]) => void)(...args);
        }) as never;
    }

    vi.doMock("./analytics-provider", async (importOriginal) => await importOriginal());
    vi.doMock("@/lib/analytics/posthog-js", () => {
        return { posthog: client };
    });

    const [{ default: AnalyticsProvider }, { default: ConsentHost }, { default: ConsentIsland }, modules] = await Promise.all([
        import("./analytics-provider"),
        import("@/lib/consent/consent-host"),
        import("@/lib/consent/consent-island"),
        import("@/lib/analytics/posthog-client"),
    ]);

    let arrive: () => void = () => {};
    const chunk = new Promise<ComponentType<ConsentIslandProps>>((resolve) => {
        arrive = () => resolve(ConsentIsland);
    });
    const load = async (): Promise<ComponentType<ConsentIslandProps>> => {
        if (!isChunkBlocked) {
            return await chunk;
        }

        if (!network.isReachable) {
            throw new TypeError("Failed to fetch dynamically imported module");
        }

        return ConsentIsland;
    };

    const Flags = () => <p data-testid="flags">{modules.useFeatureFlagsKnown() ? "known" : "pending"}</p>;
    const view = render(
        <AnalyticsProvider>
            <Flags />
            <ConsentHost baseDelay={1} load={load} />
        </AnalyticsProvider>,
    );

    await act(async () => {
        await modules.loadPostHog();
        modules.setAnalyticsIdentity({});
    });
    await passTime();

    return {
        arrive: async () => {
            act(() => arrive());
            await passTime();
        },
        calls,
        client,
        events,
        flags: () => screen.getByTestId("flags").textContent,
        modules,
        requests,
        unmount: view.unmount,
    };
};

const snapshot = () => {
    return { cookie: document.cookie, local: { ...localStorage }, session: { ...sessionStorage } };
};

/** An earlier visit, on which the visitor answered the banner. */
const visitAndChoose = async (answer: "Accept All" | "Reject All"): Promise<void> => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const page = await loadPage();

    await page.arrive();
    await user.click(await screen.findByRole("button", { name: answer }));
    await passTime();
    page.unmount();
};

describe("PostHog and a consent code that has not arrived", () => {
    beforeEach(() => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        network.isReachable = false;
        clearStoredChoice();
        vi.stubEnv("DEV", false);
        vi.stubEnv("VITE_POSTHOG_API_KEY", "phc_test");
        vi.stubEnv("VITE_POSTHOG_HOST", "https://posthog.test");
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => new Response("{}")),
        );
        globalThis.history.replaceState(null, "", "/chat");
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllEnvs();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it.each([
        ["a visitor who has not chosen", undefined],
        ["one who accepted earlier", "Accept All"],
        ["one who rejected earlier", "Reject All"],
    ] as const)("neither starts, stores nor sends anything for %s", async (_name, earlier) => {
        if (earlier) {
            await visitAndChoose(earlier);
        }

        // Whatever PostHog's own store says, even a yes the visitor's choice no longer covers.
        localStorage.setItem(POSTHOG_OWN_CONSENT, "1");
        const before = snapshot();
        const page = await loadPage();

        page.modules.queueEvent("probe", {});

        expect(page.calls).toStrictEqual([]);
        expect(page.requests).toStrictEqual([]);
        expect(page.events).toStrictEqual([]);
        expect(snapshot()).toStrictEqual(before);

        page.unmount();
    });

    it("then starts an accepting visitor opted in, never opted out, with the page view and what was queued", async () => {
        await visitAndChoose("Accept All");
        const page = await loadPage();

        page.modules.queueEvent("probe", {});
        reportFirstNativeLaunch.mockClear();

        expect(reportFirstNativeLaunch).not.toHaveBeenCalled();

        await page.arrive();

        // The launch report runs once PostHog has started, which is opted in by then.
        expect(reportFirstNativeLaunch).toHaveBeenCalled();
        expect(page.calls[0]).toBe("init");
        expect(page.calls).toContain("opt_in_capturing");
        expect(page.calls).not.toContain("opt_out_capturing");
        expect(page.events).toContain("$pageview");
        expect(page.events).toContain("probe");
        expect(page.client.get_explicit_consent_status()).toBe("granted");
        page.unmount();
    });

    it("then starts a rejecting visitor opted out, and never opted in", async () => {
        await visitAndChoose("Reject All");
        const page = await loadPage();

        page.modules.queueEvent("probe", {});
        await page.arrive();

        expect(page.calls[0]).toBe("init");
        expect(page.calls).toContain("opt_out_capturing");
        expect(page.calls).not.toContain("opt_in_capturing");
        expect(page.events).not.toContain("probe");
        expect(page.client.get_explicit_consent_status()).toBe("denied");
        page.unmount();
    });

    it.each([
        ["a visitor who has not chosen", undefined],
        ["one who accepted earlier, whose stored PostHog identity is left alone", "Accept All"],
    ] as const)("starts as for a refusal when the code cannot be loaded, for %s", async (_name, earlier) => {
        vi.spyOn(console, "warn").mockImplementation(() => {});

        if (earlier) {
            await visitAndChoose(earlier);
        }

        const kept = posthogStored();
        const page = await loadPage({ isChunkBlocked: true });

        await vi.waitFor(() => expect(page.calls).toContain("init"));
        await passTime();

        expect(page.calls).not.toContain("opt_in_capturing");
        expect(page.client.has_opted_out_capturing()).toBe(true);
        // Cookieless, as a visitor who has not agreed: the page view is counted, and the flags are asked for.
        expect(page.events).toContain("$pageview");
        expect(page.requests.some((url) => url.includes("/flags/"))).toBe(true);
        expect(page.flags()).toBe("known");
        expect(posthogStored()).toStrictEqual(kept);
        page.unmount();
    });

    it("applies the stored yes when the code arrives after all, and the next page keeps the stored identity", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        await visitAndChoose("Accept All");
        const kept = posthogStored();
        const page = await loadPage({ isChunkBlocked: true });

        await vi.waitFor(() => expect(page.calls).toContain("init"));
        network.isReachable = true;
        await act(async () => {
            globalThis.dispatchEvent(new Event("online"));
        });
        await passTime();

        expect(page.calls).toContain("opt_in_capturing");
        expect(page.client.has_opted_out_capturing()).toBe(false);
        expect(posthogStored()).toStrictEqual(kept);
        page.unmount();

        // Blocked again: the yes given under the throwaway key does not carry over.
        network.isReachable = false;
        const next = await loadPage({ isChunkBlocked: true });

        await vi.waitFor(() => expect(next.calls).toContain("init"));

        expect(next.client.has_opted_out_capturing()).toBe(true);
        next.unmount();
    });
});
