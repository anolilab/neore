import { ConsentProvider, local } from "@c15t/react";
import { ConsentBanner } from "@c15t/react/components/consent-banner";
import { ConsentDialog as StockDialog } from "@c15t/react/components/consent-dialog";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentType } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import ConsentPreferences from "@/features/settings/components/privacy/consent-preferences";

import ConsentDialog from "./consent-dialog";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

const MODE = local({ acknowledgeNoRecords: true });

const show = (load: () => Promise<ComponentType>) =>
    render(
        <ConsentProvider options={{ consentCategories: ["necessary", "measurement"], mode: MODE }}>
            <ConsentPreferences />
            <ConsentBanner />
            <ConsentDialog baseDelay={1} load={load} />
        </ConsentProvider>,
    );

const loads = async (): Promise<ComponentType> => StockDialog;
const fails = async (): Promise<ComponentType> => {
    throw new TypeError("Failed to fetch dynamically imported module");
};

const banner = () => screen.findByTestId("consent-banner-root");
const customize = () => screen.findByRole("button", { name: "Customize" });

describe(ConsentDialog, () => {
    beforeEach(() => {
        localStorage.clear();
        // eslint-disable-next-line unicorn/no-document-cookie -- jsdom has no Cookie Store, and the choice of one test must not reach the next
        document.cookie = "c15t=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/";
    });

    it("opens from the banner and from the privacy settings", async () => {
        const user = userEvent.setup();
        const { unmount } = show(loads);

        await user.click(await customize());
        expect(await screen.findByRole("dialog")).toBeInstanceOf(HTMLElement);
        unmount();

        show(loads);
        await banner();
        await user.click(screen.getByRole("button", { name: "Manage Consent Preferences" }));
        expect(await screen.findByRole("dialog")).toBeInstanceOf(HTMLElement);
    });

    it("keeps the banner, and its refusal, while the dialog cannot be loaded", async () => {
        const user = userEvent.setup();
        const load = vi.fn(fails);

        show(load);
        await user.click(await customize());

        expect(await banner()).toBeInstanceOf(HTMLElement);
        await waitFor(() => expect(load.mock.calls.length).toBeGreaterThanOrEqual(4));
        expect(await banner()).toBeInstanceOf(HTMLElement);

        await user.click(screen.getByRole("button", { name: "Reject All" }));
        await waitFor(() => expect(screen.queryByTestId("consent-banner-root")).toBeNull());
        expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("keeps the banner until a slow dialog arrives, then opens it", async () => {
        const user = userEvent.setup();
        let arrive: (dialog: ComponentType) => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        const dialog = new Promise<ComponentType>((resolve) => {
            arrive = resolve;
        });

        show(async () => await dialog);
        await user.click(await customize());
        expect(await banner()).toBeInstanceOf(HTMLElement);

        act(() => arrive(StockDialog));
        expect(await screen.findByRole("dialog")).toBeInstanceOf(HTMLElement);
    });
});
