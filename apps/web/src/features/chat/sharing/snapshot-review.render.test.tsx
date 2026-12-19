// @vitest-environment jsdom

/**
 * The snapshot review step: what the owner reads before a link exists (the count, the text a reader will see, whether tool details go
 * along), the audience choice that is off when the chat has no organization, and the two ways out.
 */
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

const { default: SnapshotReview } = await import("./snapshot-review");

const PREVIEW_LABEL = /What readers will see/u;
// The tool is named as the reader page names it (`formatToolName`), not by its identifier.
const USED_TOOL = /Used web search/u;

type Draft = Parameters<typeof SnapshotReview>[0]["draft"];

const draft = (overrides: Partial<Draft> = {}): Draft => {
    return {
        canUseOrganization: true,
        messages: [
            {
                createdAt: 1,
                id: "m0",
                parts: [
                    { text: "what is the key?", type: "text" },
                    { mediaType: "application/pdf", type: "attachment" },
                ],
                role: "user",
            },
            {
                createdAt: 2,
                id: "m1",
                parts: [
                    { text: "It is «redacted»", type: "text" },
                    { title: "Docs", type: "source-url", url: "https://example.com/docs" },
                    { input: '{"query":"key"}', output: '{"found":"«redacted»"}', toolName: "web_search", type: "tool" },
                ],
                role: "assistant",
            },
        ],
        ...overrides,
    };
};

const setup = (overrides: Partial<Parameters<typeof SnapshotReview>[0]> = {}) => {
    const handlers = {
        onAudienceChange: vi.fn(),
        onCancel: vi.fn(),
        onCreate: vi.fn(),
        onDaysChange: vi.fn(),
        onIncludeToolDetailsChange: vi.fn(),
    };

    render(<SnapshotReview audience="anyone" creating={false} days={7} draft={draft()} includeToolDetails={false} {...handlers} {...overrides} />);

    return handlers;
};

describe("SnapshotReview", () => {
    it("shows the count and the text a reader will see, with files as hidden placeholders and tool calls with their redacted details", () => {
        setup();

        expect(screen.getByText("Messages: 2")).toBeTruthy();

        const preview = screen.getByRole("list", { name: PREVIEW_LABEL });

        expect(within(preview).getByText("what is the key?")).toBeTruthy();
        expect(within(preview).getByText("Attachment (hidden)")).toBeTruthy();
        expect(within(preview).getByText("It is «redacted»")).toBeTruthy();
        // The web sources a reader sees are part of what is reviewed.
        expect(within(preview).getByRole("link", { name: "Docs" }).getAttribute("href")).toBe("https://example.com/docs");
        expect(within(preview).getByText(USED_TOOL)).toBeTruthy();
        expect(within(preview).getByText("Tool details")).toBeTruthy();
        expect(within(preview).getByText('{"found":"«redacted»"}')).toBeTruthy();
    });

    it("shows the title and a group chat's speaker, which a reader sees too", () => {
        const base = draft();

        setup({
            draft: { ...base, messages: [{ ...base.messages[1]!, speakerName: "Ada" }], title: "Keys" },
        });

        expect(screen.getByText("Keys")).toBeTruthy();
        expect(screen.getByText("Ada")).toBeTruthy();
        expect(screen.queryByText("Assistant")).toBeNull();
    });

    it("sends the tool-details choice and the two actions up", () => {
        const handlers = setup();

        fireEvent.click(screen.getByRole("checkbox", { name: "Include tool details" }));
        expect(handlers.onIncludeToolDetailsChange).toHaveBeenCalledWith(true);

        fireEvent.click(screen.getByRole("button", { name: "Create link" }));
        expect(handlers.onCreate).toHaveBeenCalledTimes(1);

        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        expect(handlers.onCancel).toHaveBeenCalledTimes(1);
    });

    it("offers the organization audience only for a chat in the person's organization, and says why not", () => {
        const { unmount } = render(
            <SnapshotReview
                audience="anyone"
                creating={false}
                days={7}
                draft={draft()}
                includeToolDetails={false}
                onAudienceChange={vi.fn()}
                onCancel={vi.fn()}
                onCreate={vi.fn()}
                onDaysChange={vi.fn()}
                onIncludeToolDetailsChange={vi.fn()}
                organizationName="Acme"
            />,
        );

        expect(screen.getByText("Only people signed in to Acme")).toBeTruthy();
        expect(screen.getAllByRole("radio")[1]?.getAttribute("aria-disabled")).not.toBe("true");
        expect(screen.queryByText("This chat is not in an organization you belong to.")).toBeNull();
        unmount();

        setup({ draft: draft({ canUseOrganization: false }) });

        expect(screen.getByText("Only people signed in to my organization")).toBeTruthy();
        expect(screen.getAllByRole("radio")[1]?.getAttribute("aria-disabled")).toBe("true");
        expect(screen.getByText("This chat is not in an organization you belong to.")).toBeTruthy();
    });

    it("cannot be sent twice while the link is being made", () => {
        setup({ creating: true });

        expect(screen.getByRole("button", { name: "Create link" }).hasAttribute("disabled")).toBe(true);
        expect(screen.getByRole("button", { name: "Cancel" }).hasAttribute("disabled")).toBe(true);
    });
});
