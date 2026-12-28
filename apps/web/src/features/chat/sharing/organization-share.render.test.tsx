// @vitest-environment jsdom

/**
 * The share dialog's organization section: only the owner can change it, the switch is off with the backend's own reason for a chat
 * that cannot be shared, and a share that is on can always be turned off.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => {
    return { locale: "en", thread: undefined as Record<string, unknown> | undefined };
});
const calls = vi.hoisted(() => {
    return { share: vi.fn(), toastError: vi.fn(), toastSuccess: vi.fn() };
});

const GERMAN: Record<string, string> = {
    "This chat is busy right now. Try again in a moment.": "Dieser Chat ist gerade beschäftigt. Versuche es gleich noch einmal.",
};

vi.mock("sonner", () => {
    return { toast: { error: calls.toastError, success: calls.toastSuccess } };
});
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { locale: state.locale },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => {
                    const message = String.raw({ raw: strings }, ...values);

                    // A small German catalog: a message missing from it shows in English, which the test then notices.
                    return state.locale === "de" ? (GERMAN[message] ?? message) : message;
                },
            };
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
                    functions: { getThread: { queryKey: (args: { threadId: string }) => ["getThread", args] } },
                    sharing: {
                        setThreadOrgShare: {
                            mutationOptions: (overrides: object) => {
                                return { mutationFn: calls.share, ...overrides };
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
    const client = new QueryClient();
    const invalidate = vi.spyOn(client, "invalidateQueries");

    state.thread = thread;

    const tree = (threadId: string) => (
        <QueryClientProvider client={client}>
            {/* Keyed on the chat, as the share dialog renders it: another chat mounts a section of its own. */}
            <OrganizationShare isOwner={isOwner} key={threadId} threadId={threadId} />
        </QueryClientProvider>
    );
    const view = render(tree("thread-1"));

    return { ...view, invalidate, showChat: (threadId: string) => view.rerender(tree(threadId)) };
};

/** Makes the chat's own read take as long as the test says: the invalidation of its key settles when the gate opens. */
const holdChatRead = (invalidate: ReturnType<typeof showSection>["invalidate"]) => {
    const gate = {} as { open: () => void };
    const opened = new Promise<void>((resolve) => {
        gate.open = resolve;
    });

    invalidate.mockImplementation(async ({ queryKey }: { queryKey?: ReadonlyArray<unknown> } = {}) => {
        if (queryKey?.[0] === "getThread") {
            await opened;
        }
    });

    return gate;
};

/** Clicks the switch and lets the mutation settle on the fake clock: no real wait. */
const clickSwitch = async (toggle: HTMLElement) => {
    await userEvent.setup({ advanceTimers: vi.advanceTimersByTime }).click(toggle);
    await vi.advanceTimersByTimeAsync(0);
};

beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
});

afterEach(() => {
    state.locale = "en";
    vi.useRealTimers();
    vi.clearAllMocks();
});

