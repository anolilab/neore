// @vitest-environment jsdom

/**
 * The shell's search field: its input and its clear button have no visible text, so each needs an accessible name of its own
 * (the placeholder is only a hint), and the field is the one `data-search-input` the Focus Search shortcut finds.
 */
import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                t: (strings: TemplateStringsArray | string, ...values: unknown[]) =>
                    typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values),
            };
        },
    };
});

const { default: SearchBar } = await import("./search-bar");

const baseProps = {
    onSearchQueryChange: () => {},
    searchQuery: "report",
    searchType: "threads" as const,
};

describe("SearchBar", () => {
    it("labels the input and the clear button", () => {
        render(<SearchBar {...baseProps} />);

        expect(screen.getByRole("textbox", { name: "Search thread titles and summaries" })).toBeTruthy();
        expect(screen.getByRole("button", { name: "Clear search" })).toBeTruthy();
    });

    it("labels the input for message search", () => {
        render(<SearchBar {...baseProps} searchType="messages" />);

        expect(screen.getByRole("textbox", { name: "Search message content" })).toBeTruthy();
    });

    it("names what the Shared view searches, whatever search type is passed", () => {
        render(<SearchBar {...baseProps} isShared searchType="messages" />);

        expect(screen.getByRole("textbox", { name: "Search shared chats by title or owner" }).getAttribute("placeholder")).toBe("Search shared chats...");
    });

    it("asks for chats in the field and marks it for the Focus Search shortcut", () => {
        render(<SearchBar {...baseProps} searchQuery="" />);

        const input = screen.getByRole("textbox");

        expect(input.getAttribute("placeholder")).toBe("Search chats");
        expect(Object.hasOwn(input.dataset, "searchInput")).toBe(true);
    });

    it("shows the shortcut hint while the field is empty, and the clear button instead once something is typed", () => {
        const { rerender } = render(<SearchBar {...baseProps} hint="Ctrl Shift F" searchQuery="" />);

        expect(screen.getByText("Ctrl Shift F")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Clear search" })).toBeNull();

        rerender(<SearchBar {...baseProps} hint="Ctrl Shift F" />);

        expect(screen.queryByText("Ctrl Shift F")).toBeNull();
        expect(screen.getByRole("button", { name: "Clear search" })).toBeTruthy();
    });

    it("types into the change handler and clears through it", () => {
        const onSearchQueryChange = vi.fn();

        render(<SearchBar {...baseProps} onSearchQueryChange={onSearchQueryChange} />);

        fireEvent.change(screen.getByRole("textbox"), { target: { value: "budget" } });

        expect(onSearchQueryChange).toHaveBeenCalledWith("budget");

        fireEvent.click(screen.getByRole("button", { name: "Clear search" }));

        expect(onSearchQueryChange).toHaveBeenCalledWith("");
    });

    it("puts the focus back in the field it cleared, since the clear button leaves with the query", () => {
        render(<SearchBar {...baseProps} />);

        const clear = screen.getByRole("button", { name: "Clear search" });

        clear.focus();
        fireEvent.click(clear);

        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).toBe(screen.getByRole("textbox"));
    });

    it("sets a phone sheet's field at 16px, so a focus does not zoom the page", () => {
        render(<SearchBar {...baseProps} size="sheet" />);

        expect(screen.getByRole("textbox").className).toContain("text-base");
    });
});
