import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import SsoSignIn from "./sso-sign-in";

const PLAN_WORDS = /Team|plan|pay|upgrade/iu;

const state = vi.hoisted(() => {
    return { fetch: vi.fn(), search: { current: {} as Record<string, string> } };
});

vi.mock("@lingui/core/macro", () => {
    return { msg: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
});
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { i18n: { _: (text: string) => text }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@tanstack/react-router", () => {
    return { Link: ({ children }: { children: ReactNode }) => <a href="/auth/sign-in">{children}</a>, useSearch: () => state.search.current };
});
vi.mock("@/features/auth/lib/auth-ui-provider", () => {
    return {
        useAuth: () => {
            return {
                authClient: { $fetch: state.fetch },
                basePath: "/auth",
                baseURL: "",
                persistClient: false,
                redirectTo: "/",
                viewPaths: { CALLBACK: "callback" },
            };
        },
    };
});

describe("signing in with a company", () => {
    beforeEach(() => {
        vi.resetAllMocks();
        state.search.current = {};
    });

    it("looks the provider up by address, and comes back to where the person was going", async () => {
        const user = userEvent.setup();

        state.search.current = { redirectTo: "/chat/t1" };
        state.fetch.mockResolvedValue({ redirect: true, url: "https://idp.test" });
        render(<SsoSignIn />);

        await user.type(screen.getByLabelText("Work email"), "ada@acme.com");
        await user.click(screen.getByRole("button", { name: "Continue" }));

        await waitFor(() =>
            expect(state.fetch).toHaveBeenCalledWith("/sign-in/sso", {
                body: { callbackURL: "/chat/t1", email: "ada@acme.com", errorCallbackURL: "/auth/sso?redirectTo=%2Fchat%2Ft1" },
                method: "POST",
                throw: true,
            }),
        );
    });

    it("can be used again after Back brings the page from the provider's", async () => {
        const user = userEvent.setup();

        state.fetch.mockResolvedValue({});
        render(<SsoSignIn />);
        await user.type(screen.getByLabelText("Work email"), "ada@acme.com");
        await user.click(screen.getByRole("button", { name: "Continue" }));
        await waitFor(() => expect(screen.queryByRole("button", { name: "Continue" })).toBeNull());

        act(() => {
            globalThis.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
        });
        expect(screen.getByRole<HTMLButtonElement>("button", { name: "Continue" }).disabled).toBe(false);
    });

    it("says that an address has none, and takes another", async () => {
        const user = userEvent.setup();

        state.fetch.mockRejectedValue({ error: { code: "SSO_NOT_AVAILABLE" } });
        render(<SsoSignIn />);
        await user.type(screen.getByLabelText("Work email"), "ada@gmail.com");
        await user.click(screen.getByRole("button", { name: "Continue" }));

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toBe("There is no single sign-on for this address.");
        expect(screen.getByRole<HTMLButtonElement>("button", { name: "Continue" }).disabled).toBe(false);
    });

    it.each([
        ["SSO_NOT_A_MEMBER", "You are not in this organization. Ask one of its owners to invite you."],
        ["Call +1 555 0100 to unlock your account", "Signing in did not work. Try again, or ask your administrator to check the connection."],
    ])("explains the refusal %s from the address, and never repeats its text", (error, text) => {
        state.search.current = { error, error_description: "Call +1 555 0100" };
        render(<SsoSignIn />);

        expect(screen.getByRole("alert").textContent).toBe(text);
        expect(document.body.textContent).not.toContain("555");
    });

    it("tells somebody the organization cannot take new people right now on a page of its own, without naming a plan", () => {
        state.search.current = { error: "TEAM_PLAN_REQUIRED" };
        render(<SsoSignIn />);

        expect(screen.getByRole("heading", { name: "You cannot join this organization right now" })).toBeDefined();
        expect(document.body.textContent).toContain(
            "Your company sign-in worked, but this organization cannot add new people at the moment. Ask an owner of the organization.",
        );
        expect(document.body.textContent).not.toMatch(PLAN_WORDS);
        expect(screen.getByRole("link", { name: "Back to sign-in" })).toBeDefined();
        expect(screen.queryByLabelText("Work email")).toBeNull();
    });
});
