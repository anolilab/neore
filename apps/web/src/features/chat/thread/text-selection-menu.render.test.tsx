import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ComposerRestorePayload } from "@/features/chat/core/utils/composer-restore";
import { onComposerRestore } from "@/features/chat/core/utils/composer-restore";
import { formatQuote } from "@/features/chat/core/utils/quote-selection";
import { isMaskedMessage } from "@/features/chat/files/file-quote";

import TextSelectionMenu from "./text-selection-menu";

vi.mock("@lingui/react/macro", () => {
    return {
        Trans: ({ children }: { children: unknown }) => children,
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return { chat: { pins: { functions: { createPin: { mutationOptions: () => undefined } } } } };
        },
    };
});

vi.mock("@tanstack/react-query", () => {
    return {
        useMutation: () => {
            return { mutate: vi.fn() };
        },
    };
});

/** Selects the text of the element `testId` marks, as a drag with the mouse does. */
const select = (testId: string) => {
    const range = document.createRange();

    range.selectNodeContents(screen.getByTestId(testId));
    globalThis.getSelection()?.removeAllRanges();
    globalThis.getSelection()?.addRange(range);
    fireEvent.mouseUp(document);
};

const mount = (children: ReactNode) =>
    render(
        <>
            {children}
            <TextSelectionMenu threadId="thread-1" />
        </>,
    );

/** What the composer was asked to take. */
const taken: ComposerRestorePayload[] = [];

onComposerRestore((payload) => {
    taken.push(payload);
});

beforeEach(() => {
    taken.length = 0;
    // jsdom lays nothing out, so a range has no box to place the menu by.
    Range.prototype.getBoundingClientRect = () => new DOMRect();
});

afterEach(() => {
    globalThis.getSelection()?.removeAllRanges();
});

describe("the selection menu", () => {
    it("quotes a selection in a message with a link to it, and offers to pin it", async () => {
        mount(
            <div data-message-id="m1">
                <p data-testid="text">A reply</p>
            </div>,
        );
        select("text");

        expect(screen.getByRole("button", { name: "Pin" })).toBeTruthy();

        await userEvent.click(screen.getByRole("button", { name: "Quote in reply" }));

        expect(taken).toMatchObject([{ quote: { messageId: "m1", text: "A reply" } }]);
    });

    it("says of a selection in a masked message that it comes from one, so what quotes it is masked too", async () => {
        mount(
            <div data-masked-text="" data-message-id="m1">
                <p data-testid="text">const total = 1;</p>
            </div>,
        );
        select("text");

        // The server has the message: a part of it is pinned like any other.
        expect(screen.getByRole("button", { name: "Pin" })).toBeTruthy();

        await userEvent.click(screen.getByRole("button", { name: "Quote in reply" }));

        const quoted = taken[0]?.quote?.text ?? "";

        expect(quoted).toBe("(from a message with code or review comments):\nconst total = 1;");
        expect(isMaskedMessage(quoted)).toBe(true);
        expect(isMaskedMessage(`${formatQuote(quoted)}Why?`)).toBe(true);
    });

    it("quotes a selection in a plan, which is in no message: no link, and nothing to pin it to", async () => {
        mount(
            <div data-quotable="">
                <p data-testid="text">Read the code</p>
            </div>,
        );
        select("text");

        expect(screen.queryByRole("button", { name: "Pin" })).toBeNull();

        await userEvent.click(screen.getByRole("button", { name: "Quote in reply" }));

        expect(taken).toMatchObject([{ append: true, quote: { messageId: "", text: "Read the code" } }]);
    });

    it("moves into the menu with Tab from a selection in a plan", async () => {
        mount(
            <div data-quotable="">
                <p data-testid="text">Read the code</p>
            </div>,
        );
        select("text");
        await userEvent.tab();

        expect(screen.getByRole("button", { name: "Quote in reply" }).matches(":focus")).toBe(true);
    });

    it("stays away from text that is neither", () => {
        mount(<p data-testid="text">A label</p>);
        select("text");

        expect(screen.queryByRole("toolbar")).toBeNull();
    });
});
