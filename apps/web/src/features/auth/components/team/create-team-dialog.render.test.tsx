/** `<CreateTeamDialog>`: a named team is created and the dialog closes; without a name nothing is sent, and the field says why. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => {
    return {
        createTeam: vi.fn(),
        onOpenChange: vi.fn(),
        refetchTeams: vi.fn(),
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
            return { toast: harness.toast };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                auth: {
                    team: {
                        createTeam: {
                            mutationOptions: () => {
                                return { mutationFn: async (input: unknown) => await harness.createTeam(input) };
                            },
                        },
                    },
                },
            };
        },
    };
});

const { default: CreateTeamDialog } = await import("./create-team-dialog");

const mount = () => {
    render(
        <QueryClientProvider client={new QueryClient()}>
            <CreateTeamDialog onOpenChange={harness.onOpenChange} open refetchTeams={harness.refetchTeams} />
        </QueryClientProvider>,
    );
};

afterEach(() => {
    vi.clearAllMocks();
});

describe("CreateTeamDialog", () => {
    it("creates the team, reads the list again and closes", async () => {
        const user = userEvent.setup();

        harness.createTeam.mockResolvedValue("team_1");
        mount();
        await user.type(screen.getByLabelText("Team Name"), "Core");
        await user.click(screen.getByRole("button", { name: "Create Team" }));

        await waitFor(() => {
            expect(harness.toast).toHaveBeenCalledWith({ message: "Team created successfully", variant: "success" });
        });
        expect(harness.createTeam).toHaveBeenCalledExactlyOnceWith({ name: "Core" });
        expect(harness.refetchTeams).toHaveBeenCalledTimes(1);
        expect(harness.onOpenChange).toHaveBeenCalledWith(false);
    });

    it("creates nothing without a name and says why", async () => {
        const user = userEvent.setup();

        mount();
        await user.click(screen.getByRole("button", { name: "Create Team" }));

        expect(await screen.findByText("Team name is required")).toBeTruthy();
        expect(harness.createTeam).not.toHaveBeenCalled();
    });
});
