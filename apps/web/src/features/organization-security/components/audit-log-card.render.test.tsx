import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import AuditLogCard from "./audit-log-card";

const state = vi.hoisted(() => {
    return {
        mutation: vi.fn(),
        query: vi.fn(),
        refresh: vi.fn(),
        saveBlob: vi.fn(),
        security: { current: undefined as unknown },
        setAuditLog: vi.fn(),
        showError: vi.fn(),
    };
});

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray) => {
            return { id: strings[0], message: strings[0] };
        },
    };
});
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { id: string; message?: string }) => descriptor.message ?? descriptor.id, locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});
vi.mock("@/lib/toast", () => {
    return { showError: state.showError };
});
vi.mock("@/lib/download", () => {
    return { saveBlob: state.saveBlob };
});
vi.mock("@/features/auth/lib/auth-ui-provider", () => {
    return {
        useAuth: () => {
            return {};
        },
    };
});
vi.mock("@/features/auth/hooks/organization-management", () => {
    return {
        useActiveOrganization: () => {
            return { data: { id: "org-1", members: [{ user: { email: "ada@example.com", name: "Ada" }, userId: "u1" }] } };
        },
    };
});
vi.mock("../hooks/use-organization-security", () => {
    return { useOwnedOrganizationSecurity: () => state.security.current };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useAction: () => state.setAuditLog,
        useLunora: () => {
            return { mutation: state.mutation, query: state.query };
        },
    };
});

const owned = (auditLogSince: number | null, isOffered = true) => {
    return { features: { auditLog: isOffered, signInRule: false }, organizationId: "org-1", refresh: state.refresh, rules: { auditLogSince, revision: 3 } };
};

const ENTRY = { actor: { id: "u1", name: "Ada", type: "person" }, at: 1_798_000_000_000, id: "e1", kind: "policy.changed", to: "models" };

const renderCard = () =>
    render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <AuditLogCard />
        </QueryClientProvider>,
    );

describe("the audit log card", () => {
    beforeEach(() => {
        vi.resetAllMocks();
        state.query.mockResolvedValue({ continueCursor: null, page: [ENTRY] });
    });

    it("turns the log on over the revision it read", async () => {
        const user = userEvent.setup();

        state.security.current = owned(null);
        renderCard();
        await user.click(screen.getByRole("switch", { name: "Keep an audit log" }));

        expect(state.setAuditLog).toHaveBeenCalledWith({ expectedRevision: 3, isOn: true, organizationId: "org-1" });
        await waitFor(() => expect(state.refresh).toHaveBeenCalled());
    });

    it("shows who did what", async () => {
        state.security.current = owned(1);
        renderCard();

        expect(await screen.findByText("Organization policy changed")).toBeDefined();
        expect(screen.getByText("By Ada")).toBeDefined();
    });

    it("exports every page, after telling the server", async () => {
        const user = userEvent.setup();

        state.security.current = owned(1);
        state.mutation.mockResolvedValue({ before: Date.UTC(2026, 11, 26) });
        renderCard();
        await screen.findByText("Organization policy changed");
        state.query
            .mockReset()
            .mockResolvedValueOnce({ continueCursor: "next", page: [ENTRY] })
            .mockResolvedValue({ continueCursor: null, page: [{ ...ENTRY, id: "e2" }] });
        await user.click(screen.getByRole("button", { name: "Export CSV" }));

        await waitFor(() => expect(state.saveBlob).toHaveBeenCalledTimes(1));
        expect(state.mutation.mock.invocationCallOrder[0]).toBeLessThan(state.query.mock.invocationCallOrder[0]!);

        const [blob, name] = state.saveBlob.mock.calls[0] as [Blob, string];

        expect(name).toBe("audit-log-2026-12-26.csv");
        expect(blob.size).toBeGreaterThan(0);
    });

    it("says so when an export fails, and saves no half file", async () => {
        const user = userEvent.setup();

        state.security.current = owned(1);
        state.mutation.mockRejectedValue(new Error("no"));
        renderCard();
        await user.click(await screen.findByRole("button", { name: "Export JSON" }));

        await waitFor(() => expect(state.showError).toHaveBeenCalled());
        expect(state.saveBlob).not.toHaveBeenCalled();
    });

    it.each([
        ["the person is no owner", undefined],
        ["the feature is off and nothing is kept", owned(null, false)],
    ])("shows nothing when %s", (_name, security) => {
        state.security.current = security;
        renderCard();

        expect(screen.queryByText("Audit log")).toBeNull();
    });
});
