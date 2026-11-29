// @vitest-environment jsdom
/* eslint-disable testing-library/no-node-access -- focus placement (document.activeElement) and the ids that aria-describedby names are what these tests assert */

/**
 * The approved-host card: what an account switch, an impersonated session, a removal in flight and a server refusal each show.
 * The list and both mutations are faked here; the server's own checks are pinned backend-side (`event-webhook-hosts.test.ts`).
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

interface Row {
    createdAt: number;
    host: string;
}

const state = vi.hoisted(() => {
    return {
        hostsByUser: {} as Record<string, Row[]>,
        impersonation: "self" as "impersonating" | "self" | "unknown",
        userId: "user-a" as string | undefined,
    };
});

const mocks = vi.hoisted(() => {
    return {
        add: vi.fn<(variables: { host: string }) => Promise<unknown>>(),
        remove: vi.fn<(variables: { host: string }) => Promise<unknown>>(),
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
                                return { mutationFn: (variables: { host: string }) => mocks.add(variables) };
                            },
                        },
                        listEventWebhookHosts: {
                            queryKey: () => listKey,
                            queryOptions: () => {
                                return {
                                    // The account is the last element of the key: a list is only ever fetched for its own account.
                                    queryFn: async ({ queryKey }: { queryKey: ReadonlyArray<unknown> }) => {
                                        return { hosts: state.hostsByUser[String(queryKey.at(-1))] ?? [] };
                                    },
                                    queryKey: listKey,
                                };
                            },
                        },
                        removeEventWebhookHost: {
                            mutationOptions: () => {
                                return { mutationFn: (variables: { host: string }) => mocks.remove(variables) };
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

const approveButton = () => screen.getByRole("button", { name: "Approve host" });
const hostInput = () => screen.getByRole("textbox", { name: "Approve a callback host" }) as HTMLInputElement;

describe("EventWebhookHostsCard", () => {
    beforeEach(() => {
        state.hostsByUser = {
            "user-a": [{ createdAt: 1, host: "a.example.com" }],
            "user-b": [{ createdAt: 2, host: "b.example.com" }],
        };
        state.impersonation = "self";
        state.userId = "user-a";
        mocks.add.mockReset().mockResolvedValue({ host: "x.example.com" });
        mocks.remove.mockReset().mockResolvedValue({ removed: true });
    });

    it("drops the previous account's list and any pending confirmation when the account changes", async () => {
        const client = newClient();
        const { rerender } = render(<Harness client={client} />);

        await screen.findByText("a.example.com");
        fireEvent.click(screen.getByRole("button", { name: "Remove a.example.com" }));
        expect(screen.getByRole("button", { name: "Confirm removal" })).toBeTruthy();

        state.userId = "user-b";
        rerender(<Harness client={client} />);

        // Until the new account's list arrives, the card shows loading, never the previous account's rows.
        expect(screen.getByText("Loading approved hosts…")).toBeTruthy();
        expect(screen.queryByText("a.example.com")).toBeNull();
        expect(screen.queryByRole("button", { name: "Confirm removal" })).toBeNull();

        await screen.findByText("b.example.com");
    });

    it("keeps Cancel and the other Remove buttons disabled while a removal is in flight", async () => {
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
        fireEvent.click(screen.getByRole("button", { name: "Remove a.example.com" }));
        fireEvent.click(screen.getByRole("button", { name: "Confirm removal" }));

        await waitFor(() => {
            expect((screen.getByRole("button", { name: "Cancel" }) as HTMLButtonElement).disabled).toBe(true);
        });
        expect((screen.getByRole("button", { name: "Remove c.example.com" }) as HTMLButtonElement).disabled).toBe(true);
    });

    it("marks the host field invalid for a host error, and keeps a removal error off the field", async () => {
        render(<Harness client={newClient()} />);

        await screen.findByText("a.example.com");

        fireEvent.change(hostInput(), { target: { value: "bad host!" } });
        fireEvent.click(approveButton());

        const hostError = await screen.findByText("A host name can contain only letters, digits, dots and hyphens.");

        expect(hostInput().getAttribute("aria-invalid")).toBe("true");
        expect(hostInput().getAttribute("aria-describedby")?.split(" ")).toContain(hostError.id);

        // A removal failure is reported in the list, and the host field stays valid.
        fireEvent.change(hostInput(), { target: { value: "" } });
        mocks.remove.mockRejectedValue({ data: { code: "ACCOUNT_MERGING" } });
        fireEvent.click(screen.getByRole("button", { name: "Remove a.example.com" }));
        fireEvent.click(screen.getByRole("button", { name: "Confirm removal" }));

        await screen.findByText("This account is being merged, so its hosts can't be changed right now.");
        expect(hostInput().getAttribute("aria-invalid")).toBeNull();
    });

    it("locks the controls and explains why while impersonating", async () => {
        state.impersonation = "impersonating";

        render(<Harness client={newClient()} />);

        await screen.findByText("a.example.com");

        expect(screen.getByText("Callback hosts can't be changed while impersonating.")).toBeTruthy();
        expect((screen.getByRole("button", { name: "Remove a.example.com" }) as HTMLButtonElement).disabled).toBe(true);
        expect((approveButton() as HTMLButtonElement).disabled).toBe(true);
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

        fireEvent.change(hostInput(), { target: { value: "x.example.com" } });
        fireEvent.click(approveButton());

        await waitFor(() => {
            expect(mocks.add).toHaveBeenCalledTimes(1);
        });

        fireEvent.change(hostInput(), { target: { value: "y.example.com" } });
        await act(async () => {
            finish();
        });

        await waitFor(() => {
            expect(hostInput().value).toBe("y.example.com");
        });
    });

    it("moves focus into the confirmation, and back to Remove when it is cancelled", async () => {
        render(<Harness client={newClient()} />);

        await screen.findByText("a.example.com");

        const remove = screen.getByRole("button", { name: "Remove a.example.com" });

        remove.focus();
        fireEvent.click(remove);

        const confirm = screen.getByRole("button", { name: "Confirm removal" });

        await waitFor(() => {
            expect(document.activeElement).toBe(confirm);
        });

        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

        await waitFor(() => {
            expect(document.activeElement).toBe(screen.getByRole("button", { name: "Remove a.example.com" }));
        });
    });

    it("shows the translated message for a refusal it knows, and the fallback for any other", async () => {
        mocks.add.mockRejectedValueOnce({ data: { code: "HOST_LIMIT" } });

        render(<Harness client={newClient()} />);

        await screen.findByText("a.example.com");

        fireEvent.change(hostInput(), { target: { value: "hooks.example.com" } });
        fireEvent.click(approveButton());

        expect(await screen.findByText("This account has reached its limit of approved hosts. Remove one to approve another.")).toBeTruthy();

        mocks.add.mockRejectedValueOnce(new Error("Something unexpected"));
        fireEvent.click(approveButton());

        expect(await screen.findByText("Could not approve the host. Try again.")).toBeTruthy();
    });
});
