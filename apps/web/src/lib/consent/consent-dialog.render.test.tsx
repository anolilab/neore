/** Opening the consent dialog from the banner and from the privacy settings, before and after the policy has arrived. */
import { ConsentProvider, hosted } from "@c15t/react";
import { ConsentBanner } from "@c15t/react/components/consent-banner";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import ConsentPreferences from "@/features/settings/components/privacy/consent-preferences";

import ConsentDialog from "./consent-dialog";
import { consentDialogRequests, useConsentCodeStatus } from "./consent-requests";
import { answerAsConsentBackend, clearStoredChoice, LOCAL_MODE } from "./consent-test-kit";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

const show = ({ isHosted = false }: { isHosted?: boolean } = {}) =>
    render(
        <ConsentProvider
            options={{
                consentCategories: ["necessary", "measurement"],
                mode: isHosted ? hosted({ backendURL: "https://consent.example.test" }) : LOCAL_MODE,
            }}
        >
            <ConsentPreferences />
            <ConsentBanner />
            <ConsentDialog />
        </ConsentProvider>,
    );

const SETTINGS_BUTTON = /consent preferences/iu;

const settingsButton = () => screen.getByRole("button", { name: SETTINGS_BUTTON });

const settle = async (): Promise<void> => {
    await act(async () => {
        await vi.advanceTimersByTimeAsync(100);
    });
};

const person = () => userEvent.setup({ advanceTimers: vi.advanceTimersByTime });

/** A consent backend whose answer to `/init` waits until the test lets it go, or fails it. */
const heldBackend = (): { answer: () => Promise<void>; fail: () => Promise<void> } => {
    let release: (isReachable: boolean) => void = () => {};
    const released = new Promise<boolean>((resolve) => {
        release = resolve;
    });

    vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) => {
            if (!(await released)) {
                throw new TypeError("offline");
            }

            return answerAsConsentBackend(input, "a");
        }),
    );

    const letGo = (isReachable: boolean) => async () => {
        release(isReachable);
        await settle();
    };

    return { answer: letGo(true), fail: letGo(false) };
};

/** An earlier visit under the backend's policy. */
const visitAndChoose = async (answer: "Accept All" | "Reject All"): Promise<void> => {
    await heldBackend().answer();
    const user = person();
    const { unmount } = show({ isHosted: true });

    await user.click(await screen.findByRole("button", { name: answer }));
    await waitFor(() => expect(localStorage.getItem("c15t")).not.toBeNull());
    await settle();
    unmount();
};

describe(ConsentDialog, () => {
    beforeEach(() => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        vi.spyOn(console, "warn").mockImplementation(() => {});
        clearStoredChoice();
        consentDialogRequests.store.getState().take();
        useConsentCodeStatus.setState({ status: "ready" });
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
        vi.restoreAllMocks();
    });

    it("opens from the banner and from the privacy settings", async () => {
        const user = person();
        const { unmount } = show();

        await user.click(await screen.findByRole("button", { name: "Customize" }));
        expect(await screen.findByRole("dialog")).toBeInstanceOf(HTMLElement);
        expect(screen.queryByTestId("consent-banner-root")).toBeNull();
        unmount();

        show();
        await screen.findByTestId("consent-banner-root");
        await user.click(settingsButton());
        expect(await screen.findByRole("dialog")).toBeInstanceOf(HTMLElement);
    });

    it("comes with the consent code: asked for, it is open with nothing more to load", async () => {
        const page = (hasDialog: boolean) => (
            <ConsentProvider options={{ consentCategories: ["necessary", "measurement"], mode: LOCAL_MODE }}>
                <ConsentBanner />
                {hasDialog && <ConsentDialog />}
            </ConsentProvider>
        );
        const { rerender } = render(page(false));

        await screen.findByTestId("consent-banner-root");
        consentDialogRequests.request(true);
        rerender(page(true));

        // No await: a second load would not have arrived yet.
        expect(screen.getByRole("dialog")).toBeInstanceOf(HTMLElement);
    });

    describe.each([
        ["a visitor who has not chosen", undefined],
        ["one who accepted earlier", "Accept All"],
        ["one who rejected earlier", "Reject All"],
    ] as const)("asked for before the policy has arrived, by %s", (_name, earlier) => {
        const askEarly = async (): Promise<ReturnType<typeof heldBackend>> => {
            if (earlier) {
                await visitAndChoose(earlier);
            }

            const backend = heldBackend();
            const user = person();

            show({ isHosted: true });
            await settle();
            await user.click(settingsButton());
            await settle();

            expect(settingsButton().textContent).toBe("Loading consent preferences…");
            expect(screen.queryByRole("dialog")).toBeNull();

            return backend;
        };

        it("keeps the request and opens the dialog when the policy arrives", async () => {
            const backend = await askEarly();

            await backend.answer();

            expect(await screen.findByRole("dialog")).toBeInstanceOf(HTMLElement);
            await settle();
            expect(screen.getByRole("dialog")).toBeInstanceOf(HTMLElement);
            expect(consentDialogRequests.store.getState().pending).toBeNull();
        });

        it("says that the preferences cannot be shown when the policy cannot be had", async () => {
            const backend = await askEarly();

            await backend.fail();

            await waitFor(() => expect(screen.getByRole("status").textContent).toContain("could not be loaded"));
            expect(settingsButton().textContent).toBe("Manage consent preferences");
            expect(screen.queryByRole("dialog")).toBeNull();
        });
    });
});
