/* eslint-disable sonarjs/no-hardcoded-ip -- public addresses are what is judged here, and the ranges kept for examples are refused */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import AccessLimitsCard from "./access-limits-card";

const state = vi.hoisted(() => {
    return {
        openSettings: vi.fn(),
        features: { current: { accessLimits: true } },
        rules: { current: {} as Record<string, unknown> },
        setIpRanges: vi.fn(),
        setSessionLength: vi.fn(),
        showError: vi.fn(),
        standing: { current: {} as Record<string, unknown> },
    };
});

vi.mock("@lingui/core/macro", () => {
    return { plural: (value: number, { one, other }: { one: string; other: string }) => (value === 1 ? one : other).replace("#", () => String(value)) };
});
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@neore/backend/api", () => {
    return { api: { organization_security: { functions: { setIpRanges: "ranges", setSessionLength: "length" } } } };
});
vi.mock("@/components/settings/settings-link", () => {
    return { useOpenSettings: () => state.openSettings };
});
vi.mock("@/lib/toast", () => {
    return { showError: state.showError };
});
vi.mock("../hooks/use-organization-security", () => {
    return {
        useOwnedOrganizationSecurity: () => {
            return { features: state.features.current, organizationId: "org-1", refresh: vi.fn(), rules: state.rules.current };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useAction: (reference: string) => (reference === "ranges" ? state.setIpRanges : state.setSessionLength),
        useCRPC: () => {
            return {
                organization_security: {
                    functions: {
                        getMySignInStanding: {
                            queryOptions: () => {
                                return { queryFn: async () => state.standing.current, queryKey: ["standing"] };
                            },
                        },
                    },
                },
            };
        },
    };
});

const renderCard = () =>
    render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <AccessLimitsCard />
        </QueryClientProvider>,
    );

const refusal = (data: object) => Object.assign(new Error("refused"), { data });

describe("the card for session length and network", () => {
    beforeEach(() => {
        vi.resetAllMocks();
        state.features.current = { accessLimits: true };
        state.rules.current = { ipRanges: [], isAddressLimited: false, revision: 3, sessionMaxHours: null };
        state.standing.current = { address: "8.8.8.8", twoFactorEnabled: true };
    });

    it("adds the owner's own address, asks, and saves the list", async () => {
        const user = userEvent.setup();

        state.setIpRanges.mockResolvedValue({ revision: 4 });
        renderCard();

        await user.type(await screen.findByLabelText("Allowed IP addresses"), "1.1.1.0/24, 9.9.9.9");
        await user.click(await screen.findByRole("button", { name: "Add this address" }));
        await user.click(screen.getByRole("button", { name: "Save addresses" }));
        expect(state.setIpRanges).not.toHaveBeenCalled();
        await user.click(await screen.findByRole("button", { name: "Limit addresses" }));

        await waitFor(() =>
            expect(state.setIpRanges).toHaveBeenCalledWith({ expectedRevision: 3, ipRanges: ["1.1.1.0/24", "9.9.9.9", "8.8.8.8"], organizationId: "org-1" }),
        );
    });

    it("suggests the whole network of an IPv6 connection", async () => {
        const user = userEvent.setup();

        state.standing.current = { address: "2001:4860::1", twoFactorEnabled: true };
        renderCard();

        await user.click(await screen.findByRole("button", { name: "Add this address" }));
        expect(screen.getByLabelText<HTMLTextAreaElement>("Allowed IP addresses").value).toBe("2001:4860::1/64");
    });

    it.each([
        [{ code: "IP_RANGE_INVALID", entry: "10.0.0.0/8" }, "10.0.0.0/8 is not a public IP address"],
        [{ code: "WOULD_LOCK_OUT", reason: "ip_address" }, "You are not at one of these addresses yourself"],
    ])("says why a list was refused and keeps what was typed (%j)", async (data, words) => {
        const user = userEvent.setup();

        state.setIpRanges.mockRejectedValue(refusal(data));
        renderCard();

        const field = await screen.findByLabelText<HTMLTextAreaElement>("Allowed IP addresses");

        await user.type(field, "10.0.0.0/8");
        await user.click(screen.getByRole("button", { name: "Save addresses" }));
        await user.click(await screen.findByRole("button", { name: "Limit addresses" }));

        const alert = await screen.findByRole("alert");

        expect(alert.textContent).toContain(words);
        expect(field.value).toBe("10.0.0.0/8");
        expect(state.showError).not.toHaveBeenCalled();
    });

    it("sends an owner without a second factor to set one up", async () => {
        const user = userEvent.setup();

        state.setIpRanges.mockRejectedValue(refusal({ code: "SECOND_FACTOR_NEEDED" }));
        renderCard();

        await user.click(await screen.findByRole("button", { name: "Add this address" }));
        await user.click(screen.getByRole("button", { name: "Save addresses" }));
        await user.click(await screen.findByRole("button", { name: "Limit addresses" }));
        await user.click(await screen.findByRole("button", { name: "Open security settings" }));

        expect(state.openSettings).toHaveBeenCalledWith("auth-security");
    });

    it("takes an emptied list back without asking, also once the feature is gone", async () => {
        const user = userEvent.setup();

        state.features.current = { accessLimits: false };
        state.rules.current = { ipRanges: ["8.8.8.0/24"], isAddressLimited: true, revision: 5, sessionMaxHours: null };
        state.setIpRanges.mockResolvedValue({ revision: 6 });
        renderCard();

        await user.clear(await screen.findByLabelText("Allowed IP addresses"));
        await user.click(screen.getByRole("button", { name: "Save addresses" }));

        await waitFor(() => expect(state.setIpRanges).toHaveBeenCalledWith({ expectedRevision: 5, ipRanges: [], organizationId: "org-1" }));
    });

    it("asks before a sign-in gets shorter, not before it gets longer", async () => {
        const user = userEvent.setup();

        state.rules.current = { ...state.rules.current, sessionMaxHours: 24 };
        state.setSessionLength.mockResolvedValue({ revision: 4 });
        renderCard();

        await user.click(await screen.findByRole("combobox", { name: "Sign in again after" }));
        await user.click(await screen.findByRole("option", { name: "8 hours" }));
        expect(state.setSessionLength).not.toHaveBeenCalled();
        await user.click(await screen.findByRole("button", { name: "Limit sign-ins" }));
        await waitFor(() => expect(state.setSessionLength).toHaveBeenLastCalledWith({ expectedRevision: 3, organizationId: "org-1", sessionMaxHours: 8 }));

        await user.click(await screen.findByRole("combobox", { name: "Sign in again after" }));
        await user.click(await screen.findByRole("option", { name: "7 days" }));
        await waitFor(() => expect(state.setSessionLength).toHaveBeenLastCalledWith({ expectedRevision: 3, organizationId: "org-1", sessionMaxHours: 168 }));
    });

    it("shows nothing where the feature is off and no limit is set", () => {
        state.features.current = { accessLimits: false };
        renderCard();

        expect(screen.queryByText("Session length and network")).toBeNull();
    });
});
