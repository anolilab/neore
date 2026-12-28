/**
 * `<ProviderButton>`: the callback it sends travels through the provider and back, so a snapshot link (or a page naming one) as the
 * destination is sent as `/`.
 */

import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => {
    return {
        search: {} as Record<string, unknown>,
        signInSocial: vi.fn(),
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

vi.mock("@/features/auth/hooks/use-social-signin-tracking", () => {
    return {
        default: () => {
            return { trackSocialSignIn: vi.fn() };
        },
    };
});

vi.mock("@/features/auth/lib/auth-ui-provider", () => {
    return {
        useAuth: () => {
            return {
                authClient: { signIn: { social: harness.signInSocial } },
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

const { default: ProviderButton } = await import("./provider-button");

const click = async () => {
    render(
        <ProviderButton isSubmitting={false} provider={{ name: "GitHub", provider: "github" } as never} setIsSubmitting={vi.fn()} socialLayout="vertical" />,
    );
    await userEvent.setup().click(screen.getByRole("button", { name: "Continue with GitHub" }));

    await waitFor(() => {
        expect(harness.signInSocial).toHaveBeenCalledTimes(1);
    });

    return (harness.signInSocial.mock.calls[0]?.[0] as { callbackURL: string }).callbackURL;
};

beforeEach(() => {
    harness.search = {};
    harness.signInSocial.mockResolvedValue({});
});

afterEach(() => {
    vi.clearAllMocks();
});

describe("ProviderButton", () => {
    it.each([
        ["a snapshot link", "/snapshot/abc123"],
        ["a snapshot link under a locale prefix", "/de/snapshot/abc123"],
        ["a sign-in address that returns to a snapshot link", `/auth/sign-in?redirectTo=${encodeURIComponent("/snapshot/abc123")}`],
    ])("sends / as the callback for %s", async (_name, destination) => {
        harness.search = { redirectTo: destination };

        expect(await click()).toBe("https://app.test/");
    });

    it("keeps an ordinary destination in the callback", async () => {
        harness.search = { redirectTo: "/chat/thread-1" };

        expect(await click()).toBe("https://app.test/chat/thread-1");
    });
});
