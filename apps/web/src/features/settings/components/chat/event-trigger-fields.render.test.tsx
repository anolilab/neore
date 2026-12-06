import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import EventTriggerFields, { EMPTY_EVENT } from "./event-trigger-fields";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray) => {
            return { id: strings.join("") };
        },
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { id: string }) => descriptor.id, locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

// What the connected-accounts query answers: data, or a failure with nothing cached.
const catalog = vi.hoisted(() => {
    return { data: undefined as unknown, isError: false, refetch: vi.fn() };
});

vi.mock("@tanstack/react-query", () => {
    return {
        skipToken: Symbol("skipToken"),
        useQuery: () => catalog,
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    const options = {
        queryOptions: () => {
            return {};
        },
    };

    return {
        useCRPC: () => {
            return { chat: { functions: { searchThreads: options } }, connectors: { user_connectors: { listConnectorCatalog: options } } };
        },
    };
});

const MAIL = { ...EMPTY_EVENT, kind: "connector" as const };

describe("the Gmail account of a mail trigger", () => {
    beforeEach(() => {
        catalog.data = undefined;
        catalog.isError = false;
        catalog.refetch.mockClear();
        vi.stubGlobal(
            "ResizeObserver",
            class {
                disconnect = vi.fn();

                observe = vi.fn();

                unobserve = vi.fn();
            },
        );
    });

    it("says the accounts could not be loaded, with a retry, instead of asking to connect Gmail", () => {
        catalog.isError = true;

        render(<EventTriggerFields event={MAIL} onChange={vi.fn()} />);

        expect(screen.getByRole("alert").textContent).toContain("could not be loaded");
        expect(screen.queryByText("Connect Gmail in Connectors first")).toBeNull();

        fireEvent.click(screen.getByRole("button", { name: "Retry" }));

        expect(catalog.refetch).toHaveBeenCalledTimes(1);
    });

    it("says the accounts are loading until the query has answered, not that Gmail is missing", () => {
        render(<EventTriggerFields event={MAIL} onChange={vi.fn()} />);

        expect(screen.getByText("Loading accounts…")).toBeTruthy();
        expect(screen.queryByText("Connect Gmail in Connectors first")).toBeNull();
        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("calls a saved account that is no longer connected what it is, once the accounts have loaded, and not before", () => {
        const saved = { ...MAIL, connectionId: "gone-1" };

        render(<EventTriggerFields event={saved} onChange={vi.fn()} />);

        // Not loaded yet: it only says the account is the selected one.
        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.getAllByText("Selected account").length).toBeGreaterThan(0);

        catalog.data = [];
        render(<EventTriggerFields event={saved} onChange={vi.fn()} />);

        expect(screen.getByRole("alert").textContent).toContain("not connected any more");
        expect(screen.getAllByText("Disconnected account").length).toBeGreaterThan(0);
    });

    it("asks to connect Gmail only after the accounts came back with none", () => {
        catalog.data = [];

        render(<EventTriggerFields event={MAIL} onChange={vi.fn()} />);

        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.getByText("Connect Gmail in Connectors first")).toBeTruthy();
    });
});
