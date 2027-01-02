/** The consent code arriving after the page, with the real island, library and privacy settings. */
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentType } from "react";
import { hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import ConsentPreferences from "@/features/settings/components/privacy/consent-preferences";

import ConsentHost from "./consent-host";
import type { ConsentIslandProps } from "./consent-island";
import ConsentIsland from "./consent-island";
import { consentDialogRequests, useConsentCodeStatus } from "./consent-requests";
import { clearStoredChoice } from "./consent-test-kit";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

const env = vi.hoisted((): { VITE_C15T_BACKEND_URL?: string; VITE_C15T_MODE?: "c15t" } => {
    return {};
});

vi.mock("@/lib/env", () => {
    return { default: env };
});

const record = vi.hoisted(() => vi.fn(() => null));

const markUnread = vi.hoisted(() => vi.fn());
const passedOn = vi.hoisted(() => vi.fn());

vi.mock("@/lib/analytics/posthog-client", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("@/lib/analytics/posthog-client")>()), setMeasurementConsent: passedOn };
});

vi.mock("@/lib/analytics/measurement-consent", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("@/lib/analytics/measurement-consent")>()), markMeasurementConsentUnread: markUnread };
});

vi.mock("@/providers/measurement-consent-record", () => {
    return { default: record };
});

type Load = () => Promise<ComponentType<ConsentIslandProps>>;

const arrives: Load = async () => ConsentIsland;
const fails = async (): Promise<never> => {
    throw new TypeError("Failed to fetch dynamically imported module");
};

/** A load that arrives when the test says so. */
const held = (): { arrive: () => void; load: Load } => {
    let arrive: () => void = () => {};
    const chunk = new Promise<ComponentType<ConsentIslandProps>>((resolve) => {
        arrive = () => resolve(ConsentIsland);
    });

    return { arrive: () => act(() => arrive()), load: async () => await chunk };
};

const BANNER = '[data-testid="consent-banner-root"]';
const SETTINGS_BUTTON = /consent preferences/iu;

const banner = () => screen.queryByTestId("consent-banner-root");
const settingsButton = () => screen.getByRole("button", { name: SETTINGS_BUTTON });
// eslint-disable-next-line testing-library/no-node-access -- where the focus is, is what is asserted
const focused = () => document.activeElement;

/** Counts every time a banner was put into the document, however briefly. */
const watchBanner = (): { seen: () => number; stop: () => void } => {
    let seen = 0;
    const observer = new MutationObserver((mutations) => {
        const added = mutations.flatMap((mutation) => [...mutation.addedNodes]);

        for (const node of added) {
            // eslint-disable-next-line testing-library/no-node-access -- a banner already removed again is what must be caught, which no query sees
            if (node instanceof Element && (node.matches(BANNER) || node.querySelector(BANNER))) {
                seen += 1;
            }
        }
    });

    observer.observe(document.body, { childList: true, subtree: true });

    return { seen: () => seen, stop: () => observer.disconnect() };
};

/** Lets what is under way finish, before asserting that something did not happen. */
const settle = async (): Promise<void> => {
    await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
    });
};

const person = () => userEvent.setup({ advanceTimers: vi.advanceTimersByTime });

/** An earlier visit of the app's own page, so the choice covers what the app asks about. */
const visitAndChoose = async (answer: "Accept All" | "Reject All"): Promise<void> => {
    const user = person();
    const view = render(<ConsentHost load={arrives} />);

    await user.click(await screen.findByRole("button", { name: answer }));
    await waitFor(() => expect(localStorage.getItem("c15t")).not.toBeNull());
    await settle();
    view.unmount();
    record.mockClear();
};

