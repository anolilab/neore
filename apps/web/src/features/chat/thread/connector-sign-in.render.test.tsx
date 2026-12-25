import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

const backend = vi.hoisted(() => {
    return {
        afterFirstPaint: true,
        connectors: [] as { kind: "error" | "signed_out"; name: string; slug: string; source?: "server" }[],
        flag: true,
        reads: 0,
        openedSettings: [] as string[],
        serverAnswer: { kind: "redirect", url: "https://notes.example/authorize" } as Record<string, unknown>,
        started: [] as { connectorSlug: string; returnTo?: string }[],
        startedServers: [] as Record<string, unknown>[],
        threadOwner: "user-a",
        turned: [] as { kind: string; name: string; off: boolean; threadId: string }[],
        userId: "user-a",
        off: [] as string[],
    };
});

vi.mock("@neore/backend/api", () => {
    return { api: { connectors: { mcp_servers: { startMcpServerOAuth: "startServer" }, oauth: { startConnectorOAuth: "start" } } } };
});
vi.mock("sonner", () => {
    return { toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() } };
});
vi.mock("@/components/settings/settings-link", () => {
    return {
        useOpenSettings: () => (tab: string) => {
            backend.openedSettings.push(tab);
        },
    };
});
vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: backend.userId } } };
        },
    };
});
vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatThread: () => {
            return { thread: { disabledConnectors: backend.off, userId: backend.threadOwner }, threadId: "thread-1" };
        },
    };
});
vi.mock("@/hooks/use-after-first-paint", () => {
    return { default: () => backend.afterFirstPaint };
});
vi.mock("@/hooks/use-relay-flags", () => {
    return {
        useRelayFlag: () => {
            return { isChecking: backend.flag === undefined, isOn: backend.flag === true };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                chat: {
                    functions: { getThread: { queryKey: () => ["thread"] } },
                    thread_servers: {
                        setThreadServerOff: {
                            mutationOptions: () => {
                                return {
                                    mutationFn: async (args: { kind: string; name: string; off: boolean; threadId: string }) => {
                                        backend.turned.push(args);
                                        backend.off = args.off
                                            ? [...backend.off, `${args.kind}:${args.name}`]
                                            : backend.off.filter((entry) => entry !== `${args.kind}:${args.name}`);

                                        return null;
                                    },
                                };
                            },
                        },
                    },
                },
                connectors: {
                    user_connectors: {
                        listConnectorCatalog: {
                            queryOptions: () => {
                                return { queryFn: async () => [], queryKey: ["catalog"] };
                            },
                        },
                    },
                    signed_out: {
                        listMySignedOutConnectors: {
                            queryOptions: () => {
                                return {
                                    queryFn: async () => {
                                        backend.reads += 1;

                                        return backend.connectors;
                                    },
                                    queryKey: ["signed-out"],
                                };
                            },
                        },
                    },
                },
            };
        },
        useLunoraActionOptions: (reference: string) => {
            if (reference === "startServer") {
                return {
                    mutationFn: async (args: Record<string, unknown>) => {
                        backend.startedServers.push(args);

                        return "trustAuthorizationServerHosts" in args ? { kind: "redirect", url: "https://notes.example/authorize" } : backend.serverAnswer;
                    },
                };
            }

            return {
                mutationFn: async (args: { connectorSlug: string; returnTo?: string }) => {
                    backend.started.push(args);

                    return { url: "https://provider.example/authorize" };
                },
            };
        },
    };
});

const { default: ConnectorSignInNotice } = await import("./connector-sign-in-notice");
const { default: ConnectorStateCard } = await import("./connector-state-card");

const assign = vi.fn();

const withClient = (children: ReactNode) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
};

const NOTION = { kind: "signed_out" as const, name: "Notion", slug: "notion" };
const LINEAR = { kind: "error" as const, name: "Linear", slug: "linear" };

