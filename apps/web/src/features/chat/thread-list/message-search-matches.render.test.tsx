import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { i18n: { locale: "en" }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@tanstack/react-router", () => {
    return {
        useRouter: () => {
            return { navigate: vi.fn() };
        },
    };
});

vi.mock("@/features/chat/thread/message-list", () => {
    return { scrollToMessage: vi.fn() };
});

vi.mock("./contexts/search-query-context", () => {
    return { useShownSearchQuery: () => "total" };
});

const { default: MessageSearchMatches } = await import("./message-search-matches");

const QUOTE = "> `src/lib/a.ts`, lines 12-13, as viewed at 14:32:\n> const total = 1;\n> const rows = 2;\n\nwhy two rows?";

describe("the matching messages under a search result", () => {
    it("keeps the match of a prompt that quotes lines of a file out of analytics capture, and leaves the others as they were", () => {
        render(
            <MessageSearchMatches
                matches={[
                    { _id: "m1", order: 1, stepOrder: 0, text: "the total is wrong" },
                    { _id: "m2", order: 2, stepOrder: 0, text: QUOTE },
                ]}
                threadId="thread-1"
            />,
        );

        const [plain, quoted] = screen.getAllByRole("button");

        expect(plain?.className).not.toContain("ph-no-capture");
        expect(quoted?.className).toContain("ph-no-capture");
    });
});