describe(ConsentHost, () => {
    beforeEach(() => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        clearStoredChoice();
        record.mockClear();
        consentDialogRequests.store.getState().take();
        useConsentCodeStatus.setState({ status: "loading" });
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
    });

    it("renders nothing on the server and hydrates without a mismatch, then loads at once", async () => {
        const load = vi.fn(arrives);
        const page = (
            <main>
                <ConsentHost load={load} />
            </main>
        );
        const container = document.createElement("div");

        expect(renderToString(page)).toBe("<main></main>");
        expect(load).not.toHaveBeenCalled();

        container.innerHTML = "<main></main>";
        document.body.insertAdjacentElement("beforeend", container);
        const mismatch = vi.fn();
        const root = await act(async () => hydrateRoot(container, page, { onRecoverableError: mismatch }));

        expect(load).toHaveBeenCalledOnce();
        await waitFor(() => expect(banner()).not.toBeNull());
        expect(mismatch).not.toHaveBeenCalled();

        act(() => root.unmount());
        container.remove();
    });

    it("shows the banner once to a visitor who has not chosen, leaves the focus alone and is reachable by keyboard", async () => {
        const user = person();
        const watch = watchBanner();

        render(<ConsentHost load={arrives} />);
        await waitFor(() => expect(banner()).not.toBeNull());
        await settle();

        expect(watch.seen()).toBe(1);
        expect(focused()).toBe(document.body);

        await user.tab();

        const inBanner = within(screen.getByTestId("consent-banner-root"));

        expect([...inBanner.queryAllByRole("link"), ...inBanner.getAllByRole("button")]).toContain(focused());
        watch.stop();
    });

    it.each(["Accept All", "Reject All"] as const)("never shows the banner, not even for a moment, after %s", async (answer) => {
        await visitAndChoose(answer);

        const watch = watchBanner();

        render(<ConsentHost load={arrives} />);
        await settle();

        expect(record).toHaveBeenCalled();
        expect(watch.seen()).toBe(0);
        watch.stop();
    });

    it("reads the stored choice and passes it on when headless, and shows nothing", async () => {
        await visitAndChoose("Accept All");
        passedOn.mockClear();

        render(<ConsentHost headless load={arrives} />);
        await settle();

        expect(passedOn).toHaveBeenCalledExactlyOnceWith(true);
        expect(banner()).toBeNull();
        expect(record).not.toHaveBeenCalled();
    });

    it("keeps the app and gives the choice up as unread while the code cannot be loaded, and loads it once back online", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        let isOnline = false;
        const load = vi.fn(async () => (isOnline ? ConsentIsland : await fails()));

        render(
            <>
                <p>the app</p>
                <ConsentHost baseDelay={1} load={load} />
            </>,
        );

        await waitFor(() => expect(useConsentCodeStatus.getState().status).toBe("failed"));
        expect(load).toHaveBeenCalledTimes(4);
        expect(screen.getByText("the app")).toBeTruthy();
        expect(markUnread).toHaveBeenCalledOnce();

        isOnline = true;
        act(() => {
            globalThis.dispatchEvent(new Event("online"));
        });

        await waitFor(() => expect(banner()).not.toBeNull());
    });

    it.each([
        ["a visitor who has not chosen", undefined],
        ["one who accepted earlier", "Accept All"],
        ["one who rejected earlier", "Reject All"],
    ] as const)("keeps a request from the privacy settings until the code arrives, then opens the dialog for %s", async (_name, earlier) => {
        if (earlier) {
            await visitAndChoose(earlier);
        }

        const user = person();
        const chunk = held();

        render(
            <>
                <ConsentPreferences />
                <ConsentHost load={chunk.load} />
            </>,
        );
        await user.click(settingsButton());

        expect(settingsButton().textContent).toBe("Loading consent preferences…");
        expect(settingsButton().getAttribute("aria-busy")).toBe("true");

        chunk.arrive();

        expect(await screen.findByRole("dialog")).toBeTruthy();
        await settle();
        expect(screen.getByRole("dialog")).toBeTruthy();
        expect(consentDialogRequests.store.getState().pending).toBeNull();
    });

    it("says so when the code cannot be loaded, and tries again when asked", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const user = person();
        let isReachable = false;
        const load = vi.fn(async () => (isReachable ? ConsentIsland : await fails()));

        render(
            <>
                <ConsentPreferences />
                <ConsentHost baseDelay={1} load={load} />
            </>,
        );
        await user.click(settingsButton());

        await waitFor(() => expect(screen.getByRole("status").textContent).toContain("could not be loaded"));
        expect(settingsButton().textContent).toBe("Manage consent preferences");

        isReachable = true;
        await user.click(settingsButton());

        expect(await screen.findByRole("dialog")).toBeTruthy();
    });

    it("does not open the dialog on a later page for a request left behind", async () => {
        const user = person();
        const chunk = held();
        const app = (isOnSettings: boolean) => (
            <>
                {isOnSettings && <ConsentPreferences />}
                <ConsentHost load={chunk.load} />
            </>
        );
        const { rerender } = render(app(true));

        await user.click(settingsButton());
        rerender(app(false));
        chunk.arrive();
        await settle();

        expect(screen.queryByRole("dialog")).toBeNull();
    });

    /** A consent code that throws while rendering. */
    const Broken = (): never => {
        throw new Error("the consent library broke");
    };

    const crashingPage = (load: Load) => {
        vi.spyOn(console, "error").mockImplementation(() => {});
        vi.spyOn(console, "warn").mockImplementation(() => {});

        return render(
            <>
                <p>the page</p>
                <ConsentPreferences />
                <ConsentHost load={load} />
            </>,
        );
    };

    const failureText = () => screen.getByRole("status").textContent;
    const hasFailed = async () => await waitFor(() => expect(failureText()).toContain("could not be loaded"));

    it("keeps the page when the consent code throws while rendering, and gives the choice up as unread", async () => {
        markUnread.mockClear();
        const load = vi.fn(async () => Broken);

        crashingPage(load);
        await hasFailed();

        expect(screen.getByText("the page")).toBeTruthy();
        expect(markUnread).toHaveBeenCalledOnce();
        // Not again on its own: a library that always throws must not be loaded in a loop.
        await settle();
        expect(load).toHaveBeenCalledOnce();
    });

    it.each([
        ["a press in the settings", async (user: ReturnType<typeof person>) => await user.click(settingsButton())],
        [
            "coming back online",
            async () =>
                act(() => {
                    globalThis.dispatchEvent(new Event("online"));
                }),
        ],
    ])("tries the consent code once more after it threw, for %s", async (_name, ask) => {
        const user = person();
        const load = vi.fn(async () => Broken);

        crashingPage(load);
        await hasFailed();

        await ask(user);
        await settle();

        expect(load).toHaveBeenCalledTimes(2);
        expect(failureText()).toContain("could not be loaded");
        expect(settingsButton().textContent).toBe("Manage consent preferences");
    });

    it("shows no failure while it loads again, and opens the dialog when that works", async () => {
        const user = person();
        const chunk = held();
        let isBroken = true;

        crashingPage(async () => (isBroken ? Broken : await chunk.load()));
        await hasFailed();

        isBroken = false;
        await user.click(settingsButton());

        expect(failureText()).toBe("");
        expect(settingsButton().textContent).toBe("Loading consent preferences…");

        chunk.arrive();

        expect(await screen.findByRole("dialog")).toBeTruthy();
    });

    it("asks the consent backend the build names, in that mode", async () => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
        const backend = vi.fn(async (_input: RequestInfo | URL) => await new Promise<never>(() => {}));

        vi.stubGlobal("fetch", backend);
        Object.assign(env, { VITE_C15T_BACKEND_URL: "https://consent.example.test", VITE_C15T_MODE: "c15t" });
        // The island reads the mode when it loads: a fresh one, as in a build made for that mode.
        vi.resetModules();
        const { default: HostedIsland } = await import("./consent-island");

        render(<ConsentHost load={async () => HostedIsland} />);

        await waitFor(() => expect(backend).toHaveBeenCalled());
        expect(String(backend.mock.calls[0]?.[0])).toContain("https://consent.example.test/init");
        delete env.VITE_C15T_MODE;
        delete env.VITE_C15T_BACKEND_URL;
        vi.unstubAllGlobals();
    });
});
