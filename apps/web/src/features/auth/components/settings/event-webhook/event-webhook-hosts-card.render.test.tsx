// @vitest-environment jsdom
/* eslint-disable testing-library/no-node-access -- focus placement (document.activeElement) and the ids that aria-describedby names are what these tests assert */

/**
 * The approved-host card: what an account switch, an impersonated session, a removal in flight and a server refusal each show.
 * The list and both mutations are faked here; the server's own checks are pinned backend-side (`event-webhook-hosts.test.ts`).
 */
import { focusManager, onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

interface Row {
    createdAt: number;
    host: string;
}

const state = vi.hoisted(() => {
    return {
        failList: false,
        failPageTwo: 0,
        failPageTwoWith: undefined as unknown,
        listGate: undefined as Promise<void> | undefined,
        listArguments: [] as { cursor?: string; userId?: string }[],
        requests: [] as (string | null)[],
        unbindOnFailure: false,
        hostsByUser: {} as Record<string, Row[]>,
        paged: false,
        pageTwoNext: null as string | null,
        rpcSubject: "user-a" as string,
        impersonation: "self" as "impersonating" | "self" | "unknown",
        userId: "user-a" as string | undefined,
    };
});

const mocks = vi.hoisted(() => {
    return {
        add: vi.fn<(variables: { host: string; userId: string }) => Promise<unknown>>(),
        remove: vi.fn<(variables: { approvedAt?: number; host: string; userId: string }) => Promise<unknown>>(),
    };
});

vi.mock("@lunora/react", () => {
    return {
        // The bearer the RPC client carries: its subject is the account it reads and changes, which can lag the session.
        useAuth: () => {
            return {
                token: `h.${btoa(JSON.stringify({ sub: state.rpcSubject }))
                    .replaceAll("+", "-")
                    .replaceAll("/", "_")}.s`,
            };
        },
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { locale: "en" },
                t: (strings: TemplateStringsArray | string, ...values: unknown[]) =>
                    typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("@/components/settings/settings-card", () => {
    return {
        default: ({ children, header, instructions }: { children?: ReactNode; header?: string; instructions?: ReactNode }) => (
            <section>
                <h2>{header}</h2>
                {instructions ? <p>{instructions}</p> : null}
                {children}
            </section>
        ),
    };
});

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: state.userId === undefined ? undefined : { user: { id: state.userId } } };
        },
    };
});

vi.mock("@/features/admin/hooks/use-is-impersonating", () => {
    return {
        useImpersonationState: () => state.impersonation,
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    const listKey = ["lunora", "listEventWebhookHosts"];

    return {
        useCRPC: () => {
            return {
                auth: {
                    event_webhook_hosts: {
                        addEventWebhookHost: {
                            mutationOptions: () => {
                                return { mutationFn: (variables: { host: string; userId: string }) => mocks.add(variables) };
                            },
                        },
                        listEventWebhookHosts: {
                            queryKey: () => listKey,
                            queryOptions: (arguments_: { cursor?: string; userId?: string }) => {
                                // The arguments the card sends to the list RPC: the server reads the account from these, not from the cache key.
                                state.listArguments.push(arguments_);

                                return {
                                    queryFn: async () => {
                                        state.requests.push(arguments_.cursor ?? null);

                                        await state.listGate;

                                        if (state.failList) {
                                            throw new Error("offline");
                                        }

                                        if (arguments_.cursor === "page-2" && state.failPageTwo > 0) {
                                            state.failPageTwo -= 1;

                                            // The bearer moves to another account as the read fails: the card is unbound when it shows the failure.
                                            if (state.unbindOnFailure) {
                                                state.rpcSubject = "user-b";
                                            }

                                            throw state.failPageTwoWith ?? new Error("offline");
                                        }

                                        const rows = state.hostsByUser[String(arguments_.userId)] ?? [];

                                        if (!state.paged) {
                                            return { continueCursor: null, hosts: rows, isDone: true };
                                        }

                                        // Paged: the first page holds one row and asks for the rest.
                                        const cursor = arguments_.cursor ?? null;

                                        if (cursor === null) {
                                            return { continueCursor: "page-2", hosts: rows.slice(0, 1), isDone: false };
                                        }

                                        // With `pageTwoNext` set, the list has a third page: rows 1 to 2, then the rest.
                                        if (state.pageTwoNext !== null) {
                                            return cursor === "page-2"
                                                ? { continueCursor: state.pageTwoNext, hosts: rows.slice(1, 2), isDone: false }
                                                : { continueCursor: null, hosts: rows.slice(2), isDone: true };
                                        }

                                        return { continueCursor: null, hosts: rows.slice(1), isDone: true };
                                    },
                                    queryKey: listKey,
                                };
                            },
                        },
                        removeEventWebhookHost: {
                            mutationOptions: () => {
                                return { mutationFn: (variables: { approvedAt?: number; host: string; userId: string }) => mocks.remove(variables) };
                            },
                        },
                    },
                },
            };
        },
    };
});

const { default: EventWebhookHostsCard } = await import("./event-webhook-hosts-card");

const newClient = () => new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } });

const Harness = ({ client }: { client: QueryClient }) => (
    <QueryClientProvider client={client}>
        <EventWebhookHostsCard />
    </QueryClientProvider>
);

const SAVED_X = /Approved x\.example\.com\./;
const LOAD_MORE_GUIDANCE = /Load more hosts to see it in the list\./;
// The window leaves and comes back, so every loaded page is read again.
const returnToWindow = () => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
};
const approveButton = () => screen.getByRole("button", { name: "Approve host" });
const hostInput = () => screen.getByRole("textbox", { name: "Approve a callback host" }) as HTMLInputElement;

describe("EventWebhookHostsCard", () => {
    beforeEach(() => {
        state.hostsByUser = {
            "user-a": [{ createdAt: 1, host: "a.example.com" }],
            "user-b": [{ createdAt: 2, host: "b.example.com" }],
        };
        state.failList = false;
        state.failPageTwo = 0;
        state.failPageTwoWith = undefined;
        state.listGate = undefined;
        state.listArguments = [];
        state.requests = [];
        state.unbindOnFailure = false;
        state.paged = false;
        state.pageTwoNext = null;
        state.rpcSubject = "user-a";
        state.impersonation = "self";
        state.userId = "user-a";
        mocks.add.mockReset().mockResolvedValue({ host: "x.example.com" });
        mocks.remove.mockReset().mockResolvedValue({ removed: true });
    });

    it("drops the previous account's list and any pending confirmation when the account changes", async () => {
        const user = userEvent.setup();

        const client = newClient();
        const { rerender } = render(<Harness client={client} />);

        await screen.findByText("a.example.com");
        await user.click(screen.getByRole("button", { name: "Remove a.example.com" }));
        expect(screen.getByRole("button", { name: "Confirm removal of a.example.com" })).toBeTruthy();

        state.userId = "user-b";
        state.rpcSubject = "user-b";
        rerender(<Harness client={client} />);

        // Until the new account's list arrives, the card shows loading, never the previous account's rows.
        expect(screen.getByText("Loading approved hosts…")).toBeTruthy();
        expect(screen.queryByText("a.example.com")).toBeNull();
        expect(screen.queryByRole("button", { name: "Confirm removal of a.example.com" })).toBeNull();

        await screen.findByText("b.example.com");
    });

    it("keeps Cancel and the other Remove buttons disabled while a removal is in flight", async () => {
        const user = userEvent.setup();

        state.hostsByUser["user-a"] = [
            { createdAt: 1, host: "a.example.com" },
            { createdAt: 2, host: "c.example.com" },
        ];
        mocks.remove.mockReturnValue(
            new Promise<never>(() => {
                // Never settles: the removal stays in flight for the assertions.
            }),
        );

        render(<Harness client={newClient()} />);

        await screen.findByText("a.example.com");
        await user.click(screen.getByRole("button", { name: "Remove a.example.com" }));
        await user.click(screen.getByRole("button", { name: "Confirm removal of a.example.com" }));

        await waitFor(() => {
            expect((screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(true);
        });
        expect((screen.getByRole("button", { name: "Remove c.example.com" }) as HTMLButtonElement).disabled).toBe(true);
    });

    it("marks the host field invalid for a host error, and keeps a removal error off the field", async () => {
        const user = userEvent.setup();

        render(<Harness client={newClient()} />);

        await screen.findByText("a.example.com");

        await user.clear(hostInput());
        await user.type(hostInput(), "bad host!");
        await user.click(approveButton());

        const hostError = await screen.findByText("A host name can contain only letters, digits, dots and hyphens.");

        expect(hostInput().getAttribute("aria-invalid")).toBe("true");
        expect(hostInput().getAttribute("aria-describedby")?.split(" ")).toContain(hostError.id);

        // A removal failure is reported in the list, and the host field stays valid.
        await user.clear(hostInput());
        mocks.remove.mockRejectedValue({ data: { code: "ACCOUNT_MERGING" } });
        await user.click(screen.getByRole("button", { name: "Remove a.example.com" }));
        await user.click(screen.getByRole("button", { name: "Confirm removal of a.example.com" }));

        await screen.findByText("This account is being merged, so its hosts can't be changed right now.");
        expect(hostInput().getAttribute("aria-invalid")).toBeNull();
    });

    it("locks the controls and explains why while impersonating", async () => {
        state.impersonation = "impersonating";

        render(<Harness client={newClient()} />);

        await screen.findByText("a.example.com");

        expect(screen.getByText("Callback hosts can't be changed while impersonating.")).toBeTruthy();
        expect((screen.getByRole("button", { name: "Remove a.example.com" }) as HTMLButtonElement).disabled).toBe(true);
        expect(approveButton().getAttribute("aria-disabled")).toBe("true");
        expect(hostInput().disabled).toBe(true);
    });

    it("shows a host that two approval rows name once", async () => {
        state.hostsByUser["user-a"] = [
            { createdAt: 5, host: "a.example.com" },
            { createdAt: 1, host: "a.example.com" },
        ];

        render(<Harness client={newClient()} />);

        await screen.findByText("a.example.com");
        expect(screen.getAllByText("a.example.com")).toHaveLength(1);
    });

    it("keeps text typed while an approval is pending", async () => {
        const user = userEvent.setup();

        let finish: () => void = () => {
            // Replaced once the approval is pending.
        };

        mocks.add.mockImplementation(
            () =>
                new Promise((resolve) => {
                    finish = () => {
                        resolve({ host: "x.example.com" });
                    };
                }),
        );

        render(<Harness client={newClient()} />);

        await screen.findByText("a.example.com");

        await user.clear(hostInput());
        await user.type(hostInput(), "x.example.com");
        await user.click(approveButton());
        // The approval reaches the mock after the click's own updates: flush them, rather than poll for the call.
        await act(async () => {
            await Promise.resolve();
        });
        expect(mocks.add).toHaveBeenCalledTimes(1);

        await user.clear(hostInput());
        await user.type(hostInput(), "y.example.com");
        await act(async () => {
            finish();
        });

        expect(hostInput().value).toBe("y.example.com");
    });

    it("loads the next page of approvals on request, and lists the rows of every page", async () => {
        const user = userEvent.setup();

        state.hostsByUser["user-a"] = [
            { createdAt: 1, host: "a.example.com" },
            { createdAt: 2, host: "b.example.com" },
        ];
        state.paged = true;

        render(<Harness client={newClient()} />);

        await screen.findByText("a.example.com");
        expect(screen.queryByText("b.example.com")).toBeNull();

        await user.click(screen.getByRole("button", { name: "Load more hosts" }));

        expect(await screen.findByText("b.example.com")).toBeTruthy();
        expect(screen.getByText("a.example.com")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Load more hosts" })).toBeNull();
    });

    it("offers Try again when the next page fails, and loads it on retry without asking for the same page twice", async () => {
        const user = userEvent.setup();

        state.hostsByUser["user-a"] = [
            { createdAt: 1, host: "a.example.com" },
            { createdAt: 2, host: "b.example.com" },
        ];
        state.paged = true;
        state.failPageTwo = 1;

        render(<Harness client={newClient()} />);

        await screen.findByText("a.example.com");
        await user.click(screen.getByRole("button", { name: "Load more hosts" }));

        await user.click(await screen.findByRole("button", { name: "Try again" }));

        expect(await screen.findByText("b.example.com")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Load more hosts" })).toBeNull();
    });

    it("keeps focus inside the card when a failed read leaves it unbound, where Try again is not shown", async () => {
        const user = userEvent.setup();

        state.hostsByUser["user-a"] = [
            { createdAt: 1, host: "a.example.com" },
            { createdAt: 2, host: "b.example.com" },
        ];
        state.paged = true;
        state.failPageTwo = 1;
        state.unbindOnFailure = true;

        render(<Harness client={newClient()} />);

        await screen.findByText("a.example.com");

        const loadMore = screen.getByRole("button", { name: "Load more hosts" });

        loadMore.focus();
        await user.click(loadMore);

        expect(await screen.findByText("Could not load approved hosts. Try again later.")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();

        // The error paragraph is a direct child of the card's content wrapper, the card's focus fallback.
        const contentWrapper = screen.getByText("Could not load approved hosts. Try again later.").closest('[tabindex="-1"]');

        expect(contentWrapper).not.toBeNull();
        expect(document.activeElement).toBe(contentWrapper);
    });

    it("points to Load more after a save only while a next page is waiting", async () => {
        const user = userEvent.setup();

        state.hostsByUser["user-a"] = [
            { createdAt: 1, host: "a.example.com" },
            { createdAt: 2, host: "b.example.com" },
        ];
        state.paged = true;

        render(<Harness client={newClient()} />);

        await screen.findByText("a.example.com");
        await user.clear(hostInput());
        await user.type(hostInput(), "x.example.com");
        await user.click(approveButton());

        expect(await screen.findByText(SAVED_X)).toBeTruthy();
        expect(screen.getByText(LOAD_MORE_GUIDANCE)).toBeTruthy();
        expect(screen.getByRole("button", { name: "Load more hosts" })).toBeTruthy();
    });

    it("gives no Load more guidance after a save when the last of several pages is complete", async () => {
        const user = userEvent.setup();

        state.hostsByUser["user-a"] = [
            { createdAt: 1, host: "a.example.com" },
            { createdAt: 2, host: "b.example.com" },
        ];
        state.paged = true;

        render(<Harness client={newClient()} />);

        await screen.findByText("a.example.com");
        await user.click(screen.getByRole("button", { name: "Load more hosts" }));
        await screen.findByText("b.example.com");

        await user.clear(hostInput());
        await user.type(hostInput(), "x.example.com");
        await user.click(approveButton());

        expect(await screen.findByText(SAVED_X)).toBeTruthy();
        expect(screen.queryByText(LOAD_MORE_GUIDANCE)).toBeNull();
        expect(screen.queryByRole("button", { name: "Load more hosts" })).toBeNull();
    });

    it("starts the list over when a later page's continuation moves on a window refocus", async () => {
        const user = userEvent.setup();

        state.hostsByUser["user-a"] = [
            { createdAt: 1, host: "a.example.com" },
            { createdAt: 2, host: "b.example.com" },
            { createdAt: 3, host: "c.example.com" },
        ];
        state.paged = true;
        state.pageTwoNext = "page-3";

        render(<Harness client={newClient()} />);

        await screen.findByText("a.example.com");
        await user.click(screen.getByRole("button", { name: "Load more hosts" }));
        await screen.findByText("b.example.com");
        await user.click(screen.getByRole("button", { name: "Load more hosts" }));
        await screen.findByText("c.example.com");

        // Page two now ends somewhere else: the third page no longer hangs off it.
        state.pageTwoNext = "page-3-moved";
        act(() => {
            returnToWindow();
        });

        await waitFor(() => {
            expect(screen.queryByText("c.example.com")).toBeNull();
        });
        expect(screen.queryByText("b.example.com")).toBeNull();
        expect(screen.getByRole("button", { name: "Load more hosts" })).toBeTruthy();
    });

    it("keeps focus on the Approve button while the approval runs and after it is saved", async () => {
        const user = userEvent.setup();

        render(<Harness client={newClient()} />);

        await screen.findByText("a.example.com");
        await user.clear(hostInput());
        await user.type(hostInput(), "x.example.com");

        const approve = approveButton();

        approve.focus();
        await user.click(approve);

        expect(await screen.findByText(SAVED_X)).toBeTruthy();
        expect(document.activeElement).toBe(approveButton());
    });

    it("drops the approval notice once a removal is confirmed", async () => {
        const user = userEvent.setup();

        render(<Harness client={newClient()} />);

        await screen.findByText("a.example.com");
        await user.clear(hostInput());
        await user.type(hostInput(), "x.example.com");
        await user.click(approveButton());
        await screen.findByText(SAVED_X);

        await user.click(screen.getByRole("button", { name: "Remove a.example.com" }));
        await user.click(screen.getByRole("button", { name: "Confirm removal of a.example.com" }));

        await waitFor(() => {
            expect(screen.queryByText(SAVED_X)).toBeNull();
        });
    });

    it("moves focus to the host field when a page reset closes the removal prompt that held it", async () => {
        const user = userEvent.setup();

        state.hostsByUser["user-a"] = [
            { createdAt: 1, host: "a.example.com" },
            { createdAt: 2, host: "b.example.com" },
            { createdAt: 3, host: "c.example.com" },
        ];
        state.paged = true;
        state.pageTwoNext = "page-3";

        render(<Harness client={newClient()} />);

        await screen.findByText("a.example.com");
        await user.click(screen.getByRole("button", { name: "Load more hosts" }));
        await screen.findByText("b.example.com");
        await user.click(screen.getByRole("button", { name: "Load more hosts" }));
        await screen.findByText("c.example.com");
        await user.click(screen.getByRole("button", { name: "Remove b.example.com" }));

        await waitFor(() => {
            expect(document.activeElement).toBe(screen.getByRole("button", { name: "Confirm removal of b.example.com" }));
        });

        state.pageTwoNext = "page-3-moved";
        act(() => {
            returnToWindow();
        });

        await waitFor(() => {
            expect(screen.queryByRole("button", { name: "Confirm removal of b.example.com" })).toBeNull();
        });
        // The prompt goes first and the focus moves an effect later.
        await waitFor(() => {
            expect(document.activeElement).toBe(hostInput());
        });
    });

    it("does not announce an approval after a removal that began while the list was still refreshing", async () => {
        const user = userEvent.setup();

        render(<Harness client={newClient()} />);

        await screen.findByText("a.example.com");

        let release = () => {};

        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the TypeScript lib of this project predates Promise.withResolvers
        state.listGate = new Promise<void>((resolve) => {
            release = resolve;
        });
        await user.clear(hostInput());
        await user.type(hostInput(), "x.example.com");
        await user.click(approveButton());

        await waitFor(() => {
            expect(mocks.add).toHaveBeenCalledTimes(1);
            expect((screen.getByRole("button", { name: "Remove a.example.com" }) as HTMLButtonElement).disabled).toBe(false);
        });
        await user.click(screen.getByRole("button", { name: "Remove a.example.com" }));
        await user.click(screen.getByRole("button", { name: "Confirm removal of a.example.com" }));
        await waitFor(() => {
            expect(mocks.remove).toHaveBeenCalledTimes(1);
        });

        await act(async () => {
            release();
        });
        await waitFor(() => {
            expect(screen.queryByRole("button", { name: "Confirm removal of a.example.com" })).toBeNull();
        });

        expect(screen.queryByText(SAVED_X)).toBeNull();
    });

    it("says the list is waiting for the network while the first page is paused offline", async () => {
        onlineManager.setOnline(false);

        try {
            render(<Harness client={newClient()} />);

            expect(await screen.findByText("You are offline. More hosts load when the connection returns.")).toBeTruthy();
            expect(screen.getByText("Loading approved hosts…")).toBeTruthy();
            expect(screen.queryByRole("button", { name: "Load more hosts" })).toBeNull();
        } finally {
            onlineManager.setOnline(true);
        }
    });

    it("moves focus to the list when a refresh shows the list is complete and removes the focused Load more", async () => {
        state.hostsByUser["user-a"] = [
            { createdAt: 1, host: "a.example.com" },
            { createdAt: 2, host: "b.example.com" },
        ];
        state.paged = true;

        render(<Harness client={newClient()} />);

        await screen.findByText("a.example.com");
        screen.getByRole("button", { name: "Load more hosts" }).focus();

        // The list is now one page: the read after the refocus has nothing more to offer.
        state.paged = false;
        act(() => {
            returnToWindow();
        });

        await waitFor(() => {
            expect(screen.queryByRole("button", { name: "Load more hosts" })).toBeNull();
        });
        expect(document.activeElement).toBe(screen.getByRole("list", { name: "Approved hosts" }));
    });

    it("moves focus from Load more to Try again when a background refresh fails and removes the button", async () => {
        state.hostsByUser["user-a"] = [
            { createdAt: 1, host: "a.example.com" },
            { createdAt: 2, host: "b.example.com" },
        ];
        state.paged = true;

        render(<Harness client={newClient()} />);

        await screen.findByText("a.example.com");
        screen.getByRole("button", { name: "Load more hosts" }).focus();

        state.failList = true;
        act(() => {
            returnToWindow();
        });

        const tryAgain = await screen.findByRole("button", { name: "Try again" });

        expect(screen.queryByRole("button", { name: "Load more hosts" })).toBeNull();
        await waitFor(() => {
            expect(document.activeElement).toBe(tryAgain);
        });
    });

    it("starts the list over from the first page when Try again meets a cursor the server refuses", async () => {
        const user = userEvent.setup();

        state.hostsByUser["user-a"] = [
            { createdAt: 1, host: "a.example.com" },
            { createdAt: 2, host: "b.example.com" },
        ];
        state.paged = true;
        state.failPageTwo = 1;
        state.failPageTwoWith = Object.assign(new Error("stale"), { data: { code: "INVALID_CURSOR" } });

        render(<Harness client={newClient()} />);

        await screen.findByText("a.example.com");
        await user.click(screen.getByRole("button", { name: "Load more hosts" }));

        const tryAgain = await screen.findByRole("button", { name: "Try again" });

        state.requests = [];
        await user.click(tryAgain);

        // The first page is read again, and the refused cursor is not sent a second time; Load more offers the fresh one.
        expect(await screen.findByRole("button", { name: "Load more hosts" })).toBeTruthy();
        expect(state.requests).toContain(null);
        expect(state.requests).not.toContain("page-2");
        expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    });

    it("does not list an account's hosts until the RPC client carries that account's token", async () => {
        state.hostsByUser["user-a"] = [{ createdAt: 1, host: "a.example.com" }];
        // The session already reads account A, but the RPC client still carries account B's bearer.
        state.rpcSubject = "user-b";

        const client = newClient();
        const { rerender } = render(<Harness client={client} />);

        expect(screen.getByText("Loading approved hosts…")).toBeTruthy();
        expect(screen.queryByText("a.example.com")).toBeNull();

        state.rpcSubject = "user-a";
        rerender(<Harness client={client} />);

        expect(await screen.findByText("a.example.com")).toBeTruthy();
    });

    it("does not show a refusal of an earlier host against the one the owner has typed since", async () => {
        const user = userEvent.setup();

        // The approval is refused only when the test says so, after the owner has typed a different host: the order is the test's, not a timer's.
        const gate: { refuse: (reason: unknown) => void } = {
            refuse: () => {
                // Replaced once the approval is pending.
            },
        };

        mocks.add.mockImplementation(
            () =>
                new Promise((_resolve, reject) => {
                    gate.refuse = reject;
                }),
        );

        render(<Harness client={newClient()} />);

        await screen.findByText("a.example.com");

        await user.clear(hostInput());
        await user.type(hostInput(), "first.example.com");
        await user.click(approveButton());
        await act(async () => {
            await Promise.resolve();
        });
        expect(mocks.add).toHaveBeenCalledTimes(1);

        await user.clear(hostInput());
        await user.type(hostInput(), "second.example.com");
        await act(async () => {
            gate.refuse(Object.assign(new Error("refused"), { data: { code: "HOST_LIMIT" } }));
        });

        expect(hostInput().value).toBe("second.example.com");
        // The refusal is of the earlier host: it is announced for the list, and the field stays valid.
        expect(await screen.findByText("This account has reached its limit of approved hosts. Remove one to approve another.")).toBeTruthy();
        expect(hostInput().getAttribute("aria-invalid")).toBeNull();
    });

    it("keeps the last list and says it could not be refreshed when the read after an approval fails", async () => {
        const user = userEvent.setup();

        render(<Harness client={newClient()} />);

        await screen.findByText("a.example.com");

        state.failList = true;
        await user.clear(hostInput());
        await user.type(hostInput(), "x.example.com");
        await user.click(approveButton());

        expect(await screen.findByText("Could not load approved hosts. Try again later.")).toBeTruthy();
        expect(screen.getByText("a.example.com")).toBeTruthy();
    });

    it("moves focus into the confirmation, and back to Remove when it is cancelled", async () => {
        const user = userEvent.setup();

        render(<Harness client={newClient()} />);

        await screen.findByText("a.example.com");

        const remove = screen.getByRole("button", { name: "Remove a.example.com" });

        remove.focus();
        await user.click(remove);

        const confirm = screen.getByRole("button", { name: "Confirm removal of a.example.com" });

        await waitFor(() => {
            expect(document.activeElement).toBe(confirm);
        });

        await user.click(screen.getByRole("button", { name: "Cancel" }));

        await waitFor(() => {
            expect(document.activeElement).toBe(screen.getByRole("button", { name: "Remove a.example.com" }));
        });
    });

    it("shows the translated message for a refusal it knows, and the fallback for any other", async () => {
        const user = userEvent.setup();

        mocks.add.mockRejectedValueOnce({ data: { code: "HOST_LIMIT" } });

        render(<Harness client={newClient()} />);

        await screen.findByText("a.example.com");

        await user.clear(hostInput());
        await user.type(hostInput(), "hooks.example.com");
        await user.click(approveButton());

        expect(await screen.findByText("This account has reached its limit of approved hosts. Remove one to approve another.")).toBeTruthy();

        mocks.add.mockRejectedValueOnce(new Error("Something unexpected"));
        await user.click(approveButton());

        expect(await screen.findByText("Could not approve the host. Try again.")).toBeTruthy();
    });

    it("names the displayed account in each host request", async () => {
        const user = userEvent.setup();

        render(<Harness client={newClient()} />);

        await screen.findByText("a.example.com");

        // The list RPC is told the account in its arguments, which is where the server reads it; the fake serves rows from them.
        expect(state.listArguments.length).toBeGreaterThan(0);
        expect(state.listArguments.every((arguments_) => arguments_.userId === "user-a")).toBe(true);

        await user.clear(hostInput());
        await user.type(hostInput(), "hooks.example.com");
        await user.click(approveButton());
        await waitFor(() => expect(mocks.add).toHaveBeenCalledWith({ host: "hooks.example.com", userId: "user-a" }));

        await user.click(screen.getByRole("button", { name: "Remove a.example.com" }));
        await user.click(screen.getByRole("button", { name: "Confirm removal of a.example.com" }));
        await waitFor(() => expect(mocks.remove).toHaveBeenCalledWith({ approvedAt: 1, host: "a.example.com", userId: "user-a" }));
    });

    it("closes the confirmation, says the host was already absent and keeps focus in the card when the server removes nothing", async () => {
        const user = userEvent.setup();

        mocks.remove.mockResolvedValue({ removed: false });
        render(<Harness client={newClient()} />);

        await screen.findByText("a.example.com");
        await user.click(screen.getByRole("button", { name: "Remove a.example.com" }));
        await user.click(screen.getByRole("button", { name: "Confirm removal of a.example.com" }));

        expect(await screen.findByText("This host was already absent, so nothing was removed.")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Confirm removal of a.example.com" })).toBeNull();
        await waitFor(() => expect(document.activeElement).toBe(hostInput()));
        expect(screen.getByRole("button", { name: "Remove a.example.com" })).toBeTruthy();
    });

    it("keeps the confirmation open on the newest approval the server reports, and removes the host on the next confirm", async () => {
        const user = userEvent.setup();

        mocks.remove.mockResolvedValueOnce({ approvedAt: 500, removed: false });
        render(<Harness client={newClient()} />);

        await screen.findByText("a.example.com");
        await user.click(screen.getByRole("button", { name: "Remove a.example.com" }));
        await user.click(screen.getByRole("button", { name: "Confirm removal of a.example.com" }));

        expect(await screen.findByText("This host was approved again since you opened this prompt. Confirm to remove that approval.")).toBeTruthy();
        expect(screen.getByRole("button", { name: "Confirm removal of a.example.com" })).toBeTruthy();

        mocks.remove.mockResolvedValueOnce({ removed: true });
        await user.click(screen.getByRole("button", { name: "Confirm removal of a.example.com" }));

        await waitFor(() => expect(mocks.remove).toHaveBeenLastCalledWith({ approvedAt: 500, host: "a.example.com", userId: "user-a" }));
        await waitFor(() => expect(screen.queryByRole("button", { name: "Confirm removal of a.example.com" })).toBeNull());
        expect(screen.queryByText("This host was approved again since you opened this prompt. Confirm to remove that approval.")).toBeNull();
    });

    it("keeps the host field valid when the server refuses a valid host, and still shows the refusal", async () => {
        const user = userEvent.setup();

        mocks.add.mockRejectedValueOnce({ data: { code: "HOST_LIMIT" } });

        render(<Harness client={newClient()} />);

        await screen.findByText("a.example.com");

        await user.clear(hostInput());
        await user.type(hostInput(), "hooks.example.com");
        await user.click(approveButton());

        const refusal = await screen.findByText("This account has reached its limit of approved hosts. Remove one to approve another.");

        expect(refusal).toBeTruthy();
        expect(hostInput().getAttribute("aria-invalid")).toBeNull();
        expect(hostInput().getAttribute("aria-describedby")?.split(" ")).not.toContain(refusal.id);
    });
});
