/**
 * `<ChangePasswordCard>`: a valid form changes the password, a bad one says why at its field, and an account without a
 * password asks for a link to set one.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

const SESSION = { session: { id: "session_1" }, user: { email: "ada@acme.test", id: "user_1" } };

const harness = vi.hoisted(() => {
    return {
        changePassword: vi.fn(),
        requestPasswordReset: vi.fn(),
        toast: vi.fn(),
    };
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
            return {
                authClient: {
                    changePassword: harness.changePassword,
                    getSession: async () => SESSION,
                    requestPasswordReset: harness.requestPasswordReset,
                },
                basePath: "/auth",
                baseURL: "https://app.test",
                credentials: { confirmPassword: true },
                toast: harness.toast,
                viewPaths: { RESET_PASSWORD: "reset-password" },
            };
        },
    };
});

vi.mock("@/features/auth/hooks/use-credential-change-block", () => {
    return {
        default: () => {
            return { blocked: false, reason: undefined };
        },
    };
});

const { default: ChangePasswordCard } = await import("./change-password-card");

const CURRENT = "the old one";
const NEXT = "a longer new one";

const mount = (providerId: string) => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    queryClient.setQueryData(["session"], SESSION);
    queryClient.setQueryData(["list-sessions"], [{ id: "session_1" }, { id: "session_2" }]);

    render(
        <QueryClientProvider client={queryClient}>
            <ChangePasswordCard accounts={[{ providerId }]} skipHook />
        </QueryClientProvider>,
    );

    return queryClient;
};

const fill = async (values: { confirm: string; next: string }) => {
    const user = userEvent.setup();

    await user.type(screen.getByLabelText("Current Password"), CURRENT);
    await user.type(screen.getByLabelText("New Password"), values.next);
    await user.type(screen.getByLabelText("Confirm Password"), values.confirm);
    await user.click(screen.getByRole("button", { name: "Save" }));
};

afterEach(() => {
    vi.clearAllMocks();
});

describe("ChangePasswordCard", () => {
    it("changes the password, says so, empties the fields and drops the list of sessions it ended", async () => {
        harness.changePassword.mockResolvedValue({});
        const queryClient = mount("credential");

        await fill({ confirm: NEXT, next: NEXT });

        await waitFor(() => {
            expect(harness.toast).toHaveBeenCalledWith({ message: "Password changed successfully", variant: "success" });
        });
        expect(harness.changePassword).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ currentPassword: CURRENT, newPassword: NEXT, revokeOtherSessions: true }),
        );
        expect(screen.getByLabelText("Current Password")).toHaveProperty("value", "");
        expect(queryClient.getQueryState(["list-sessions"])?.isInvalidated).toBe(true);
    });

    it.each([
        { confirm: "something else", next: NEXT, reason: "Passwords do not match" },
        { confirm: "short", next: "short", reason: "Password is too short" },
    ])("does not send a bad new password and says why: $reason", async ({ confirm, next, reason }) => {
        mount("credential");

        await fill({ confirm, next });

        expect(await screen.findByText(reason)).toBeTruthy();
        expect(harness.changePassword).not.toHaveBeenCalled();
    });

    it("mails the link to set a password to an account that has none", async () => {
        harness.requestPasswordReset.mockResolvedValue({});
        const user = userEvent.setup();

        mount("google");
        await user.click(screen.getByRole("button", { name: "Set Password" }));

        await waitFor(() => {
            expect(harness.toast).toHaveBeenCalledWith({ message: "Password reset email sent", variant: "success" });
        });
        expect(harness.requestPasswordReset).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ email: "ada@acme.test", redirectTo: "https://app.test/auth/reset-password" }),
        );
    });
});