beforeEach(() => {
    backend.afterFirstPaint = true;
    backend.connectors = [];
    backend.flag = true;
    backend.reads = 0;
    backend.openedSettings = [];
    backend.serverAnswer = { kind: "redirect", url: "https://notes.example/authorize" };
    backend.started = [];
    backend.startedServers = [];
    backend.off = [];
    backend.threadOwner = "user-a";
    backend.turned = [];
    backend.userId = "user-a";
    assign.mockClear();
    vi.stubGlobal("location", { assign, pathname: "/chat/thread-1" });
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe("the sign-in notice above the composer", () => {
    it("names each connector that needs signing in, by what happened to it", async () => {
        backend.connectors = [NOTION, LINEAR];
        render(withClient(<ConnectorSignInNotice />));

        expect(await screen.findByText("Notion needs you to sign in again")).toBeTruthy();
        expect(screen.getByText("Linear could not be reached")).toBeTruthy();
        expect(screen.getAllByRole("button")).toHaveLength(2);
    });

    it("starts the sign-in with the chat's own path as the way back, and leaves for the provider", async () => {
        backend.connectors = [NOTION];
        render(withClient(<ConnectorSignInNotice />));

        await userEvent.click(await screen.findByRole("button", { name: "Sign in to Notion" }));

        await waitFor(() => {
            expect(assign).toHaveBeenCalledWith("https://provider.example/authorize");
        });
        expect(backend.started).toStrictEqual([{ connectorSlug: "notion", returnTo: "/chat/thread-1" }]);
    });

    it("asks for no way back from a page that is not a chat", async () => {
        vi.stubGlobal("location", { assign, pathname: "/dashboard/settings" });
        backend.connectors = [NOTION];
        render(withClient(<ConnectorSignInNotice />));

        await userEvent.click(await screen.findByRole("button", { name: "Sign in to Notion" }));

        await waitFor(() => {
            expect(backend.started).toStrictEqual([{ connectorSlug: "notion" }]);
        });
    });

    it("shows nothing, and reads nothing, while the rollout flag is off or first paint is not over", async () => {
        backend.connectors = [NOTION];
        backend.flag = false;

        const { container, rerender } = render(withClient(<ConnectorSignInNotice />));

        expect(container.textContent).toBe("");

        backend.flag = true;
        backend.afterFirstPaint = false;
        rerender(withClient(<ConnectorSignInNotice />));

        expect(container.textContent).toBe("");
        expect(backend.reads).toBe(0);
    });

    it("shows nothing when every connector is signed in", async () => {
        const { container } = render(withClient(<ConnectorSignInNotice />));

        await waitFor(() => {
            expect(backend.reads).toBe(1);
        });
        expect(container.textContent).toBe("");
    });
});

describe("the card under a reply", () => {
    it("offers to sign in to a connector the reply's run could not use, to the person it was written for", async () => {
        backend.connectors = [NOTION];
        render(withClient(<ConnectorStateCard parts={[NOTION]} replyUserId="user-a" />));

        expect(await screen.findByText("Notion needs you to sign in again")).toBeTruthy();
        expect(screen.getByRole("button", { name: "Sign in to Notion" })).toBeTruthy();
    });

    it("turns into a line that says it is signed in once the connector is no longer in the list", async () => {
        backend.connectors = [];
        render(withClient(<ConnectorStateCard parts={[NOTION]} replyUserId="user-a" />));

        expect(await screen.findByText("Notion is signed in again")).toBeTruthy();
        expect(screen.queryByRole("button")).toBeNull();
    });

    it("reads the list again when it appears, so a connector the run has just signed out is not shown as signed in from an older read", async () => {
        const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });

        // The composer's notice read the list while the connector was still usable, and the run signed it out since.
        const view = render(
            <QueryClientProvider client={client}>
                <ConnectorSignInNotice />
            </QueryClientProvider>,
        );

        await waitFor(() => {
            expect(backend.reads).toBe(1);
        });
        view.unmount();
        backend.connectors = [NOTION];

        render(
            <QueryClientProvider client={client}>
                <ConnectorStateCard parts={[NOTION]} replyUserId="user-a" />
            </QueryClientProvider>,
        );

        expect(await screen.findByRole("button", { name: "Sign in to Notion" })).toBeTruthy();
        expect(screen.queryByText("Notion is signed in again")).toBeNull();
    });

    it("is hidden while the rollout flag is off for the person, though the reply carries the note", async () => {
        backend.connectors = [NOTION];
        backend.flag = false;

        const { container } = render(withClient(<ConnectorStateCard parts={[NOTION]} replyUserId="user-a" />));

        expect(container.textContent).toBe("");
    });

    it("is shown to nobody but the person the reply was written for", async () => {
        backend.connectors = [NOTION];

        const { container } = render(withClient(<ConnectorStateCard parts={[NOTION]} replyUserId="user-b" />));

        expect(container.textContent).toBe("");
    });

    it("says what the reply recorded for each connector, a failing one apart from a signed-out one", async () => {
        backend.connectors = [NOTION, LINEAR];
        render(withClient(<ConnectorStateCard parts={[NOTION, LINEAR]} replyUserId="user-a" />));

        expect(await screen.findByText("Notion needs you to sign in again")).toBeTruthy();
        expect(screen.getByText("Linear could not be reached")).toBeTruthy();
    });
});

