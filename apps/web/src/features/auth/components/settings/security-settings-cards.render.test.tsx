/** `<SecuritySettingsCards>`: a guest has no address of their own, so the password card, which would mail one, is not offered. */
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => {
    return { isAnonymous: false };
});

vi.mock("@/features/auth/lib/auth-ui-provider", () => {
    return {
        useAuth: () => {
            return {
                credentials: {},
                hooks: {
                    useListAccounts: () => {
                        return { data: [], isPending: false };
                    },
                },
            };
        },
    };
});

vi.mock("@/features/auth/hooks/use-is-anonymous", () => {
    return {
        default: () => {
            return { isAnonymous: harness.isAnonymous };
        },
    };
});

vi.mock("@/features/auth/hooks/use-sign-in-methods", () => {
    return {
        default: () => {
            return { passkey: false, socialProviders: [] };
        },
    };
});

vi.mock("./security/change-password-card", () => {
    return { default: () => <p>password card</p> };
});

vi.mock("./security/sessions-card", () => {
    return { default: () => <p>sessions card</p> };
});

const { default: SecuritySettingsCards } = await import("./security-settings-cards");

describe("SecuritySettingsCards", () => {
    it.each([
        { cards: 1, isAnonymous: false },
        { cards: 0, isAnonymous: true },
    ])("shows $cards password cards when the account is a guest: $isAnonymous", ({ cards, isAnonymous }) => {
        harness.isAnonymous = isAnonymous;
        render(<SecuritySettingsCards />);

        expect(screen.queryAllByText("password card")).toHaveLength(cards);
        expect(screen.getByText("sessions card")).toBeTruthy();
    });
});
