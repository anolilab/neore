// @vitest-environment jsdom

/**
 * The share dialog's organization section: only the owner can change it, the switch is off with the backend's own reason for a chat
 * that cannot be shared, and a share that is on can always be turned off.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
    return { thread: undefined as Record<string, unknown> | undefined };
});
const calls = vi.hoisted(() => {
    return { share: vi.fn(), toastSuccess: vi.fn() };
});

vi.mock("sonner", () => {
    return { toast: { error: vi.fn(), success: calls.toastSuccess } };
});
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { i18n: { locale: "en" }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthOrganizationList: () => {
            return { data: [{ id: "org-1", name: "Acme" }] };
        },
    };
});
vi.mock("@/features/chat/core/context/chat-context-hooks", () => {
    return {
        useChatThread: () => {
            return { thread: state.thread };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                chat: {
                    sharing: {
                        setThreadOrgShare: {
                            mutationOptions: () => {
                                return { mutationFn: calls.share };
                            },
                        },
                    },
                },
            };
        },
    };
});

const { default: OrganizationShare, orgShareBlockReason } = await import("./organization-share");

const SHARE_SWITCH = /^Share with /u;

const showSection = (thread: Record<string, unknown> | undefined, isOwner = true) => {
    state.thread = thread;

    return render(
        <QueryClientProvider client={new QueryClient()}>
            <OrganizationShare isOwner={isOwner} threadId="thread-1" />
        </QueryClientProvider>,
    );
};

afterEach(() => {
    vi.clearAllMocks();
});

describe("OrganizationShare", () => {
    it("offers the owner a switch named for the organization, and shares read-only on a click", async () => {
        calls.share.mockResolvedValue({ organizationId: "org-1", shared: true });
        showSection({ organizationId: "org-1" });

        const toggle = screen.getByRole("switch", { name: "Share with Acme" });

        expect(toggle.getAttribute("aria-disabled")).toBeNull();
        fireEvent.click(toggle);
        await vi.waitFor(() => expect(calls.toastSuccess).toHaveBeenCalledWith("Shared with your organization"));

        expect(calls.share.mock.calls[0]?.[0]).toStrictEqual({ share: true, threadId: "thread-1" });
    });

    it.each([
        [{ lockedAt: 1, organizationId: "org-1" }, "Unlock the chat to share it with your organization."],
        [{ organizationId: "org-1", runner: "host" }, "A coding-agent chat runs on your computer and cannot be shared."],
        [{ isTemporary: true, organizationId: "org-1" }, "A temporary chat cannot be shared with your organization."],
        [{ organizationId: "org-1", statelessMode: true }, "A stateless chat cannot be shared with your organization."],
        [{}, "This chat is not filed under an organization."],
    ])("disables the switch for %j and says why", (thread, reason) => {
        showSection(thread);

        expect(screen.getByRole("switch", { name: SHARE_SWITCH }).getAttribute("aria-disabled")).toBe("true");
        expect(screen.getByText(reason)).toBeTruthy();
    });

    it("never disables a switch that is on, whatever state the chat is in", () => {
        showSection({ organizationId: "org-1", orgSharedWith: "marker", runner: "host" });

        const toggle = screen.getByRole("switch", { name: "Share with Acme" });

        expect(toggle.getAttribute("aria-disabled")).toBeNull();
        expect(toggle.getAttribute("aria-checked")).toBe("true");
    });

    it("tells someone it is shared with that it is, read-only, and gives them no switch", () => {
        showSection({ organizationId: "org-1", orgSharedWith: "marker" }, false);

        expect(screen.getByText("This chat is shared, read-only, with your organization.")).toBeTruthy();
        expect(screen.queryByRole("switch")).toBeNull();
    });

    it("shows a non-owner nothing when the chat is not shared with the organization", () => {
        const { container } = showSection({ organizationId: "org-1" }, false);

        // eslint-disable-next-line testing-library/no-node-access -- an empty section must leave no markup behind
        expect(container.firstChild).toBeNull();
    });
});

describe("orgShareBlockReason", () => {
    it("reads a locked chat first: its stub has no organization", () => {
        expect(orgShareBlockReason({ lockedAt: 1 })).toBe("locked");
    });
});
