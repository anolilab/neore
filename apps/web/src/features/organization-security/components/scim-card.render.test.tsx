import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import ScimCard from "./scim-card";

const state = vi.hoisted(() => {
    return {
        actions: { createScimToken: vi.fn(), disconnectScim: vi.fn() } as Record<string, ReturnType<typeof vi.fn>>,
        features: { current: { scim: true } as object | undefined },
        scim: { current: null as unknown },
        showError: vi.fn(),
        verifyTotp: vi.fn(),
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { date: () => "Jan 1, 2027" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});
vi.mock("@/lib/toast", () => {
    return { showError: state.showError };
});
vi.mock("@/features/auth/lib/auth-ui-provider", () => {
    return {
        useAuth: () => {
            return { authClient: { twoFactor: { verifyTotp: state.verifyTotp } } };
        },
    };
});
vi.mock("@neore/backend/api", () => {
    return { api: { scim: { functions: { createScimToken: "createScimToken", disconnectScim: "disconnectScim" } } } };
});
vi.mock("../hooks/use-organization-security", () => {
    return {
        useOwnedOrganizationSecurity: () => {
            return { features: state.features.current, organizationId: "org-1", refresh: vi.fn(), rules: { revision: 1 } };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    const query = (key: string, read: () => unknown) => {
        return {
            queryOptions: () => {
                return { queryFn: async () => read(), queryKey: [key] };
            },
        };
    };

    return {
        useAction: (name: string) => state.actions[name],
        useCRPC: () => {
            return {
                organization_security: {
                    functions: {
                        getMySignInStanding: query("standing", () => {
                            return { twoFactorEnabled: true };
                        }),
                    },
                },
                scim: { functions: { getScim: query("scim", () => state.scim.current) } },
            };
        },
    };
});

const BASE = "https://api.neore.test/scim/v2";
const CONNECTED = { baseUrl: BASE, connection: { closed: 2, createdAt: 1, lastUsedAt: null, people: 41 } };
const RENEW = /^Make a new token/u;
const DISCONNECT = /^Disconnect/u;

const renderCard = () => {
    render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <ScimCard />
        </QueryClientProvider>,
    );
};

describe("the provisioning card", () => {
    beforeEach(() => {
        vi.resetAllMocks();
        // The code field asks where its slots are drawn, which jsdom cannot say.
        document.elementFromPoint = () => null;
        state.features.current = { scim: true };
        state.scim.current = { baseUrl: BASE, connection: null };
    });

    it("connects a directory and shows the token once, with the address to enter there", async () => {
        const user = userEvent.setup();

        state.actions.createScimToken!.mockImplementation(async () => {
            state.scim.current = CONNECTED;

            return { token: "scim_secret" };
        });
        renderCard();
        await user.click(await screen.findByRole("button", { name: "Connect a directory" }));

        await screen.findByText("scim_secret");
        expect(screen.getByText(BASE)).toBeDefined();
        expect(state.actions.createScimToken).toHaveBeenCalledWith({ organizationId: "org-1" });
        await screen.findByText("41 people listed, 2 accounts closed. Your directory has not called yet.");
    });

    it("shows a token that was made also when the connection cannot be read after it", async () => {
        const user = userEvent.setup();

        state.actions.createScimToken!.mockResolvedValue({ token: "scim_secret" });
        renderCard();
        await user.click(await screen.findByRole("button", { name: "Connect a directory" }));

        await expect(screen.findByText("scim_secret")).resolves.toBeDefined();
    });

    it("lets an owner go on with a disconnection that did not finish, without the feature", async () => {
        const user = userEvent.setup();

        state.features.current = { scim: false };
        state.scim.current = { baseUrl: BASE, connection: null, isEnding: true };
        renderCard();
        await user.click(await screen.findByRole("button", { name: "Disconnect again" }));
        await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: DISCONNECT }));
        await waitFor(() => expect(state.actions.disconnectScim).toHaveBeenCalledWith({ organizationId: "org-1" }));
        expect(screen.queryByRole("button", { name: "Connect a directory" })).toBeNull();
    });

    it("asks for a code when the sign-in is old, and goes on after it", async () => {
        const user = userEvent.setup();

        state.actions.createScimToken!.mockRejectedValueOnce({ data: { code: "FRESH_SIGN_IN_REQUIRED" } }).mockImplementation(async () => {
            state.scim.current = CONNECTED;

            return { token: "scim_secret" };
        });
        state.verifyTotp.mockResolvedValue({});
        renderCard();
        await user.click(await screen.findByRole("button", { name: "Connect a directory" }));
        await user.type(await screen.findByLabelText("Code from your authenticator app"), "123456");
        await user.click(screen.getByRole("button", { name: "Confirm code" }));

        await screen.findByText("scim_secret");
        expect(state.showError).not.toHaveBeenCalled();
    });

    it("renews the token and disconnects only after asking", async () => {
        const user = userEvent.setup();

        state.scim.current = CONNECTED;
        state.actions.createScimToken!.mockResolvedValue({ token: "scim_new" });
        renderCard();
        await user.click(await screen.findByRole("button", { name: "New token" }));
        expect(state.actions.createScimToken).not.toHaveBeenCalled();
        await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: RENEW }));
        await screen.findByText("scim_new");

        await user.click(screen.getByRole("button", { name: "Disconnect" }));
        expect(state.actions.disconnectScim).not.toHaveBeenCalled();
        await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: DISCONNECT }));
        await waitFor(() => expect(state.actions.disconnectScim).toHaveBeenCalledWith({ organizationId: "org-1" }));
    });

    it("stays in reach while a directory is connected, without the feature", async () => {
        state.features.current = { scim: false };
        state.scim.current = CONNECTED;
        renderCard();
        await expect(screen.findByRole("button", { name: "Disconnect" })).resolves.toBeDefined();
    });

    it("says when it could not be read", async () => {
        state.scim.current = undefined;
        renderCard();

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toContain("These settings could not be loaded.");
    });
});
