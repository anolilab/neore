// @vitest-environment jsdom

/**
 * Editing a saved MCP server: re-pointing a signed-in server ends its sign-in, but an address that carries a login is refused,
 * so it must be refused BEFORE the sign-in is revoked, or the person is signed out with nothing saved.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import MCPSettings from "./mcp-settings";

const calls = vi.hoisted(() => {
    return {
        clients: { value: [] as object[] },
        error: vi.fn(),
        removeClient: vi.fn(async (_variables: object) => {
            return { deleted: true };
        }),
        save: vi.fn(async () => {
            return { endedAllows: [] as string[] };
        }),
        saveClient: vi.fn(async (_variables: object) => {
            return { hasSecret: false, updatedAt: 1 };
        }),
        saved: { value: [] as object[] },
        signIns: { value: [] as object[] },
        signOut: vi.fn(async () => undefined),
        start: vi.fn(async (_variables: object): Promise<object> => {
            return { kind: "redirect", url: "https://auth.example/authorize" };
        }),
        startReference: {},
        success: vi.fn(),
        warning: vi.fn(),
    };
});

const SERVER = { enabled: true, name: "Docs", protocol: "http" as const, url: "https://docs.example/mcp" };
const SIGN_IN = { accountLabel: "me@example.com", serverName: "Docs", serverUrl: SERVER.url, status: "connected" as const };
const DOCS_ROW = /docs\.example\/mcp/;
const SIGN_IN_BUTTON = /^Sign in\s?to Docs$/u;
const NEEDS_CLIENT_TEXT = /auth\.example does not register apps automatically/u;
const SAVED_CLIENT_TEXT = /OAuth client saved-client/u;
const ELEVEN_TOOLS_NOTICE = /: tool_1, .*tool_10, \+1 more\. Tasks and triggers run without .* Sign in to the server first\.$/u;
// Assembled here: an address with a login in it.
const WITH_LOGIN = ["https://name", ":", "value", "@docs.example/mcp"].join("");

vi.mock("@lingui/react/macro", () => {
    return {
        Plural: ({ other }: { other: string }) => other,
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("sonner", () => {
    return { toast: { error: calls.error, success: calls.success, warning: calls.warning } };
});

vi.mock("@neore/backend/api", () => {
    return {
        api: {
            chat: { functions: { testMCPServerConnection: {} } },
            connectors: { mcp_servers: { signOutMcpServer: {}, startMcpServerOAuth: calls.startReference } },
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useAction: () => async () => {
            return { ok: true, tools: [] };
        },
        useCRPC: () => {
            return {
                auth: {
                    functions: {
                        getAIUserPreferences: {
                            queryOptions: () => {
                                return {
                                    queryFn: async () => {
                                        return { mcpServers: calls.saved.value };
                                    },
                                    queryKey: ["preferences"],
                                };
                            },
                        },
                        updateAIUserPreferences: {
                            mutationOptions: () => {
                                return { mutationFn: calls.save };
                            },
                        },
                    },
                },
                connectors: {
                    mcp_oauth_clients: {
                        deleteMcpOAuthClient: {
                            mutationOptions: () => {
                                return { mutationFn: (variables: object) => calls.removeClient(variables) };
                            },
                        },
                        listMcpOAuthClients: {
                            queryKey: () => ["own-clients"],
                            queryOptions: () => {
                                return {
                                    queryFn: async () => {
                                        return { clients: calls.clients.value };
                                    },
                                    queryKey: ["own-clients"],
                                };
                            },
                        },
                        saveMcpOAuthClient: {
                            mutationOptions: () => {
                                return { mutationFn: (variables: object) => calls.saveClient(variables) };
                            },
                        },
                    },
                    mcp_servers: {
                        listMcpServerSignIns: {
                            queryKey: () => ["sign-ins"],
                            queryOptions: () => {
                                return { queryFn: async () => calls.signIns.value, queryKey: ["sign-ins"] };
                            },
                        },
                    },
                },
            };
        },
        useLunoraActionOptions: (reference: unknown) => {
            return { mutationFn: reference === calls.startReference ? (variables: object) => calls.start(variables) : calls.signOut };
        },
    };
});

vi.mock("@/components/copy-button", () => {
    return { default: () => null };
});

vi.mock("@/components/settings/settings-card", () => {
    return { default: ({ children }: { children: unknown }) => <div>{children as never}</div> };
});

vi.mock("./mcp-import-dialog", () => {
    return { default: () => null };
});

vi.mock("./mcp/server-catalog", () => {
    return { MCPServerCatalog: () => null };
});

vi.mock("./coding-agent-switch", () => {
    return { CodingAgentSwitch: () => null };
});

vi.mock("./trust-server-switch", () => {
    return { TrustServerSwitch: () => null };
});

const openEditor = async (user: ReturnType<typeof userEvent.setup>) => {
    render(
        <QueryClientProvider client={new QueryClient()}>
            <MCPSettings />
        </QueryClientProvider>,
    );

    await screen.findByLabelText("Sign out of Docs");
    await user.click(screen.getByRole("button", { name: DOCS_ROW }));
};

const typeUrl = async (user: ReturnType<typeof userEvent.setup>, url: string) => {
    const field = await screen.findByLabelText("URL");

    await user.clear(field);
    await user.type(field, url);
};

beforeEach(() => {
    vi.clearAllMocks();
    calls.saved.value = [SERVER];
    calls.clients.value = [];
    calls.signIns.value = [SIGN_IN];
});

describe("saving an edited MCP server", () => {
    it("refuses an address with a login before it signs the person out, and saves nothing", async () => {
        const user = userEvent.setup();

        await openEditor(user);
        await typeUrl(user, WITH_LOGIN);
        await user.click(screen.getByRole("button", { name: "Update server" }));

        await waitFor(() => {
            expect(calls.error).toHaveBeenCalledWith("Put the login in a header, not in the server URL");
        });
        expect(calls.signOut).not.toHaveBeenCalled();
        expect(calls.save).not.toHaveBeenCalled();
    });

    it("still ends the sign-in when the address changes to an ordinary one", async () => {
        const user = userEvent.setup();

        await openEditor(user);
        await typeUrl(user, "https://other.example/mcp");
        await user.click(screen.getByRole("button", { name: "Update server" }));

        await waitFor(() => {
            expect(calls.signOut).toHaveBeenCalledTimes(1);
        });
        expect(calls.save).toHaveBeenCalledTimes(1);
    });

    it("names the tools whose allow ended with the old address, which tasks and triggers now go without", async () => {
        const user = userEvent.setup();

        const tools = Array.from({ length: 11 }, (_, index) => `tool_${String(index + 1)}`);

        calls.save.mockResolvedValueOnce({ endedAllows: tools });
        await openEditor(user);
        await typeUrl(user, "https://other.example/mcp");
        await user.click(screen.getByRole("button", { name: "Update server" }));

        await waitFor(() => {
            expect(calls.warning).toHaveBeenCalledWith(
                "MCP server updated",
                expect.objectContaining({
                    description: expect.stringMatching(ELEVEN_TOOLS_NOTICE),
                    duration: Infinity,
                }),
            );
        });
        expect(calls.success).not.toHaveBeenCalled();
    });

    it("treats a save answered with nothing as saved", async () => {
        const user = userEvent.setup();

        calls.save.mockResolvedValueOnce(null as never);
        await openEditor(user);
        await typeUrl(user, "https://other.example/mcp");
        await user.click(screen.getByRole("button", { name: "Update server" }));

        await waitFor(() => {
            expect(calls.success).toHaveBeenCalledWith("MCP server updated");
        });
        expect(calls.error).not.toHaveBeenCalled();
    });

    it("points to Tool permissions when the answer to a move is lost: the save may have been made", async () => {
        const user = userEvent.setup();

        vi.spyOn(console, "error").mockImplementation(() => undefined);
        calls.save.mockRejectedValueOnce(new Error("connection lost"));
        await openEditor(user);
        await typeUrl(user, "https://other.example/mcp");
        await user.click(screen.getByRole("button", { name: "Update server" }));

        await waitFor(() => {
            expect(calls.error).toHaveBeenCalledWith(
                "Failed to save MCP server",
                expect.objectContaining({ description: expect.stringContaining("Check Tool permissions") }),
            );
        });
    });

    it("saves an unrelated edit of an older entry whose saved address already carries a login", async () => {
        const user = userEvent.setup();

        calls.saved.value = [{ ...SERVER, name: "Older", url: WITH_LOGIN }];
        render(
            <QueryClientProvider client={new QueryClient()}>
                <MCPSettings />
            </QueryClientProvider>,
        );
        await user.click(await screen.findByRole("button", { name: DOCS_ROW }));
        await user.click(screen.getByRole("button", { name: "Update server" }));

        await waitFor(() => {
            expect(calls.save).toHaveBeenCalledTimes(1);
        });
        expect(calls.error).not.toHaveBeenCalled();
    });
});

describe("a server that needs the person's own OAuth client", () => {
    const NEEDS_CLIENT = { authorizationServerHost: "auth.example", kind: "needs_client", redirectUri: "https://app.example/callback" };

    const signInFromRow = async (user: ReturnType<typeof userEvent.setup>) => {
        calls.signIns.value = [{ ...SIGN_IN, status: "expired" }];
        render(
            <QueryClientProvider client={new QueryClient()}>
                <MCPSettings />
            </QueryClientProvider>,
        );
        await user.click(await screen.findByRole("button", { name: SIGN_IN_BUTTON }));
    };

    it("opens the form, saves the client and starts the sign-in again", async () => {
        const user = userEvent.setup();

        calls.start.mockResolvedValueOnce(NEEDS_CLIENT);
        await signInFromRow(user);

        expect(await screen.findByText(NEEDS_CLIENT_TEXT)).toBeDefined();
        expect((screen.getByLabelText("Redirect URI to register") as HTMLInputElement).value).toBe("https://app.example/callback");

        await user.type(screen.getByLabelText("Client ID"), "my-client");
        await user.click(screen.getByRole("button", { name: "Save and continue" }));

        await waitFor(() => {
            expect(calls.saveClient).toHaveBeenCalledWith({ clientId: "my-client", serverName: "Docs" });
        });
        await waitFor(() => {
            expect(calls.start).toHaveBeenCalledTimes(2);
        });
    });

    it("starts again with the trust the person gave before being asked for a client", async () => {
        const user = userEvent.setup();

        calls.start.mockResolvedValueOnce({ authorizationServerHosts: ["auth.example"], kind: "confirm", mcpServerHost: "docs.example" });
        calls.start.mockResolvedValueOnce(NEEDS_CLIENT);
        await signInFromRow(user);
        await user.click(await screen.findByRole("button", { name: "I trust this server" }));

        await user.type(await screen.findByLabelText("Client ID"), "my-client");
        await user.click(screen.getByRole("button", { name: "Save and continue" }));

        await waitFor(() => {
            expect(calls.start).toHaveBeenCalledTimes(3);
        });
        expect(calls.start).toHaveBeenLastCalledWith({
            serverName: "Docs",
            trustAuthorizationServerHosts: ["auth.example"],
            trustedForServerHost: "docs.example",
        });
    });

    it("starts a fresh form when another server's sign-in answers while one is open", async () => {
        const user = userEvent.setup();
        let answer: ((value: object) => void) | undefined;
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the TypeScript lib of this package has no Promise.withResolvers
        const pending = new Promise<object>((resolve) => {
            answer = resolve;
        });

        calls.saved.value = [SERVER, { ...SERVER, name: "Other", url: "https://other.example/mcp" }];
        calls.clients.value = [{ clientId: "other-client", hasSecret: true, serverName: "Other", serverUrl: "https://other.example/mcp", updatedAt: 1 }];
        calls.signIns.value = [{ ...SIGN_IN, status: "expired" }];
        calls.start.mockImplementationOnce(async () => await pending);
        render(
            <QueryClientProvider client={new QueryClient()}>
                <MCPSettings />
            </QueryClientProvider>,
        );
        await user.click(await screen.findByRole("button", { name: SIGN_IN_BUTTON }));
        await user.click(await screen.findByRole("button", { name: "Edit the OAuth client of Other" }));
        await user.type(await screen.findByLabelText("Client secret (optional)"), "typed-for-other");

        answer?.(NEEDS_CLIENT);

        expect(await screen.findByText("Add an OAuth client for Docs")).toBeDefined();
        expect((screen.getByLabelText("Client ID") as HTMLInputElement).value).toBe("");
        expect((screen.getByLabelText("Client secret (optional)") as HTMLInputElement).value).toBe("");
    });

    it("starts no sign-in when the form is cancelled", async () => {
        const user = userEvent.setup();

        calls.start.mockResolvedValueOnce(NEEDS_CLIENT);
        await signInFromRow(user);
        await user.click(await screen.findByRole("button", { name: "Cancel" }));
        await waitFor(() => {
            expect(screen.queryByLabelText("Client ID")).toBeNull();
        });

        expect(calls.saveClient).not.toHaveBeenCalled();
        expect(calls.start).toHaveBeenCalledTimes(1);
    });
});

describe("a saved OAuth client in the server's row", () => {
    const CLIENT = { clientId: "saved-client", hasSecret: true, serverName: "Docs", serverUrl: SERVER.url, updatedAt: 1 };

    it("shows the client id and that a secret is saved, never the secret", async () => {
        calls.clients.value = [CLIENT];
        render(
            <QueryClientProvider client={new QueryClient()}>
                <MCPSettings />
            </QueryClientProvider>,
        );

        expect(await screen.findByText("OAuth client saved-client · secret saved")).toBeDefined();
    });

    it("shows nothing for a client saved for the server at another address", async () => {
        calls.clients.value = [{ ...CLIENT, serverUrl: "https://elsewhere.example/mcp" }];

        const client = new QueryClient();

        render(
            <QueryClientProvider client={client}>
                <MCPSettings />
            </QueryClientProvider>,
        );
        await screen.findByLabelText("Sign out of Docs");
        await waitFor(() => {
            expect(client.getQueryState(["own-clients"])?.status).toBe("success");
        });

        expect(screen.queryByText(SAVED_CLIENT_TEXT)).toBeNull();
    });

    it("edits it in the form with an empty secret field and does not start a sign-in", async () => {
        const user = userEvent.setup();

        calls.clients.value = [CLIENT];
        render(
            <QueryClientProvider client={new QueryClient()}>
                <MCPSettings />
            </QueryClientProvider>,
        );
        await user.click(await screen.findByRole("button", { name: "Edit the OAuth client of Docs" }));

        expect(((await screen.findByLabelText("Client ID")) as HTMLInputElement).value).toBe("saved-client");
        expect((screen.getByLabelText("Client secret (optional)") as HTMLInputElement).value).toBe("");

        await user.click(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => {
            expect(calls.saveClient).toHaveBeenCalledWith({ clientId: "saved-client", serverName: "Docs" });
        });
        await waitFor(() => {
            expect(calls.success).toHaveBeenCalledWith("OAuth client saved");
        });
        expect(calls.start).not.toHaveBeenCalled();
    });

    it("removes it and says a sign-in already made keeps working", async () => {
        const user = userEvent.setup();

        calls.clients.value = [CLIENT];
        render(
            <QueryClientProvider client={new QueryClient()}>
                <MCPSettings />
            </QueryClientProvider>,
        );
        await user.click(await screen.findByRole("button", { name: "Remove the OAuth client of Docs" }));

        await waitFor(() => {
            expect(calls.removeClient).toHaveBeenCalledWith({ serverName: "Docs" });
        });
        await waitFor(() => {
            expect(calls.success).toHaveBeenCalledWith("OAuth client removed. A sign-in you already have keeps working.");
        });
    });
});
