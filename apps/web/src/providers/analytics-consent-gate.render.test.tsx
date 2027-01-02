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
    /** Asks for the consent dialog, as the privacy settings do. */
    openDialog: () => void;
    requests: string[];
    /** What the app calls on a sign-out. */
    signOut: () => void;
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
const loadPage = async ({
    beforeStart,
    isChunkBlocked = false,
}: {
    /** Runs at mount, before PostHog can have started. */
    beforeStart?: (modules: Page["modules"]) => void;
    isChunkBlocked?: boolean;
} = {}): Promise<Page> => {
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

    const optIn = client.opt_in_capturing.bind(client);
    const optOut = client.opt_out_capturing.bind(client);

    client.opt_in_capturing = (options) => {
        calls.push("opt_in_capturing");
        optIn(options);
    };
    client.opt_out_capturing = () => {
        calls.push("opt_out_capturing");
        optOut();
    };

    vi.doMock("@/lib/analytics/posthog-js", () => {
        return { posthog: client };
    });

    const [
        { default: AnalyticsProvider },
        { default: ConsentHost },
        { default: ConsentIsland },
        modules,
        { consentDialogRequests },
        { resetAnalyticsIdentity },
    ] = await Promise.all([
        import("./analytics-provider"),
        import("@/lib/consent/consent-host"),
        import("@/lib/consent/consent-island"),
        import("@/lib/analytics/posthog-client"),
        import("@/lib/consent/consent-requests"),
        import("@/lib/analytics/track"),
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

    if (beforeStart) {
        expect(calls).toStrictEqual([]);
        act(() => beforeStart(modules));
    }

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
        openDialog: () => act(() => consentDialogRequests.request(true)),
        requests,
        signOut: () => act(() => resetAnalyticsIdentity()),
        unmount: view.unmount,
    };
};

const snapshot = () => {
    return { cookie: document.cookie, local: { ...localStorage }, session: { ...sessionStorage } };
};

const ACCOUNT = { user: { id: "user-1" } };

/** An earlier visit, on which the visitor answered the banner, signed in if `identity` says so. */
const visitAndChoose = async (answer: "Accept All" | "Reject All", identity?: typeof ACCOUNT): Promise<void> => {
    const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
    const page = await loadPage();

    await page.arrive();
    await user.click(await screen.findByRole("button", { name: answer }));
    await passTime();

    if (identity) {
        act(() => page.modules.setAnalyticsIdentity(identity));
        await passTime();
    }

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
        reportFirstNativeLaunch.mockClear();
        const page = await loadPage();

        page.modules.queueEvent("probe", {});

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

    /** A page with the consent code blocked, for an account that accepted and signed in on an earlier visit. */
    const blockedPageOfAccount = async (): Promise<Page> => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        await visitAndChoose("Accept All", ACCOUNT);

        expect(posthogStored().identity).toContain(ACCOUNT.user.id);

        const page = await loadPage({ isChunkBlocked: true });

        await vi.waitFor(() => expect(page.calls).toContain("init"));
        act(() => page.modules.setAnalyticsIdentity(ACCOUNT));
        await passTime();
        // The server reads the cookie.
        expect(posthogStored().cookie).toHaveLength(1);

        return page;
    };

    const nothingOfTheIdentity = { cookie: [], identity: null };

    it.each([
        ["signs out", (page: Page) => page.signOut()],
        ["has their session end", (page: Page) => act(() => page.modules.setAnalyticsIdentity({}))],
    ])("removes the stored identity when the account on a blocked page %s, and not before", async (_name, leave) => {
        const page = await blockedPageOfAccount();

        // Who stays signed in keeps theirs.
        expect(posthogStored().identity).toContain(ACCOUNT.user.id);

        leave(page);
        await passTime();

        expect(posthogStored()).toMatchObject(nothingOfTheIdentity);
        // PostHog's own consent belongs to the browser, as after `reset()` on any page.
        expect(posthogStored().consent).toBe("1");
        page.unmount();
    });

    it("removes the stored identity when the account's session ends on a blocked page before PostHog has started", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        await visitAndChoose("Accept All", ACCOUNT);

        expect(posthogStored().cookie).toHaveLength(1);

        const page = await loadPage({
            beforeStart: (modules) => {
                modules.setAnalyticsIdentity(ACCOUNT);
                modules.setAnalyticsIdentity({});
            },
            isChunkBlocked: true,
        });

        await vi.waitFor(() => expect(page.calls).toContain("init"));
        await passTime();

        expect(posthogStored()).toMatchObject(nothingOfTheIdentity);
        page.unmount();
    });

    it("keeps a stored refusal as it is when the code arrives late and says no", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        await visitAndChoose("Reject All");

        expect(posthogStored().consent).toBe("0");

        const page = await loadPage({ isChunkBlocked: true });

        await vi.waitFor(() => expect(page.calls).toContain("init"));
        network.isReachable = true;
        await act(async () => {
            globalThis.dispatchEvent(new Event("online"));
        });
        await passTime();

        // Another tab reads this store as it runs: without the refusal it would stop counting cookieless.
        expect(posthogStored().consent).toBe("0");
        page.unmount();
    });

    it("leaves a sign-out on a page that started normally to PostHog, which keeps a new anonymous identity", async () => {
        await visitAndChoose("Accept All", ACCOUNT);
        const page = await loadPage();

        await page.arrive();
        act(() => page.modules.setAnalyticsIdentity(ACCOUNT));
        page.signOut();
        await passTime();

        expect(posthogStored().identity).toContain("distinct_id");
        expect(posthogStored().identity).not.toContain(ACCOUNT.user.id);
        page.unmount();
    });

    it("removes the stored yes and identity at once when consent is withdrawn after the code arrived late", async () => {
        const page = await blockedPageOfAccount();

        network.isReachable = true;
        await act(async () => {
            globalThis.dispatchEvent(new Event("online"));
        });
        await passTime();

        // The stored yes is applied to the page, and what was stored stays.
        expect(posthogStored()).toMatchObject({ consent: "1" });
        expect(posthogStored().identity).toContain(ACCOUNT.user.id);

        const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });

        page.openDialog();
        await user.click(await screen.findByRole("button", { name: "Reject All" }));
        await passTime();

        // The refusal `opt_out_capturing` would have stored, and no identity.
        expect(posthogStored()).toStrictEqual({ consent: "0", ...nothingOfTheIdentity });
        page.unmount();
    });
});