describe("a server the person added themselves", () => {
    const WIKI = { kind: "signed_out" as const, name: "Our wiki", slug: "Our wiki", source: "server" as const };

    const signIn = async (): Promise<void> => {
        backend.connectors = [WIKI];
        render(withClient(<ConnectorSignInNotice />));
        await userEvent.click(await screen.findByRole("button", { name: "Sign in to Our wiki" }));
    };

    it("is signed in to by its own name, with the chat's path as the way back", async () => {
        await signIn();
        await waitFor(() => expect(assign).toHaveBeenCalledWith("https://notes.example/authorize"));
        expect(backend.startedServers).toStrictEqual([{ returnTo: "/chat/thread-1", serverName: "Our wiki" }]);
        expect(backend.started).toStrictEqual([]);
    });

    it("asks for trust, naming both sites, before a sign-in on another site, and starts nothing when it is refused", async () => {
        backend.serverAnswer = { authorizationServerHosts: ["login.other.example"], kind: "confirm", mcpServerHost: "notes.example" };
        await signIn();

        const text = await screen.findByText("asks you to sign in at login.other.example", { exact: false });

        expect(text.textContent).toContain("Our wiki (notes.example)");
        await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
        expect(assign).not.toHaveBeenCalled();
        expect(backend.startedServers).toHaveLength(1);

        await userEvent.click(await screen.findByRole("button", { name: "Sign in to Our wiki" }));
        await userEvent.click(await screen.findByRole("button", { name: "I trust this server" }));
        await waitFor(() => expect(assign).toHaveBeenCalledWith("https://notes.example/authorize"));
        expect(backend.startedServers.at(-1)).toStrictEqual({
            returnTo: "/chat/thread-1",
            serverName: "Our wiki",
            trustAuthorizationServerHosts: ["login.other.example"],
            trustedForServerHost: "notes.example",
        });
    });

    it("opens the server list in Settings when it needs an OAuth client of the person's own", async () => {
        backend.serverAnswer = { authorizationServerHost: "notes.example", kind: "needs_client", redirectUri: "https://app/callback" };
        await signIn();
        await waitFor(() => expect(backend.openedSettings).toStrictEqual(["chat-mcp"]));
        expect(assign).not.toHaveBeenCalled();
    });

    it("is told apart from a connector of the same word, and turned off for the chat as a server", async () => {
        backend.connectors = [{ ...WIKI, slug: "notion" }];
        render(withClient(<ConnectorStateCard parts={[NOTION, { ...WIKI, slug: "notion" }]} replyUserId="user-a" />));

        // The connector is signed in again; the server of that name is not.
        expect(await screen.findByText("Notion is signed in again")).toBeTruthy();
        await userEvent.click(screen.getByRole("button", { name: "Turn off Our wiki for this chat" }));
        await waitFor(() => expect(backend.turned).toStrictEqual([{ kind: "server", name: "notion", off: true, threadId: "thread-1" }]));
    });
});

describe("leaving a connector out of this chat", () => {
    it("offers it beside the sign-in, to the chat's owner, and turns the connector off for the chat", async () => {
        backend.connectors = [NOTION];
        render(withClient(<ConnectorStateCard parts={[NOTION]} replyUserId="user-a" />));

        await userEvent.click(await screen.findByRole("button", { name: "Turn off Notion for this chat" }));

        await waitFor(() => {
            expect(backend.turned).toStrictEqual([{ kind: "connector", name: "notion", off: true, threadId: "thread-1" }]);
        });
    });

    it("says the connector is turned off for the chat, with the way back, once the chat's list names it", async () => {
        backend.connectors = [NOTION];
        backend.off = ["connector:notion"];
        render(withClient(<ConnectorStateCard parts={[NOTION]} replyUserId="user-a" />));

        expect(await screen.findByText("Notion is turned off for this chat")).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Sign in to Notion" })).toBeNull();

        await userEvent.click(screen.getByRole("button", { name: "Turn Notion back on for this chat" }));

        await waitFor(() => {
            expect(backend.turned).toStrictEqual([{ kind: "connector", name: "notion", off: false, threadId: "thread-1" }]);
        });
    });

    it("does not offer it in a chat that is not the signed-in person's own: the owner alone changes the list", async () => {
        backend.connectors = [NOTION];
        backend.threadOwner = "user-b";
        render(withClient(<ConnectorStateCard parts={[NOTION]} replyUserId="user-a" />));

        expect(await screen.findByRole("button", { name: "Sign in to Notion" })).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Turn off Notion for this chat" })).toBeNull();
    });

    it("offers nothing above the composer: only the card under a reply turns a connector off", async () => {
        backend.connectors = [NOTION];
        render(withClient(<ConnectorSignInNotice />));

        expect(await screen.findByRole("button", { name: "Sign in to Notion" })).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Turn off Notion for this chat" })).toBeNull();
    });
});