describe("OrganizationShare", () => {
    it("offers the owner a switch named for the organization, shares read-only on a click, and reads the shared lists again", async () => {
        calls.share.mockResolvedValue({ organizationId: "org-1", shared: true });
        const { invalidate } = showSection({ organizationId: "org-1" });

        const toggle = screen.getByRole("switch", { name: "Share with Acme" });

        expect(toggle.getAttribute("aria-disabled")).toBeNull();
        await clickSwitch(toggle);

        expect(calls.share.mock.calls[0]?.[0]).toStrictEqual({ share: true, threadId: "thread-1" });
        expect(calls.toastSuccess).toHaveBeenCalledWith("Shared with your organization");
        expect(invalidate).toHaveBeenCalledWith({ queryKey: ["shared-threads"] });
    });

    it("shows the value asked for until the chat's own read has been fetched again, then the chat's own value, even if it disagrees", async () => {
        calls.share.mockResolvedValue({ organizationId: "org-1", shared: true });
        const { invalidate } = showSection({ organizationId: "org-1" });
        const read = holdChatRead(invalidate);

        await clickSwitch(screen.getByRole("switch", { name: "Share with Acme" }));

        expect(screen.getByRole("switch", { name: "Share with Acme" }).getAttribute("aria-checked")).toBe("true");
        expect(invalidate).toHaveBeenCalledWith({ queryKey: ["getThread", { threadId: "thread-1" }] });

        // The chat's own read arrives and still says "not shared" (another change landed): it wins from then on.
        read.open();
        await vi.advanceTimersByTimeAsync(0);

        expect(screen.getByRole("switch", { name: "Share with Acme" }).getAttribute("aria-checked")).toBe("false");
    });

    it("shows the chat's own value once its read agrees", async () => {
        calls.share.mockResolvedValue({ organizationId: "org-1", shared: true });
        const { invalidate } = showSection({ organizationId: "org-1" });
        const read = holdChatRead(invalidate);

        await clickSwitch(screen.getByRole("switch", { name: "Share with Acme" }));
        state.thread = { organizationId: "org-1", orgSharedWith: "marker" };
        read.open();
        await vi.advanceTimersByTimeAsync(0);

        expect(screen.getByRole("switch", { name: "Share with Acme" }).getAttribute("aria-checked")).toBe("true");
    });

    it("gives another chat its own state, never the value asked for on the one before", async () => {
        calls.share.mockResolvedValue({ organizationId: "org-1", shared: true });
        const { invalidate, showChat } = showSection({ organizationId: "org-1" });

        holdChatRead(invalidate);
        await clickSwitch(screen.getByRole("switch", { name: "Share with Acme" }));

        expect(screen.getByRole("switch", { name: "Share with Acme" }).getAttribute("aria-checked")).toBe("true");

        state.thread = { organizationId: "org-1" };
        showChat("thread-2");

        expect(screen.getByRole("switch", { name: "Share with Acme" }).getAttribute("aria-checked")).toBe("false");
    });

    it.each([
        ["CONFLICT", "This chat is busy right now. Try again in a moment."],
        ["FORBIDDEN", "You are not a member of this chat's organization."],
        ["NOT_FOUND", "This chat was not found."],
        ["BAD_REQUEST", "This chat cannot be shared with your organization."],
        ["SOMETHING_ELSE", "Failed to update organization sharing"],
    ])("words a %s refusal itself, never with the backend's message", async (code, words) => {
        calls.share.mockRejectedValue(Object.assign(new Error("Backend wording in English"), { code }));
        showSection({ organizationId: "org-1" });

        await clickSwitch(screen.getByRole("switch", { name: "Share with Acme" }));

        expect(calls.toastError.mock.calls).toStrictEqual([[words]]);
    });

    it("words a refusal in the person's language", async () => {
        state.locale = "de";
        calls.share.mockRejectedValue(Object.assign(new Error("Backend wording in English"), { code: "CONFLICT" }));
        showSection({ organizationId: "org-1" });

        await clickSwitch(screen.getByRole("switch", { name: "Share with Acme" }));

        expect(calls.toastError.mock.calls).toStrictEqual([["Dieser Chat ist gerade beschäftigt. Versuche es gleich noch einmal."]]);
    });

    it("still reports a failure that settles after the dialog was closed", async () => {
        const pending = {} as { reject: (reason: unknown) => void };

        calls.share.mockImplementation(
            async () =>
                await new Promise((_resolve, reject) => {
                    pending.reject = reject;
                }),
        );
        const { invalidate, unmount } = showSection({ organizationId: "org-1" });

        await clickSwitch(screen.getByRole("switch", { name: "Share with Acme" }));
        unmount();
        pending.reject(Object.assign(new Error("Backend wording in English"), { code: "FORBIDDEN" }));
        await vi.advanceTimersByTimeAsync(0);

        expect(calls.toastError.mock.calls).toStrictEqual([["You are not a member of this chat's organization."]]);
        expect(invalidate).not.toHaveBeenCalled();
    });

    it("still refreshes the shared lists and the chat's read for a share that settles after the dialog was closed", async () => {
        const pending = {} as { resolve: (answer: unknown) => void };

        calls.share.mockImplementation(
            async () =>
                await new Promise((resolve) => {
                    pending.resolve = resolve;
                }),
        );
        const { invalidate, unmount } = showSection({ organizationId: "org-1" });

        await clickSwitch(screen.getByRole("switch", { name: "Share with Acme" }));
        unmount();
        pending.resolve({ organizationId: "org-1", shared: true });
        await vi.advanceTimersByTimeAsync(0);

        expect(calls.toastSuccess.mock.calls).toStrictEqual([["Shared with your organization"]]);
        expect(invalidate.mock.calls).toStrictEqual([[{ queryKey: ["shared-threads"] }], [{ queryKey: ["getThread", { threadId: "thread-1" }] }]]);
    });

    it("says why when the backend refuses, and leaves the lists alone", async () => {
        calls.share.mockRejectedValue(Object.assign(new Error("Backend wording in English"), { code: "FORBIDDEN" }));
        const { invalidate } = showSection({ organizationId: "org-1" });

        await clickSwitch(screen.getByRole("switch", { name: "Share with Acme" }));

        expect(calls.toastError).toHaveBeenCalledWith("You are not a member of this chat's organization.");
        expect(calls.toastSuccess).not.toHaveBeenCalled();
        expect(invalidate).not.toHaveBeenCalled();
    });

    it.each([
        [{ lockedAt: 1, organizationId: "org-1" }, "Remove the passcode to share this chat with your organization."],
        [{ organizationId: "org-1", runner: "host" }, "A coding-agent chat runs on your computer and cannot be shared."],
        [{ isTemporary: true, organizationId: "org-1" }, "A temporary chat cannot be shared with your organization."],
        [{ organizationId: "org-1", statelessMode: true }, "A stateless chat cannot be shared with your organization."],
        [{ deleted: true, organizationId: "org-1" }, "A deleted chat cannot be shared with your organization."],
        [{ deletingAt: 5, organizationId: "org-1" }, "A deleted chat cannot be shared with your organization."],
        [{}, "This chat is not filed under an organization."],
    ])("disables the switch for %j and says why", (thread, reason) => {
        showSection(thread);

        expect(screen.getByRole("switch", { name: SHARE_SWITCH }).getAttribute("aria-disabled")).toBe("true");
        expect(screen.getByText(reason).textContent).toBe(reason);
    });

    it("never disables a switch that is on, whatever state the chat is in", () => {
        showSection({ deletingAt: 5, organizationId: "org-1", orgSharedWith: "marker", runner: "host" });

        const toggle = screen.getByRole("switch", { name: "Share with Acme" });

        expect(toggle.getAttribute("aria-disabled")).toBeNull();
        expect(toggle.getAttribute("aria-checked")).toBe("true");
    });

    it("shows a non-owner nothing, shared or not: an invited grantee may not be a member", () => {
        const { container } = showSection({ organizationId: "org-1", orgSharedWith: "marker" }, false);

        // eslint-disable-next-line testing-library/no-node-access -- an empty section must leave no markup behind
        expect(container.firstChild).toBeNull();
    });
});

describe("orgShareBlockReason", () => {
    it("reads a locked chat first: its stub has no organization", () => {
        expect(orgShareBlockReason({ lockedAt: 1 })).toBe("locked");
    });
});
