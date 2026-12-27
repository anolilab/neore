// @vitest-environment jsdom

/**
 * "Make my own copy": shown to a reader of a chat someone else owns, never to its owner (who costs no read at all); one click makes
 * one request and opens the new chat; a refusal is worded in the person's language. On the public page a signed-in viewer copies by
 * the link's token and anyone else is sent to sign in.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const backend = vi.hoisted(() => {
    return {
        access: vi.fn(),
        copy: vi.fn(),
        copySnapshot: vi.fn(),
        createBranch: vi.fn(),
        navigate: vi.fn(),
        session: { user: { id: "me" } as { id: string } | undefined },
        toastError: vi.fn(),
        toastSuccess: vi.fn(),
    };
});

vi.mock("sonner", () => {
    return { toast: { error: backend.toastError, success: backend.toastSuccess } };
});
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@neore/backend/api", () => {
    return { api: { chat: { copy_shared_chat: { copySharedChat: "copySharedChat", copySnapshot: "copySnapshot" } } } };
});
vi.mock("@tanstack/react-router", () => {
    return {
        Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a>,
        useNavigate: () => backend.navigate,
    };
});
vi.mock("@/features/chat/core/hooks/use-thread-manager", () => {
    return {
        useThreadManager: () => {
            return { createBranch: backend.createBranch };
        },
    };
});
vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: backend.session.user ? { user: backend.session.user } : null };
        },
    };
});
vi.mock("@/lib/lunora/crpc", async () => {
    const { skipToken } = await import("@tanstack/react-query");

    return {
        useAction: (reference: string) => (reference === "copySnapshot" ? backend.copySnapshot : backend.copy),
        useCRPC: () => {
            return {
                chat: {
                    sharing: {
                        getMyThreadAccess: {
                            queryOptions: (args: typeof skipToken | { threadId: string }) => {
                                if (typeof args === "symbol") {
                                    return { queryFn: skipToken, queryKey: ["access", "skipped"] };
                                }

                                return { queryFn: async () => await backend.access(args), queryKey: ["access", args.threadId] };
                            },
                        },
                    },
                },
            };
        },
    };
});

const { default: CopySharedChatButton, CopyPublicChatButton, CopySnapshotButton } = await import("./copy-shared-chat-button");
const { bearerReferrerMeta, isBearerPage, redirectsToSnapshot, snapshotTokensOf } = await import("@/lib/snapshot-link");
const { redactPromptFromEvent } = await import("@/lib/analytics/redact-prompt");

const withClient = (children: ReactNode) => (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>
);

beforeEach(() => {
    backend.access.mockResolvedValue({ permission: "read", via: "grant" });
    backend.copy.mockResolvedValue({ threadId: "mine-1" });
    backend.copySnapshot.mockResolvedValue({ threadId: "mine-2" });
    backend.createBranch.mockResolvedValue("branch-1");
    backend.session.user = { id: "me" };
});

afterEach(() => {
    vi.clearAllMocks();
});

describe("CopySharedChatButton", () => {
    it("opens the new chat after one click, and asks for one copy only", async () => {
        // Still running when the second click lands.
        let finishCopy!: () => void;
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        const copying = new Promise<void>((resolve) => {
            finishCopy = resolve;
        });

        backend.copy.mockImplementation(async () => {
            await copying;

            return { threadId: "mine-1" };
        });
        render(withClient(<CopySharedChatButton ownerId="someone" threadId="shared-1" />));

        const button = await screen.findByRole("button", { name: "Make my own copy" });

        fireEvent.click(button);
        fireEvent.click(button);
        finishCopy();

        await waitFor(() => expect(backend.navigate).toHaveBeenCalledWith({ params: { threadId: "mine-1" }, to: "/chat/$threadId" }));
        expect(backend.copy).toHaveBeenCalledTimes(1);
        expect(backend.copy).toHaveBeenCalledWith({ threadId: "shared-1" });
    });

    it("asks nothing and shows nothing on the person's own chat, and hides when the backend refuses", async () => {
        const view = render(withClient(<CopySharedChatButton ownerId="me" threadId="mine-1" />));

        expect(backend.access).not.toHaveBeenCalled();
        expect(screen.queryByRole("button")).toBeNull();
        view.unmount();

        backend.access.mockRejectedValue(new Error("Access denied"));
        render(withClient(<CopySharedChatButton ownerId="someone" threadId="shared-1" />));
        await waitFor(() => expect(backend.access).toHaveBeenCalledTimes(1));
        expect(screen.queryByRole("button")).toBeNull();
    });

    it("words a refusal from its code, in the person's language, and stays on the chat", async () => {
        backend.copy.mockRejectedValue(Object.assign(new Error("English words from the server"), { data: { code: "SHARED_CHAT_COPY_TOO_LONG" } }));
        render(withClient(<CopySharedChatButton ownerId="someone" threadId="shared-1" />));

        fireEvent.click(await screen.findByRole("button", { name: "Make my own copy" }));

        await waitFor(() => expect(backend.toastError).toHaveBeenCalledWith("This chat is too long to copy."));
        expect(backend.navigate).not.toHaveBeenCalled();
        expect(await screen.findByRole("button", { name: "Make my own copy" })).toHaveProperty("disabled", false);
    });

    it("says the generic words for a failure with no code", async () => {
        backend.copy.mockRejectedValue(new Error("boom"));
        render(withClient(<CopySharedChatButton ownerId="someone" threadId="shared-1" />));

        fireEvent.click(await screen.findByRole("button", { name: "Make my own copy" }));

        await waitFor(() => expect(backend.toastError).toHaveBeenCalledWith("The chat could not be copied"));
    });
});

describe("CopyPublicChatButton", () => {
    it("copies by the link's token for a signed-in viewer", async () => {
        render(withClient(<CopyPublicChatButton token="tok-1" />));

        fireEvent.click(screen.getByRole("button", { name: "Make my own copy" }));

        await waitFor(() => expect(backend.navigate).toHaveBeenCalledWith({ params: { threadId: "mine-1" }, to: "/chat/$threadId" }));
        expect(backend.copy).toHaveBeenCalledWith({ publicAccessToken: "tok-1" });
    });

    it("sends someone with no account to sign in instead", () => {
        backend.session.user = undefined;

        render(withClient(<CopyPublicChatButton token="tok-1" />));

        expect(screen.getByRole("link", { name: "Sign in to make your own copy" })).toHaveProperty(
            "href",
            expect.stringContaining("/auth/sign-in?redirectTo=%2Fthread%2Ftok-1"),
        );
        expect(screen.queryByRole("button")).toBeNull();
    });
});

describe("CopySnapshotButton", () => {
    const TOKEN = "ab".repeat(32);

    it("copies by the snapshot's token for a signed-in viewer, never through the live-chat copy, and opens the new chat", async () => {
        render(withClient(<CopySnapshotButton token={TOKEN} />));

        fireEvent.click(screen.getByRole("button", { name: "Make my own copy" }));

        await waitFor(() => expect(backend.navigate).toHaveBeenCalledWith({ params: { threadId: "mine-2" }, to: "/chat/$threadId" }));
        expect(backend.copySnapshot).toHaveBeenCalledWith({ token: TOKEN });
        expect(backend.copy).not.toHaveBeenCalled();
        expect(backend.toastSuccess).toHaveBeenCalledWith("Copied to your chats");
    });

    it("offers the chat's own owner Create branch and not a copy, and branches the chat the page named", async () => {
        render(withClient(<CopySnapshotButton ownThreadId="own-thread-1" token={TOKEN} />));

        expect(screen.queryByRole("button", { name: "Make my own copy" })).toBeNull();
        expect(screen.queryByRole("link", { name: "Sign in to make your own copy" })).toBeNull();

        fireEvent.click(screen.getByRole("button", { name: "Create branch" }));

        await waitFor(() => expect(backend.createBranch).toHaveBeenCalledWith("own-thread-1", undefined));
        expect(backend.copySnapshot).not.toHaveBeenCalled();
    });

    it("tells the owner when the branch could not be made", async () => {
        backend.createBranch.mockRejectedValue(new Error("boom"));
        render(withClient(<CopySnapshotButton ownThreadId="own-thread-1" token={TOKEN} />));

        fireEvent.click(screen.getByRole("button", { name: "Create branch" }));

        await waitFor(() => expect(backend.toastError).toHaveBeenCalledWith("Failed to create branch"));
    });

    it("keeps the sign-in link for someone with no account even when the page named an owner's chat", () => {
        backend.session.user = undefined;
        render(withClient(<CopySnapshotButton ownThreadId="own-thread-1" token={TOKEN} />));

        expect(screen.getByRole("link", { name: "Sign in to make your own copy" })).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Create branch" })).toBeNull();
    });

    it("asks for one copy on a double click", async () => {
        let finishCopy!: () => void;
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web lib target has no Promise.withResolvers
        const copying = new Promise<void>((resolve) => {
            finishCopy = resolve;
        });

        backend.copySnapshot.mockImplementation(async () => {
            await copying;

            return { threadId: "mine-2" };
        });
        render(withClient(<CopySnapshotButton token={TOKEN} />));

        const button = screen.getByRole("button", { name: "Make my own copy" });

        fireEvent.click(button);
        fireEvent.click(button);
        finishCopy();

        await waitFor(() => expect(backend.navigate).toHaveBeenCalledTimes(1));
        expect(backend.copySnapshot).toHaveBeenCalledTimes(1);
    });

    it("sends someone with no account to sign in and back to the snapshot, by an address the bearer-page checks cover, and calls nothing", () => {
        backend.session.user = undefined;

        render(withClient(<CopySnapshotButton token={TOKEN} />));

        const link = screen.getByRole("link", { name: "Sign in to make your own copy" });
        const { pathname, search } = new URL((link as HTMLAnchorElement).href);

        expect(pathname).toBe("/auth/sign-in");
        expect(new URLSearchParams(search).get("redirectTo")).toBe(`/snapshot/${TOKEN}`);
        // The token sits in a query the analytics redaction and the referrer policy already read as a bearer address.
        expect(redirectsToSnapshot(search)).toBe(true);
        expect(snapshotTokensOf(search)).toEqual([TOKEN]);
        expect(isBearerPage(pathname, search)).toBe(true);
        expect(bearerReferrerMeta(search)).toStrictEqual([{ content: "no-referrer", name: "referrer" }]);
        expect(
            JSON.stringify(
                redactPromptFromEvent({ event: "$pageview", properties: { $current_url: `https://app.example${pathname}${search}` }, uuid: "event" } as never),
            ),
        ).not.toContain(TOKEN);
        expect(screen.queryByRole("button")).toBeNull();
        expect(backend.copySnapshot).not.toHaveBeenCalled();
    });

    it("words a refusal from its code and stays on the page", async () => {
        backend.copySnapshot.mockRejectedValue(Object.assign(new Error("English words from the server"), { data: { code: "SHARED_CHAT_COPY_NOT_FOUND" } }));
        render(withClient(<CopySnapshotButton token={TOKEN} />));

        fireEvent.click(screen.getByRole("button", { name: "Make my own copy" }));

        await waitFor(() => expect(backend.toastError).toHaveBeenCalledWith("This chat is not available to you."));
        expect(backend.navigate).not.toHaveBeenCalled();
        expect(screen.getByRole("button", { name: "Make my own copy" })).toHaveProperty("disabled", false);
    });
});
