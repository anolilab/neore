/**
 * What PostHog is told of the choice, with the real consent library. The library answers "not granted" for everyone until it has read
 * the stored choice and has its policy: none of that may reach PostHog as the visitor's answer.
 */
import { ConsentProvider, hosted, useSaveConsents, useSetActiveUI, useSnapshot } from "@c15t/react";
import { ConsentBanner } from "@c15t/react/components/consent-banner";
import { ConsentDialog } from "@c15t/react/components/consent-dialog";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { FC } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { chooseOnEarlierPage, clearStoredChoice, LOCAL_MODE } from "@/lib/consent/consent-test-kit";

import PostHogConsentSync, { SETTLE_WAIT_MS } from "./posthog-consent-sync";

const analytics = vi.hoisted(() => {
    return {
        apply: vi.fn(),
        client: { __loaded: true },
        setMeasurementConsent: vi.fn<(granted: boolean) => void>(),
    };
});

vi.mock("@/lib/analytics/posthog-client", () => {
    return { getPostHog: () => analytics.client, setMeasurementConsent: analytics.setMeasurementConsent };
});

vi.mock("./analytics-provider", () => {
    return { applyMeasurementConsent: analytics.apply };
});

/** Every answer PostHog got, in order. */
const answers = (): boolean[] => analytics.setMeasurementConsent.mock.calls.map(([granted]) => granted);

const Controls: FC = () => {
    const save = useSaveConsents();
    const setActiveUI = useSetActiveUI();
    const { resolution } = useSnapshot();

    return (
        <>
            <output data-testid="policy">{resolution.status}</output>
            <button
                onClick={() => {
                    save("all").catch(() => {});
                }}
                type="button"
            >
                Grant
            </button>
            <button
                onClick={() => {
                    save("none").catch(() => {});
                }}
                type="button"
            >
                Withdraw
            </button>
            <button onClick={() => setActiveUI("dialog")} type="button">
                Settings
            </button>
        </>
    );
};

const page = ({ isHosted = false }: { isHosted?: boolean } = {}) =>
    render(
        <ConsentProvider
            options={{
                consentCategories: ["necessary", "measurement"],
                mode: isHosted ? hosted({ backendURL: "https://consent.example.test" }) : LOCAL_MODE,
            }}
        >
            <PostHogConsentSync isHosted={isHosted} />
            <Controls />
            <ConsentBanner />
            <ConsentDialog />
        </ConsentProvider>,
    );

const passTime = async (ms: number): Promise<void> => {
    await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
    });
};

beforeEach(() => {
    clearStoredChoice();
    analytics.apply.mockClear();
    analytics.setMeasurementConsent.mockClear();
});

afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
});

describe("with the policy resolved in the browser", () => {
    it.each([
        ["a visitor with no choice", undefined, [false]],
        ["one who accepted earlier, never as refused first", "Accept All", [true]],
        ["one who rejected earlier", "Reject All", [false]],
    ] as const)("forwards one answer for %s", async (_name, earlier, expected) => {
        if (earlier) {
            await chooseOnEarlierPage(earlier);
        }

        page();

        await vi.waitFor(() => expect(answers()).toStrictEqual(expected));
        await vi.waitFor(() => expect(analytics.apply).toHaveBeenLastCalledWith(analytics.client, expected[0]));
        expect(answers()).toStrictEqual(expected);
    });

    it("forwards a choice made on the banner, and a withdrawal at once", async () => {
        const user = userEvent.setup();

        page();
        await user.click(await screen.findByRole("button", { name: "Accept All" }));
        await vi.waitFor(() => expect(answers()).toStrictEqual([false, true]));

        await user.click(screen.getByRole("button", { name: "Withdraw" }));
        await vi.waitFor(() => expect(answers()).toStrictEqual([false, true, false]));
        expect(analytics.apply).toHaveBeenLastCalledWith(analytics.client, false);
    });

    it("forwards a choice saved in the dialog", async () => {
        const user = userEvent.setup();

        await chooseOnEarlierPage("Accept All");
        page();
        await vi.waitFor(() => expect(answers()).toStrictEqual([true]));

        await user.click(screen.getByRole("button", { name: "Settings" }));
        await user.click(await screen.findByRole("button", { name: "Reject All" }));

        await vi.waitFor(() => expect(answers()).toStrictEqual([true, false]));
    });

    it("follows a choice another tab stored", async () => {
        await chooseOnEarlierPage("Reject All");
        const rejected = localStorage.getItem("c15t") ?? "";

        clearStoredChoice();
        await chooseOnEarlierPage("Accept All");
        page();
        await vi.waitFor(() => expect(answers()).toStrictEqual([true]));

        // The other tab wrote a later refusal: the same record, newer than the one this page holds and not in the future.
        const held = JSON.parse(localStorage.getItem("c15t") ?? "") as { categories: { measurement: { confirmedAt: number } } };
        const record = JSON.parse(rejected) as { categories: { measurement: { confirmedAt: number } } };

        record.categories.measurement.confirmedAt = held.categories.measurement.confirmedAt + 1;
        localStorage.setItem("c15t", JSON.stringify(record));
        act(() => {
            globalThis.dispatchEvent(new StorageEvent("storage", { key: "c15t" }));
        });

        await vi.waitFor(() => expect(answers()).toStrictEqual([true, false]));
    });
});

/**
 * A consent backend's `/init`, as the library reads it (`policyResolution` of contract version 1); `revision` stands for the policy's
 * text, and a new one asks a visitor who agreed to the old one again. Anything else it is sent is accepted.
 */
