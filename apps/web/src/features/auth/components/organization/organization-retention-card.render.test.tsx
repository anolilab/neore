import type { ArchivedRetentionDays } from "@neore/ai/organization-policy";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import OrganizationRetentionCard from "./organization-retention-card";

const state = vi.hoisted(() => {
    return {
        answer: undefined as unknown,
        control: undefined as undefined | { days: number | null; onSave: (days: number | null) => Promise<boolean> },
        savePolicy: vi.fn(),
        showError: vi.fn(),
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@/lib/toast", () => {
    return { showError: state.showError };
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
            return { data: { id: "org-1" } };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useAction: () => vi.fn(),
        useCRPC: () => {
            return {
                auth: {
                    organization_policy: {
                        getOrganizationPolicy: {
                            queryOptions: () => {
                                return { queryFn: async () => state.answer, queryKey: ["policy"] };
                            },
                        },
                        setOrganizationPolicy: {
                            mutationOptions: () => {
                                return { mutationFn: state.savePolicy };
                            },
                        },
                    },
                },
            };
        },
    };
});

// The confirm step has its own tests; here only what the card hands it and does with its answer.
vi.mock("@/features/settings/components/chat/archived-retention-control", () => {
    return {
        default: (properties: { days: ArchivedRetentionDays | null; onSave: (days: number | null) => Promise<boolean> }) => {
            state.control = properties;

            return <div data-testid="control">{String(properties.days)}</div>;
        },
    };
});

const renderCard = () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    return {
        client,
        ...render(
            <QueryClientProvider client={client}>
                <OrganizationRetentionCard />
            </QueryClientProvider>,
        ),
    };
};

const savedDocument = (): unknown => {
    const { document, ...rest } = state.savePolicy.mock.calls[0]?.[0] as { document: string };

    return { document: JSON.parse(document) as unknown, ...rest };
};

beforeEach(() => {
    state.answer = { canEdit: true, organizationId: "org-1", policy: null };
    state.control = undefined;
    state.savePolicy.mockReset();
    state.savePolicy.mockResolvedValue({ revision: 1 });
    state.showError.mockReset();
});

describe("OrganizationRetentionCard", () => {
    it.each<[string, object]>([
        ["somebody who may not write the policy", { canEdit: false, organizationId: "org-1", policy: null }],
        [
            "a policy of another organization",
            { canEdit: true, organizationId: "org-2", policy: { retention: { archivedDays: 30 }, schemaVersion: 1 }, revision: 1 },
        ],
    ])("shows nothing for %s", async (_name, answer) => {
        state.answer = answer;

        const { client, container } = renderCard();

        await waitFor(() => expect(client.getQueryData(["policy"])).toBe(answer));
        expect(container.textContent).toBe("");
    });

    it("says that nothing is deleted for a policy that cannot be read, and offers no save over it", async () => {
        state.answer = { canEdit: true, organizationId: "org-1", policy: null, revision: 4, unreadable: true };
        renderCard();

        expect(
            await screen.findByText(
                "The organization's stored policy cannot be read, so no chat is deleted. Replace it on the Organization policy card first.",
            ),
        ).toBeTruthy();
        expect(screen.queryByTestId("control")).toBeNull();
        expect(state.savePolicy).not.toHaveBeenCalled();
    });

    it("keeps the rest of the policy, and saves only over the one it read", async () => {
        state.answer = {
            canEdit: true,
            organizationId: "org-1",
            policy: { permissionCap: "ask", retention: { archivedDays: 365 }, schemaVersion: 1 },
            revision: 7,
        };
        renderCard();
        await waitFor(() => expect(screen.getByTestId("control").textContent).toBe("365"));

        await expect(state.control?.onSave(30)).resolves.toBe(true);
        expect(savedDocument()).toStrictEqual({
            document: { permissionCap: "ask", retention: { archivedDays: 30 }, schemaVersion: 1 },
            expectedRevision: 7,
            organizationId: "org-1",
            retentionConfirmed: true,
        });

        state.savePolicy.mockClear();
        await state.control?.onSave(null);
        expect(savedDocument()).toMatchObject({ document: { permissionCap: "ask", schemaVersion: 1 }, retentionConfirmed: false });
        expect(savedDocument()).not.toHaveProperty("document.retention");
    });

    it("creates the first policy only where there is none", async () => {
        renderCard();
        await screen.findByTestId("control");
        await state.control?.onSave(90);

        expect(savedDocument()).toMatchObject({ document: { retention: { archivedDays: 90 }, schemaVersion: 1 }, expectedRevision: 0 });
    });

    it("makes the policy card beside it read the new revision, whose key is this one with the person and the organization added", async () => {
        const { client } = renderCard();

        client.setQueryData(["policy", "me", "org-1"], { revision: 0 });
        await screen.findByTestId("control");
        await state.control?.onSave(90);

        expect(client.getQueryState(["policy", "me", "org-1"])?.isInvalidated).toBe(true);
    });

    it("reports a refused save", async () => {
        renderCard();
        await screen.findByTestId("control");
        state.savePolicy.mockRejectedValue(new Error("changed"));

        await expect(state.control?.onSave(90)).resolves.toBe(false);
        expect(state.showError).toHaveBeenCalledTimes(1);
    });
});
