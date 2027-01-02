/** A visitor who chose on an earlier page, made with the real library: what it stored is what the code under test reads. */
import { ConsentProvider, local } from "@c15t/react";
import { ConsentBanner } from "@c15t/react/components/consent-banner";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement } from "react";

export const LOCAL_MODE = local({ acknowledgeNoRecords: true });

const STORAGE_KEY = "c15t";

export const clearStoredChoice = (): void => {
    localStorage.clear();
    sessionStorage.clear();

    for (const cookie of document.cookie.split(";")) {
        // eslint-disable-next-line unicorn/no-document-cookie -- jsdom has no Cookie Store, and the choice of one test must not reach the next
        document.cookie = `${cookie.split("=", 1)[0]?.trim() ?? ""}=; expires=Thu, 01 Jan 1970 00:00:00 GMT; path=/`;
    }
};

/** Answers the banner as a person would, and leaves the page. */
export const chooseOnEarlierPage = async (answer: "Accept All" | "Reject All"): Promise<void> => {
    const user = userEvent.setup();
    const { unmount } = render(
        createElement(ConsentProvider, {
            children: createElement(ConsentBanner),
            options: { consentCategories: ["necessary", "measurement"], mode: LOCAL_MODE },
        }),
    );

    await user.click(await screen.findByRole("button", { name: answer }));
    await waitFor(() => {
        if (localStorage.getItem(STORAGE_KEY) === null) {
            throw new Error("the choice is not stored yet");
        }
    });
    unmount();
};