const consentBackend = (revision: string) =>
    vi.fn(async (input: RequestInfo | URL) => {
        if (!String(input).includes("/init")) {
            return Response.json({});
        }

        const policy = {
            actions: { allowed: ["accept", "customize", "reject"], equivalent: [["accept", "reject"]], required: ["accept", "reject"] },
            copyRevision: null,
            id: "eu",
            model: "opt-in",
            preselectedCategories: [],
            privacySignals: { gpc: { denyCategories: [] } },
            prompt: "choice",
            proof: { storeIp: false, storeLanguage: false, storeUserAgent: false },
            rights: ["disclosure", "preferences"],
            scope: ["measurement"],
            scopeMode: "strict",
            validity: { choiceMs: 31_536_000_000, noticeMs: 31_536_000_000 },
        };
        const print = revision.repeat(64);

        return Response.json({
            location: { countryCode: "DE", regionCode: null },
            policyResolution: {
                fingerprints: { choice: print, notice: print, policy: print },
                matchedBy: "default",
                policy,
                policyId: "eu",
                status: "matched",
                version: 1,
            },
            translations: { language: "en", translations: {} },
        });
    });

const policyStatus = () => screen.getByTestId("policy").textContent;

/** A visitor who chose on an earlier page, under the backend's policy of `revision`. */
const chooseAtTheBackend = async (button: "Grant" | "Withdraw" | undefined, revision = "a"): Promise<void> => {
    vi.stubGlobal("fetch", consentBackend(revision));
    const user = userEvent.setup();
    const { unmount } = page({ isHosted: true });

    await vi.waitFor(() => expect(policyStatus()).toBe("matched"));
    await vi.waitFor(() => expect(answers()).toStrictEqual([false]));

    if (button) {
        await user.click(screen.getByRole("button", { name: button }));
        await vi.waitFor(() => expect(localStorage.getItem("c15t")).not.toBeNull());
    }

    unmount();
    analytics.setMeasurementConsent.mockClear();
};

describe("with a consent backend that answers", () => {
    it.each([
        ["a visitor with no choice", undefined, false],
        ["one who accepted earlier", "Grant", true],
        ["one who rejected earlier", "Withdraw", false],
    ] as const)("forwards one answer for %s", async (_name, earlier, expected) => {
        await chooseAtTheBackend(earlier);
        vi.stubGlobal("fetch", consentBackend("a"));
        page({ isHosted: true });

        await vi.waitFor(() => expect(policyStatus()).toBe("matched"));
        await vi.waitFor(() => expect(answers()).toStrictEqual([expected]));
    });

    it("withdraws a stored yes the backend's new policy no longer covers", async () => {
        await chooseAtTheBackend("Grant");
        vi.stubGlobal("fetch", consentBackend("b"));

        page({ isHosted: true });

        // The stored yes while the request is out, then the backend's answer.
        await vi.waitFor(() => expect(answers()).toStrictEqual([true, false]));
        expect(policyStatus()).toBe("matched");
        expect(analytics.apply).toHaveBeenLastCalledWith(analytics.client, false);
    });

    it("withdraws a stored yes when the backend fails, as the library refuses then", async () => {
        await chooseAtTheBackend("Grant");
        vi.spyOn(console, "warn").mockImplementation(() => {});
        vi.stubGlobal(
            "fetch",
            vi.fn(async () => {
                throw new TypeError("offline");
            }),
        );

        page({ isHosted: true });

        await vi.waitFor(() => expect(answers()).toStrictEqual([true, false]));
        expect(policyStatus()).toBe("failed");
    });
});

describe("with a consent backend that has not answered", () => {
    beforeEach(() => {
        vi.spyOn(console, "warn").mockImplementation(() => {});
    });

    const backend = (answer: () => Promise<Response>): void => {
        vi.stubGlobal("fetch", vi.fn(answer));
    };

    const hangs = async (): Promise<Response> => await new Promise<never>(() => {});

    it.each([
        ["Accept All", true],
        ["Reject All", false],
    ] as const)("takes the stored %s without waiting", async (earlier, expected) => {
        await chooseOnEarlierPage(earlier);
        vi.useFakeTimers();
        backend(hangs);

        page({ isHosted: true });
        await passTime(100);

        expect(answers()).toStrictEqual([expected]);

        await passTime(SETTLE_WAIT_MS * 2);

        expect(answers()).toStrictEqual([expected]);
    });

    it("keeps a stored yes restricted under a Global Privacy Control signal", async () => {
        await chooseOnEarlierPage("Accept All");
        vi.useFakeTimers();
        backend(hangs);
        vi.stubGlobal("navigator", Object.create(navigator, { globalPrivacyControl: { value: true } }) as Navigator);

        page({ isHosted: true });
        await passTime(100);

        expect(answers()).toStrictEqual([false]);
    });

    it("waits for a visitor who has not chosen, and no longer than its bound", async () => {
        vi.useFakeTimers();
        backend(hangs);

        page({ isHosted: true });
        await passTime(SETTLE_WAIT_MS - 100);

        expect(answers()).toStrictEqual([]);

        await passTime(200);

        expect(answers()).toStrictEqual([false]);
    });

    it("takes a backend that cannot be reached as a refusal", async () => {
        vi.useFakeTimers();
        backend(async () => {
            throw new TypeError("offline");
        });

        page({ isHosted: true });
        await passTime(100);

        expect(answers()).toStrictEqual([false]);
    });
});
