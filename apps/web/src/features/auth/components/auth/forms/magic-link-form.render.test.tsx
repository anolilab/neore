/**
 * `<MagicLinkForm>`: the callback it sends is mailed, so a snapshot link (or a page naming one) as the destination is sent as `/`.
 */

import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => {
    return {
        getCaptchaHeaders: vi.fn(),
        search: {} as Record<string, unknown>,
        signInMagicLink: vi.fn(),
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

vi.mock("@tanstack/react-router", () => {
    return { useSearch: () => harness.search };
});

vi.mock("@/features/auth/lib/auth-ui-provider", () => {
    return {
        useAuth: () => {
            return {
                authClient: { signIn: { magicLink: harness.signInMagicLink } },
                basePath: "/auth",
                baseURL: "https://app.test",
                persistClient: false,
                redirectTo: "/chat",
                toast: harness.toast,
                viewPaths: { CALLBACK: "callback" },
            };
        },
    };
});

vi.mock("@/features/auth/hooks/use-captcha", () => {
    return {
        default: () => {
            return { captchaRef: { current: null }, getCaptchaHeaders: harness.getCaptchaHeaders, resetCaptcha: vi.fn() };
        },
    };
});

vi.mock("../../captcha/captcha", () => {
    return { default: () => null };
});

const { default: MagicLinkForm } = await import("./magic-link-form");

const send = async () => {
    render(<MagicLinkForm />);
    fireEvent.change(screen.getByPlaceholderText("Enter your email"), { target: { value: "ada@example.com" } });
    fireEvent.click(screen.getByRole("button", { name: "Send Magic Link" }));

    await waitFor(() => {
        expect(harness.signInMagicLink).toHaveBeenCalledTimes(1);
    });

    return (harness.signInMagicLink.mock.calls[0]?.[0] as { callbackURL: string }).callbackURL;
};

beforeEach(() => {
    harness.search = {};
    harness.getCaptchaHeaders.mockResolvedValue({});
    harness.signInMagicLink.mockResolvedValue({});
});

afterEach(() => {
    vi.clearAllMocks();
});

describe("MagicLinkForm", () => {
    it.each([
        ["a snapshot link", "/snapshot/abc123"],
        ["a snapshot link behind a doubled slash", "//snapshot/abc123"],
        ["a sign-in address that returns to a snapshot link", `/auth/sign-in?redirectTo=${encodeURIComponent("/snapshot/abc123")}`],
    ])("sends / as the callback for %s", async (_name, destination) => {
        harness.search = { redirectTo: destination };

        expect(await send()).toBe("https://app.test/");
    });

    it("keeps an ordinary destination in the callback", async () => {
        harness.search = { redirectTo: "/chat/thread-1" };

        expect(await send()).toBe("https://app.test/chat/thread-1");
    });
});
