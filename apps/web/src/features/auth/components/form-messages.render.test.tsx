/**
 * Every form of the account and organization pages: input it refuses is named at its field, in words the field points to
 * (`aria-describedby`), and nothing is sent. The message is what a screen reader says with the field.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => {
    return { request: vi.fn(), toast: vi.fn(), updateUser: vi.fn() };
});

vi.mock("@lingui/react/macro", () => {
    return {
        Trans: ({ children }: { children: unknown }) => children,
        useLingui: () => {
            return { i18n: { locale: "en" }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@tanstack/react-router", () => {
    return {
        Link: () => null,
        useLocation: () => {
            return { pathname: "/chat" };
        },
        useSearch: () => {
            return {};
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useLunoraActionOptions: () => {
            return { mutationFn: harness.request };
        },
    };
});

vi.mock("@neore/backend/api", () => {
    return { api: { auth: { api_keys: {} } } };
});

vi.mock("@/features/auth/lib/auth-ui-provider", () => {
    return {
        useAuth: () => {
            return {
                authClient: {
                    changeEmail: harness.request,
                    emailOtp: { sendVerificationOtp: harness.request },
                    organization: { delete: harness.request, update: harness.request },
                    requestPasswordReset: harness.request,
                    resetPassword: harness.request,
                    signIn: { emailOtp: harness.request, magicLink: harness.request },
                    signUp: { email: harness.request },
                    twoFactor: { disable: harness.request, enable: harness.request, verifyBackupCode: harness.request, verifyTotp: harness.request },
                },
                basePath: "/auth",
                baseURL: "https://app.test",
                credentials: { confirmPassword: true },
                mutators: { updateUser: harness.updateUser },
                navigate: vi.fn(),
                toast: harness.toast,
                twoFactor: ["totp"],
                viewPaths: {},
            };
        },
    };
});

vi.mock("@/features/auth/hooks/session-user-management", () => {
    return {
        useSession: () => {
            return { data: { user: { email: "ada@acme.test", emailVerified: true } }, isPending: false };
        },
    };
});

vi.mock("@/features/auth/hooks/organization-management", () => {
    return {
        useActiveOrganization: () => {
            return { data: { id: "org_1", name: "Acme", slug: "acme" } };
        },
        useHasPermission: () => {
            return { data: { success: true }, isPending: false };
        },
        useListOrganizations: () => {
            return {};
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

vi.mock("@/features/auth/hooks/use-success-transition", () => {
    return {
        default: () => {
            return { isPending: false, onSuccess: vi.fn() };
        },
    };
});

vi.mock("./organization/organization-view", () => {
    return { default: () => null };
});

const { default: ConvertAnonymousAccount } = await import("./auth/convert-anonymous-account");
const { EmailOTPForm } = await import("./auth/forms/email-otp-form");
const { default: ForgotPasswordForm } = await import("./auth/forms/forgot-password-form");
const { default: MagicLinkForm } = await import("./auth/forms/magic-link-form");
const { default: RecoverAccountForm } = await import("./auth/forms/recover-account-form");
const { default: ResetPasswordForm } = await import("./auth/forms/reset-password-form");
const { default: TwoFactorForm } = await import("./auth/forms/two-factor-form");
const { default: DeleteOrganizationDialog } = await import("./organization/delete-organization-dialog");
const { default: OrganizationNameCard } = await import("./organization/organization-name-card");
const { default: OrganizationSlugCard } = await import("./organization/organization-slug-card");
const { default: UpdateFieldCard } = await import("./settings/account/update-field-card");
const { default: CreateAPIKeyDialog } = await import("./settings/api-key/create-api-key-dialog");
const { default: ChangeEmailCard } = await import("./settings/security/change-email-card");
const { default: TwoFactorPasswordDialog } = await import("./settings/two-factor/two-factor-password-dialog");

const INVALID_EMAIL = "Invalid email format or aliasing not allowed";

const mount = (form: ReactElement) => render(<QueryClientProvider client={new QueryClient()}>{form}</QueryClientProvider>);

/** What a screen reader reads after the field's name. */
const describedBy = (field: HTMLElement) =>
    (field.getAttribute("aria-describedby") ?? "")
        .split(" ")
        // eslint-disable-next-line testing-library/no-node-access -- password fields have no role to query by with a description
        .map((id) => document.querySelector(`#${CSS.escape(id)}`)?.textContent)
        .join(" ");

/** Replaces what the field holds and leaves it. */
const enter = async (field: HTMLElement, text: string) => {
    const user = userEvent.setup();

    await user.clear(field);

    if (text) {
        await user.type(field, text);
    }

    await user.tab();
};

beforeEach(() => {
    // The code boxes measure themselves and look for a password manager's badge.
    vi.stubGlobal(
        "ResizeObserver",
        class {
            disconnect = vi.fn();

            observe = vi.fn();

            unobserve = vi.fn();
        },
    );
    document.elementFromPoint = () => null;
    globalThis.history.replaceState(null, "", "/auth/reset-password?token=t1");
});

afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
});

