import { render, screen } from "@testing-library/react";
import { renderToString } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useUIStateStore } from "@/features/layout/stores/ui-state-store";

import MessageTimestamp from "./message-timestamp";

// Unit tests do not compile the Lingui macros.
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { i18n: { locale: "en" } };
        },
    };
});

const AT = Date.UTC(2026, 11, 26, 6, 28, 32);
const TOKYO_TIME = /3:28/u;
const { preferences } = useUIStateStore.getState();

const showTimestamps = (shown: boolean): void => {
    useUIStateStore.setState({ preferences: { ...preferences, showTimestamps: shown } });
};

afterEach(() => {
    vi.unstubAllEnvs();
    useUIStateStore.setState({ preferences });
});

describe(MessageTimestamp, () => {
    it("hydrates in another time zone than the server's without a mismatch, and then shows the reader's time", async () => {
        showTimestamps(true);
        vi.stubEnv("TZ", "UTC");

        const container = document.body.appendChild(document.createElement("div"));

        container.innerHTML = renderToString(<MessageTimestamp createdAt={AT} />);
        vi.stubEnv("TZ", "Asia/Tokyo");

        const onRecoverableError = vi.fn();

        render(<MessageTimestamp createdAt={AT} />, { container, hydrate: true, onRecoverableError });

        await expect(screen.findByText(TOKYO_TIME)).resolves.toBeDefined();
        expect(onRecoverableError).not.toHaveBeenCalled();
    });

    it.each([
        ["the setting is off", false, AT],
        ["a row has no creation time", true, NaN],
    ])("shows nothing when %s", (_case, shown, createdAt) => {
        showTimestamps(shown);

        expect(render(<MessageTimestamp createdAt={createdAt} />).container.textContent).toBe("");
    });
});
