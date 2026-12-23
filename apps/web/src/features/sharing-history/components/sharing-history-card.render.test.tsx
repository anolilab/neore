/** `<SharingHistoryCard>`: the organization's history is offered to its owner alone, and nothing is read before the person is known. */
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import SharingHistoryCard from "./sharing-history-card";

const state = vi.hoisted(() => {
    return { role: "owner", scopes: [] as string[], sessionPending: false };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@/features/auth/lib/auth-ui-provider", () => {
    return {
        useAuth: () => {
            return { authClient: {} };
        },
    };
});

vi.mock("@/features/auth/hooks/organization-management", () => {
    return {
        useActiveOrganization: () => {
            return { data: { members: [{ role: state.role, user: { email: "a@example.com", name: "Alice" }, userId: "u1" }] }, isPending: false };
        },
    };
});

vi.mock("@/features/auth/hooks/session-user-management", () => {
    return {
        useSession: () => {
            return { data: state.sessionPending ? undefined : { user: { id: "u1" } }, isPending: state.sessionPending };
        },
    };
});

vi.mock("@/components/settings/settings-card", () => {
    return { default: ({ children }: { children: React.ReactNode }) => <div>{children}</div> };
});

vi.mock("./history-filters", () => {
    return { default: () => null };
});

vi.mock("./history-list", () => {
    return {
        default: ({ scope }: { scope: { view: string } }) => {
            state.scopes.push(scope.view);

            return <p>{scope.view}</p>;
        },
    };
});

describe("the sharing history card", () => {
    beforeEach(() => {
        state.role = "owner";
        state.scopes = [];
        state.sessionPending = false;
    });

    it("opens on the organization's history for its owner, with their own beside it", () => {
        render(<SharingHistoryCard />);

        expect(screen.getByRole("tab", { name: "Organization" })).toBeTruthy();
        expect(screen.getByRole("tab", { name: "Yours" })).toBeTruthy();
        expect(screen.getByText("organization")).toBeTruthy();
    });

    it("shows anyone else only their own", () => {
        state.role = "admin";
        render(<SharingHistoryCard />);

        expect(screen.queryByRole("tab")).toBeNull();
        expect(new Set(state.scopes)).toStrictEqual(new Set(["mine"]));
    });

    it("reads nothing while the person is not known", () => {
        state.sessionPending = true;
        render(<SharingHistoryCard />);

        expect(state.scopes).toStrictEqual([]);
    });
});