describe("a form that refuses input", () => {
    it.each<[string, ReactElement, string, string, string]>([
        ["organization name", <OrganizationNameCard key="a" />, "Organization Name", "", "Organization name is required"],
        ["organization slug", <OrganizationSlugCard key="a" />, "Organization Slug", "No Spaces", "Organization slug is invalid"],
        ["delete organization", <DeleteOrganizationDialog key="a" open />, "Please type acme to confirm", "acm", "Slug does not match"],
        ["change email", <ChangeEmailCard key="a" />, "Email Address", "me", INVALID_EMAIL],
        ["a required profile field", <UpdateFieldCard key="a" label="Name" name="name" required value="Ada" />, "Name", "", "Name is required"],
        ["two-factor password", <TwoFactorPasswordDialog isTwoFactorEnabled={false} key="a" open />, "Password", "", "Password is required"],
        ["magic link", <MagicLinkForm key="a" />, "Email", "me", INVALID_EMAIL],
        ["forgotten password", <ForgotPasswordForm key="a" />, "Email", "me", INVALID_EMAIL],
        ["reset password", <ResetPasswordForm key="a" />, "New password", "short", "Password is too short"],
        ["backup code", <RecoverAccountForm key="a" />, "Backup Code", "abc", "Backup code is invalid"],
        ["email code", <EmailOTPForm key="a" />, "Email", "me", INVALID_EMAIL],
        ["guest account", <ConvertAnonymousAccount key="a" />, "Email", "me", INVALID_EMAIL],
        ["API key", <CreateAPIKeyDialog key="a" onSuccess={vi.fn()} open />, "Name*", "", "Name is required"],
        ["two-factor code", <TwoFactorForm key="a" />, "One-time password", "12", "One-time password is invalid"],
    ])("says why at the field: %s", async (_name, form, label, text, message) => {
        mount(form);

        const field = await screen.findByLabelText(label);

        // An emptied field has to have held something.
        await enter(field, text || "x");

        if (!text) {
            await enter(field, "");
        }

        await waitFor(() => {
            expect(describedBy(field)).toContain(message);
        });
        expect(field.getAttribute("aria-invalid")).toBe("true");

        await userEvent.setup().type(field, "{Enter}");
        expect(harness.request).not.toHaveBeenCalled();
        expect(harness.updateUser).not.toHaveBeenCalled();
    });

    it("says why at the code of an email sign-in", async () => {
        harness.request.mockResolvedValue({});
        const user = userEvent.setup();

        mount(<EmailOTPForm />);
        await user.type(screen.getByLabelText("Email"), "ada@acme.test{Enter}");

        const code = await screen.findByLabelText("Verification Code");

        await user.type(code, "12");
        await waitFor(() => {
            expect(describedBy(code)).toContain("Verification code is invalid");
        });
    });

    it("names a new password that was repeated differently", async () => {
        mount(<ResetPasswordForm />);
        await enter(screen.getByLabelText("New password"), "a longer new one");

        const confirm = screen.getByLabelText("Confirm password");

        await enter(confirm, "something else");
        await waitFor(() => {
            expect(describedBy(confirm)).toContain("Passwords do not match");
        });
    });

    it("says that a profile field failed its own check, and takes a better value after it", async () => {
        const user = userEvent.setup();

        harness.updateUser.mockResolvedValue(undefined);
        mount(<UpdateFieldCard label="Handle" name="handle" validate={(value) => value !== "taken"} value="ada" />);

        const field = screen.getByLabelText("Handle");

        await enter(field, "taken");
        await user.click(screen.getByRole("button", { name: "Save" }));
        await waitFor(() => {
            expect(describedBy(field)).toContain("Handle is invalid");
        });
        expect(harness.updateUser).not.toHaveBeenCalled();

        // Leaving the field with the refused value in it changes nothing.
        await user.click(field);
        await user.tab();
        expect(describedBy(field)).toContain("Handle is invalid");

        await enter(field, "grace");
        await user.click(screen.getByRole("button", { name: "Save" }));
        await waitFor(() => {
            expect(harness.updateUser).toHaveBeenCalledExactlyOnceWith({ handle: "grace" });
        });
    });
});

describe("ConvertAnonymousAccount", () => {
    it("takes a password with a space at its end, sent as it was typed", async () => {
        harness.request.mockResolvedValue({});
        const user = userEvent.setup();
        const spaced = `${"x".repeat(12)} `;

        mount(<ConvertAnonymousAccount />);
        await user.type(screen.getByLabelText("Email"), "ada@acme.test");
        await user.type(screen.getByLabelText("Password"), spaced);
        await user.type(screen.getByLabelText("Confirm Password"), spaced);
        await user.keyboard("{Enter}");

        await waitFor(() => {
            expect(harness.request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ password: spaced }));
        });
    });
});

describe("RecoverAccountForm", () => {
    it("sends a backup code as it was handed out, whole", async () => {
        harness.request.mockResolvedValue({});
        const user = userEvent.setup();
        const code = "aB3dE-fG7hJ";

        mount(<RecoverAccountForm />);
        await user.click(screen.getByLabelText("Backup Code"));
        await user.paste(` ${code} `);
        await user.click(screen.getByRole("button", { name: "Recover account" }));

        await waitFor(() => {
            expect(harness.request).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ code }));
        });
    });

    it("does not count the spaces around a code, and sends none that is only spaces", async () => {
        const user = userEvent.setup();

        mount(<RecoverAccountForm />);

        const field = screen.getByLabelText("Backup Code");

        await user.type(field, " abc  {Enter}");
        expect(describedBy(field)).toContain("Backup code is invalid");
        await user.clear(field);
        await user.type(field, "      {Enter}");
        expect(describedBy(field)).toContain("Backup code is required");
        expect(harness.request).not.toHaveBeenCalled();
    });

    it("keeps the code that was typed when it could not be sent", async () => {
        harness.request.mockRejectedValue(new Error("offline"));
        const user = userEvent.setup();

        mount(<RecoverAccountForm />);

        const field = screen.getByLabelText<HTMLInputElement>("Backup Code");

        await user.type(field, "aB3dE-fG7hJ{Enter}");
        await waitFor(() => {
            expect(harness.toast).toHaveBeenCalledOnce();
        });
        expect(field.value).toBe("aB3dE-fG7hJ");
    });
});
