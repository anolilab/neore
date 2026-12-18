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
    return { api: { chat: { copy_shared_chat: { copySharedChat: "copySharedChat" } } } };
});
vi.mock("@tanstack/react-router", () => {
    return {
        Link: ({ children, to }: { children: ReactNode; to: string }) => <a href={to}>{children}</a>,
        useNavigate: () => backend.navigate,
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
        useAction: () => backend.copy,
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

const { default: CopySharedChatButton, CopyPublicChatButton } = await import("./copy-shared-chat-button");

const withClient = (children: ReactNode) => (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>
);

beforeEach(() => {
    backend.access.mockResolvedValue({ permission: "read", via: "grant" });
    backend.copy.mockResolvedValue({ threadId: "mine-1" });
    backend.session.user = { id: "me" };
});

afterEach(() => {
    vi.clearAllMocks();
});

describe("CopySharedChatButton", () => {
    it("opens the new chat after one click, and asks for one copy only", async () => {
        // Still running when the second click lands.
        backend.copy.mockImplementation(async () => {
            await new Promise((resolve) => {
                setTimeout(resolve, 50);
            });

            return { threadId: "mine-1" };
        });
        render(withClient(<CopySharedChatButton ownerId="someone" threadId="shared-1" />));

        const button = await screen.findByRole("button", { name: "Make my own copy" });

        fireEvent.click(button);
        fireEvent.click(button);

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
