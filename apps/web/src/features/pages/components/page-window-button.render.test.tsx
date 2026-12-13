// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import PageWindowButton from "./page-window-button";

const state = vi.hoisted(() => {
    return { openPageWindow: vi.fn(async () => true), pageWindows: false };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@/lib/native/bridge", () => {
    return { openPageWindow: state.openPageWindow };
});

vi.mock("@/lib/native/use-native-capability", () => {
    return { useNativeCapability: () => state.pageWindows };
});

afterEach(() => {
    cleanup();
    state.pageWindows = false;
    state.openPageWindow.mockClear();
});

describe("the page window button", () => {
    it("renders nothing in a browser or a shell without the page-windows capability", () => {
        render(<PageWindowButton pageId="page_1" />);

        expect(screen.queryByRole("button")).toBeNull();
    });

    it("opens this page's own window on click when the shell advertises it", () => {
        state.pageWindows = true;

        render(<PageWindowButton pageId="page_1" />);
        fireEvent.click(screen.getByRole("button", { name: "Open in new window" }));

        expect(state.openPageWindow).toHaveBeenCalledWith("page_1");
    });
});
