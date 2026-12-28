// @vitest-environment jsdom

/** A document pin shows its document's title and kind, and choosing it opens the document in its chat's canvas, or says so when another chat holds the canvas. */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import DocumentPinBody from "./document-pin-body";

const state = vi.hoisted(() => {
    return {
        openCanvas: vi.fn(),
        showWarning: vi.fn(),
    };
});

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray) => {
            return { id: strings[0], message: strings[0] };
        },
    };
});

vi.mock("@lingui/react/macro", () => {
    const t = (strings: TemplateStringsArray | string, ...values: unknown[]) =>
        typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return {
                i18n: {
                    _: (descriptor: { id?: string; message?: string }) => descriptor.message ?? descriptor.id ?? "",
                },
                t,
            };
        },
    };
});

vi.mock("@/features/chat/core/stores/chat-ui-store", () => {
    return {
        useChatUIStore: {
            getState: () => {
                return { openCanvas: state.openCanvas };
            },
        },
    };
});

vi.mock("@/lib/toast", () => {
    return { showWarning: state.showWarning };
});

const MIGRATION_PLAN = /Migration plan/;

beforeEach(() => {
    state.openCanvas.mockReset();
    state.showWarning.mockReset();
});

describe("DocumentPinBody", () => {
    it("shows the document's title and the label of its kind", () => {
        render(<DocumentPinBody documentId="d-1" documentKind="design" threadId="t-1" title="Launch banner" />);

        expect(screen.getByText("Launch banner")).toBeDefined();
        expect(screen.getByText("Design")).toBeDefined();
    });

    it("opens the document in its chat's canvas when chosen", async () => {
        const user = userEvent.setup();

        state.openCanvas.mockReturnValue(true);
        render(<DocumentPinBody documentId="d-1" documentKind="text" threadId="t-1" title="Migration plan" />);

        await user.click(screen.getByRole("button", { name: MIGRATION_PLAN }));

        expect(state.openCanvas).toHaveBeenCalledWith("d-1", "t-1");
        expect(state.showWarning).not.toHaveBeenCalled();
    });

    it("says so when another chat holds the canvas", async () => {
        const user = userEvent.setup();

        state.openCanvas.mockReturnValue(false);
        render(<DocumentPinBody documentId="d-1" documentKind="text" threadId="t-1" title="Migration plan" />);

        await user.click(screen.getByRole("button", { name: MIGRATION_PLAN }));

        expect(state.showWarning).toHaveBeenCalledWith("Close the document open in another chat to view this one.");
    });
});
