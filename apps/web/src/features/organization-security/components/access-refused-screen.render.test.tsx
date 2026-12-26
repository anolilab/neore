import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import AccessRefusedScreen from "./access-refused-screen";

const state = vi.hoisted(() => {
    return {
        enable: vi.fn(),
        fetch: vi.fn(),
        leave: vi.fn(),
        navigate: vi.fn(),
        standing: { current: undefined as unknown },
        verifyBackupCode: vi.fn(),
        verifyTotp: vi.fn(),
    };
});

vi.mock("@lingui/core/macro", () => {
    return { msg: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
});
vi.mock("@lingui/react/macro", () => {
    return {
        Trans: ({ children }: { children: ReactNode }) => children,
        useLingui: () => {
            return { i18n: { _: (text: string) => text }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@/components/plain-page", () => {
    return {
        PlainMessage: ({ action, children, title }: { action?: ReactNode; children: ReactNode; title: ReactNode }) => (
            <div>
                <h1>{title}</h1>
                {children}
                {action}
            </div>
        ),
        PlainPage: ({ action, children }: { action?: ReactNode; children: ReactNode }) => (
            <main>
                {action}
                {children}
            </main>
        ),
    };
});
vi.mock("@/features/auth/lib/auth-ui-provider", () => {
    return {
        useAuth: () => {
            return {
                authClient: {
                    $fetch: state.fetch,
                    organization: { leave: state.leave },
                    twoFactor: { enable: state.enable, verifyBackupCode: state.verifyBackupCode, verifyTotp: state.verifyTotp },
                },
                basePath: "/auth",
                navigate: state.navigate,
                viewPaths: { SIGN_OUT: "sign-out" },
            };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                organization_security: {
                    functions: {
                        getMySignInStanding: {
                            queryOptions: () => {
                                return {
                                    queryFn: async () => {
                                        if (state.standing.current instanceof Error) {
                                            throw state.standing.current;
                                        }

                                        return state.standing.current;
                                    },
                                    queryKey: ["standing"],
                                };
                            },
                        },
                    },
                },
            };
        },
    };
});

const refused = (reason: string, fields: object = {}) => {
    return {
        email: "ada@example.com",
        hasPassword: true,
        refusals: [{ organizationId: "org-1", organizationName: "Acme", reason }],
        twoFactorEnabled: reason === "two_factor",
        ...fields,
    };
};

const reload = vi.fn();

const renderScreen = () =>
    render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <AccessRefusedScreen />
        </QueryClientProvider>,
    );

describe("the screen of a refused sign-in", () => {
    beforeEach(() => {
        vi.resetAllMocks();
        // The code field asks where its slots are drawn, which jsdom cannot say.
        document.elementFromPoint = () => null;
        vi.stubGlobal("location", { ...globalThis.location, reload });
    });

    it("takes a code and starts the app again", async () => {
        const user = userEvent.setup();

        state.standing.current = refused("two_factor");
        state.verifyTotp.mockResolvedValue({});
        renderScreen();

        await user.type(await screen.findByLabelText("Code from your authenticator app"), "123456");
        await user.click(screen.getByRole("button", { name: "Confirm code" }));

        await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
        expect(state.verifyTotp).toHaveBeenCalledWith({ code: "123456", fetchOptions: { throw: true } });
        expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Confirm it's you");
    });

    it("says why a code was refused, and takes a backup code instead", async () => {
        const user = userEvent.setup();

        state.standing.current = refused("two_factor");
        state.verifyTotp.mockRejectedValue({ error: { code: "ACCOUNT_TEMPORARILY_LOCKED" } });
        state.verifyBackupCode.mockResolvedValue({});
        renderScreen();

        await user.type(await screen.findByLabelText("Code from your authenticator app"), "000000");
        await user.click(screen.getByRole("button", { name: "Confirm code" }));
        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toBe("Too many wrong codes. Try again in 15 minutes.");
        expect(reload).not.toHaveBeenCalled();

        await user.click(screen.getByRole("button", { name: "Use a backup code" }));
        await user.type(screen.getByLabelText("Backup code"), "abc-def");
        await user.click(screen.getByRole("button", { name: "Confirm code" }));
        await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    });

    it("sets an authenticator app up, with the password only for an account that has one", async () => {
        const user = userEvent.setup();

        state.standing.current = refused("two_factor_setup", { hasPassword: false });
        state.enable.mockResolvedValue({ backupCodes: ["aaaa-1111"], method: "totp", totpURI: "otpauth://totp/Neore:ada?secret=ABC234&issuer=Neore" });
        state.verifyTotp.mockResolvedValue({});
        renderScreen();

        await user.click(await screen.findByRole("button", { name: "Set up two-factor" }));

        expect(screen.queryByLabelText("Your password")).toBeNull();
        expect(state.enable).toHaveBeenCalledWith({ fetchOptions: { throw: true }, password: undefined });
        await screen.findByText("aaaa-1111");
        expect(screen.getByText("ABC234")).toBeDefined();

        await user.type(screen.getByLabelText("Code from your authenticator app"), "123456");
        await user.click(screen.getByRole("button", { name: "Confirm code" }));
        await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    });

    it("sends a person to the organization's own provider, and says why it could not", async () => {
        const user = userEvent.setup();

        state.standing.current = {
            ...refused("sso"),
            refusals: [{ organizationId: "org-1", organizationName: "Acme", providerId: "org-sso-org-1", reason: "sso" }],
        };
        state.fetch.mockRejectedValueOnce({ error: { code: "SSO_NOT_AVAILABLE" } }).mockResolvedValueOnce({});
        vi.stubGlobal("location", { hash: "", pathname: "/chat", reload, search: "?settings=true" });
        renderScreen();

        await user.click(await screen.findByRole("button", { name: "Continue to sign-in" }));

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toBe("There is no single sign-on for this address.");
        await user.click(screen.getByRole("button", { name: "Continue to sign-in" }));
        await waitFor(() => expect(state.fetch).toHaveBeenCalledTimes(2));
        expect(state.fetch).toHaveBeenLastCalledWith("/sign-in/sso", {
            body: { callbackURL: "/chat?settings=true", errorCallbackURL: "/auth/sso?redirectTo=%2Fchat%3Fsettings%3Dtrue", providerId: "org-sso-org-1" },
            method: "POST",
            throw: true,
        });
        expect(screen.queryByLabelText("Code from your authenticator app")).toBeNull();
    });

    it("tells a person whose company closed the account so, with nothing but the way out", async () => {
        const user = userEvent.setup();

        state.standing.current = refused("closed", { twoFactorEnabled: true });
        renderScreen();

        await screen.findByText("Acme has closed this account");
        expect(screen.getAllByRole("button").map((button) => button.textContent)).toStrictEqual(["Sign out"]);
        await user.click(screen.getByRole("button", { name: "Sign out" }));
        expect(state.navigate).toHaveBeenCalledWith("/auth/sign-out");
    });

    it("signs a person whose sign-in is too old out, and back to their page", async () => {
        const user = userEvent.setup();

        vi.stubGlobal("location", { hash: "", pathname: "/chat/t1", reload, search: "" });
        state.standing.current = refused("session_expired");
        renderScreen();

        await user.click(await screen.findByRole("button", { name: "Sign in again" }));
        expect(state.navigate).toHaveBeenCalledWith("/auth/sign-out?redirectTo=%2Fchat%2Ft1");
    });

    it("tells a person outside the network where they are, with no code to enter", async () => {
        const user = userEvent.setup();

        state.standing.current = refused("ip_address", { address: "198.51.100.24", twoFactorEnabled: false });
        renderScreen();

        await screen.findByText("you are at 198.51.100.24", { exact: false });
        expect(screen.getAllByRole("button").map((button) => button.textContent)).toStrictEqual(["Sign out", "Try again"]);
        await user.click(screen.getByRole("button", { name: "Try again" }));
        expect(reload).toHaveBeenCalledTimes(1);
    });

    it("lets a member leave from outside the network with a code", async () => {
        const user = userEvent.setup();

        state.standing.current = refused("ip_address", { address: null, twoFactorEnabled: true });
        state.leave.mockRejectedValueOnce({ error: { code: "SECOND_FACTOR_REQUIRED" } }).mockResolvedValueOnce({});
        state.verifyTotp.mockResolvedValue({});
        renderScreen();

        await user.click(await screen.findByRole("button", { name: "Leave organization" }));
        await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Leave organization" }));
        await user.type(await screen.findByLabelText("Code from your authenticator app"), "123456");
        await user.click(screen.getByRole("button", { name: "Confirm code" }));

        await waitFor(() => expect(state.leave).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    });

    it("lets an owner in from outside with a code", async () => {
        const user = userEvent.setup();
        const refusal = { acceptsSecondFactor: true, organizationId: "org-1", organizationName: "Acme", reason: "ip_address" };

        state.standing.current = refused("ip_address", { address: null, refusals: [refusal], twoFactorEnabled: true });
        state.verifyTotp.mockResolvedValue({});
        renderScreen();

        await user.type(await screen.findByLabelText("Code from your authenticator app"), "123456");
        await user.click(screen.getByRole("button", { name: "Confirm code" }));
        await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    });

    it("lets an owner use a code instead, for when the provider is down", async () => {
        const user = userEvent.setup();
        const refusal = { acceptsSecondFactor: true, organizationId: "org-1", organizationName: "Acme", providerId: "org-sso-org-1", reason: "sso" };

        state.standing.current = refused("sso", { refusals: [refusal], twoFactorEnabled: true });
        state.verifyTotp.mockResolvedValue({});
        renderScreen();

        await screen.findByRole("button", { name: "Continue to sign-in" });
        await user.type(screen.getByLabelText("Code from your authenticator app"), "123456");
        await user.click(screen.getByRole("button", { name: "Confirm code" }));
        await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
    });

    it("lets the person leave the organization, after asking, or sign out", async () => {
        const user = userEvent.setup();

        state.standing.current = refused("two_factor_setup");
        state.leave.mockResolvedValue({});
        renderScreen();

        await user.click(await screen.findByRole("button", { name: "Sign out" }));
        expect(state.navigate).toHaveBeenCalledWith("/auth/sign-out");

        await user.click(screen.getByRole("button", { name: "Leave organization" }));
        expect(state.leave).not.toHaveBeenCalled();
        const buttons = await screen.findAllByRole("button", { name: "Leave organization" });

        // While the dialog is open its own button is the last one, or the only one, that can be reached.
        await user.click(buttons.at(-1)!);

        await waitFor(() => expect(state.leave).toHaveBeenCalledWith({ fetchOptions: { throw: true }, organizationId: "org-1" }));
    });

    it("lets a person whose sign-in was accepted meanwhile go on, and one it cannot check try again", async () => {
        state.standing.current = refused("two_factor", { refusals: [] });

        const { unmount } = renderScreen();

        await screen.findByRole("button", { name: "Continue" });
        unmount();

        state.standing.current = new Error("503");
        renderScreen();
        expect(await screen.findByRole("button", { name: "Try again" })).toBeDefined();
    });
});
