/** `<HistoryList>`: an empty history, older pages on request, an erased account, and a title only where the server sent one. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import HistoryList from "./history-list";

const calls = vi.hoisted(() => {
    return { query: vi.fn() };
});

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray, ...values: unknown[]) => {
            return { message: String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { message: string }) => descriptor.message, locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthActiveOrganization: () => {
            return { data: null };
        },
        useAuthSession: () => {
            return { data: { user: { id: "user-alice" } } };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useLunora: () => {
            return { query: calls.query };
        },
    };
});

const event = (fields: Record<string, unknown>) => {
    return { actor: { type: "you" }, at: 1_900_000_000_000, id: "e1", itemId: "t1", itemKind: "thread", kind: "thread.made_public", ...fields };
};

const show = () =>
    render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <HistoryList scope={{ view: "mine" }} />
        </QueryClientProvider>,
    );

describe("the history list", () => {
    beforeEach(() => {
        calls.query.mockReset();
    });

    it("says so when there is nothing", async () => {
        calls.query.mockResolvedValue({ continueCursor: null, page: [] });
        show();

        expect(await screen.findByText("No sharing events.")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Show older events" })).toBeNull();
    });

    it("reads the next page with the cursor it was given, and names an erased account as deleted", async () => {
        calls.query
            .mockResolvedValueOnce({ continueCursor: "cursor-1", page: [event({ itemTitle: "Plan" })] })
            .mockResolvedValueOnce({ continueCursor: null, page: [event({ actor: { type: "deleted" }, id: "e2", kind: "thread.access_removed" })] });
        show();

        expect(await screen.findByText("Chat: Plan")).toBeTruthy();
        fireEvent.click(screen.getByRole("button", { name: "Show older events" }));

        expect(await screen.findByText("By a deleted account")).toBeTruthy();
        expect(screen.getByText("A chat")).toBeTruthy();
        expect(calls.query).toHaveBeenLastCalledWith(expect.anything(), { cursor: "cursor-1", view: "mine" });
        expect(screen.queryByRole("button", { name: "Show older events" })).toBeNull();
    });

    it("offers another try when the read fails", async () => {
        calls.query.mockRejectedValueOnce(new Error("down")).mockResolvedValueOnce({ continueCursor: null, page: [] });
        show();

        fireEvent.click(await screen.findByRole("button", { name: "Try again" }));

        expect(await screen.findByText("No sharing events.")).toBeTruthy();
    });
});
