import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import OnboardingDialog from "./onboarding-dialog";

const { readSettings } = vi.hoisted(() => {
    return { readSettings: vi.fn<() => Promise<{ onboardingCompleted?: boolean } | null>>() };
});

vi.mock("@lingui/react/macro", () => {
    const t = (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { t };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                auth: {
                    functions: {
                        getUserSettings: {
                            queryOptions: () => {
                                return { queryFn: readSettings, queryKey: ["settings"] };
                            },
                        },
                        updateUserSettings: {
                            mutationOptions: () => {
                                return {};
                            },
                        },
                    },
                },
            };
        },
    };
});

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: "user-1", isAnonymous: false } }, error: null };
        },
    };
});

vi.mock("@/features/code/hooks/use-code-mode-enabled", () => {
    return { useCodeModeEnabled: () => false };
});

vi.mock("@/features/code/components/git-host-step", () => {
    return { default: () => null };
});

vi.mock("./setup-checklist", () => {
    return { default: () => null };
});

vi.mock("../hooks/use-onboarding-plugins", () => {
    return { default: () => [] };
});

const show = () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
        <QueryClientProvider client={client}>
            <OnboardingDialog />
        </QueryClientProvider>,
    );

    return client;
};

const tour = () => screen.findByRole("region", { name: "Onboarding wizard" });

describe(OnboardingDialog, () => {
    beforeEach(() => {
        localStorage.clear();
        readSettings.mockReset();
    });

    it("stays away from a returning person, before their settings arrive and after", async () => {
        let answer: (settings: { onboardingCompleted: boolean }) => void = () => {};

        readSettings.mockReturnValue(
            // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
            new Promise((resolve) => {
                answer = resolve;
            }),
        );

        const client = show();

        // The tour starts a moment after it mounts.
        await act(async () => await vi.dynamicImportSettled());
        expect(screen.queryByRole("dialog")).toBeNull();

        act(() => answer({ onboardingCompleted: true }));
        await vi.waitFor(() => expect(client.getQueryState(["settings"])?.status).toBe("success"));

        expect(screen.queryByRole("dialog")).toBeNull();
    });

    it("opens for a new account, which has no settings yet", async () => {
        readSettings.mockResolvedValue(null);
        show();

        expect(await tour()).toBeInstanceOf(HTMLElement);
    });

    it("opens for a new account once a failed read of its settings succeeds", async () => {
        readSettings.mockRejectedValueOnce(new Error("offline")).mockResolvedValue(null);

        const client = show();

        await vi.waitFor(() => expect(client.getQueryState(["settings"])?.status).toBe("error"));
        await act(async () => await vi.dynamicImportSettled());
        expect(screen.queryByRole("dialog")).toBeNull();

        await act(async () => await client.refetchQueries({ queryKey: ["settings"] }));

        expect(await tour()).toBeInstanceOf(HTMLElement);
    });
});
