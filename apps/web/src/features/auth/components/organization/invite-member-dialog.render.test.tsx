/** `<InviteMemberDialog>`: a valid address is invited and the dialog closes; a bad one is not, and the field says why. */
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => {
    return {
        inviteMember: vi.fn(),
        onOpenChange: vi.fn(),
        refetch: vi.fn(),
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
            return { authClient: { organization: { inviteMember: harness.inviteMember } }, organization: null, toast: harness.toast };
        },
    };
});

vi.mock("@/features/auth/hooks/organization-management", () => {
    return {
        useActiveOrganization: () => {
            return { data: { id: "org_1", members: [{ role: "owner", userId: "user_1" }] }, refetch: harness.refetch };
        },
    };
});

vi.mock("@/features/auth/hooks/session-user-management", () => {
    return {
        useSession: () => {
            return { data: { user: { id: "user_1" } } };
        },
    };
});

const { default: InviteMemberDialog } = await import("./invite-member-dialog");

const invite = async (email: string) => {
    const user = userEvent.setup();

    render(<InviteMemberDialog onOpenChange={harness.onOpenChange} open />);
    await user.type(screen.getByLabelText("Email"), email);
    await user.click(screen.getByRole("button", { name: "Send Invitation" }));
};

afterEach(() => {
    vi.clearAllMocks();
});

describe("InviteMemberDialog", () => {
    it("sends the invitation, reads the organization again and closes", async () => {
        harness.inviteMember.mockResolvedValue({});

        await invite("grace@acme.test");

        await waitFor(() => {
            expect(harness.toast).toHaveBeenCalledWith({ message: "Invitation sent successfully", variant: "success" });
        });
        expect(harness.inviteMember).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ email: "grace@acme.test", organizationId: "org_1", role: "member" }),
        );
        expect(harness.refetch).toHaveBeenCalledTimes(1);
        expect(harness.onOpenChange).toHaveBeenCalledWith(false);
    });

    it.each(["me", "grace.acme.test"])("does not invite %s and says why", async (email) => {
        await invite(email);

        expect(await screen.findByText("Invalid email format or aliasing not allowed")).toBeTruthy();
        expect(harness.inviteMember).not.toHaveBeenCalled();
    });
});
