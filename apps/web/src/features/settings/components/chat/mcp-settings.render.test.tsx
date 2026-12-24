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
        error: vi.fn(),
        save: vi.fn(async () => undefined),
        saved: { value: [] as object[] },
        signOut: vi.fn(async () => undefined),
        success: vi.fn(),
    };
});

const SERVER = { enabled: true, name: "Docs", protocol: "http" as const, url: "https://docs.example/mcp" };
const SIGN_IN = { accountLabel: "me@example.com", serverName: "Docs", serverUrl: SERVER.url, status: "connected" as const };
const DOCS_ROW = /docs\.example\/mcp/;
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
    return { toast: { error: calls.error, success: calls.success } };
});

vi.mock("@neore/backend/api", () => {
    return {
        api: {
            chat: { functions: { testMCPServerConnection: {} } },
            connectors: { mcp_servers: { signOutMcpServer: {}, startMcpServerOAuth: {} } },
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
                    mcp_servers: {
                        listMcpServerSignIns: {
                            queryKey: () => ["sign-ins"],
                            queryOptions: () => {
                                return { queryFn: async () => [SIGN_IN], queryKey: ["sign-ins"] };
                            },
                        },
                    },
                },
            };
        },
        useLunoraActionOptions: (reference: unknown) => {
            return { mutationFn: reference === undefined ? undefined : calls.signOut };
        },
    };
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
});

describe("saving an edited MCP server", () => {
    it("refuses an address with a login before it signs the person out, and saves nothing", async () => {
        const user = userEvent.setup();

        await openEditor(user);
        await typeUrl(user, WITH_LOGIN);
        await user.click(screen.getByRole("button", { name: "Update Server" }));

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
        await user.click(screen.getByRole("button", { name: "Update Server" }));

        await waitFor(() => {
            expect(calls.signOut).toHaveBeenCalledTimes(1);
        });
        expect(calls.save).toHaveBeenCalledTimes(1);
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
        await user.click(screen.getByRole("button", { name: "Update Server" }));

        await waitFor(() => {
            expect(calls.save).toHaveBeenCalledTimes(1);
        });
        expect(calls.error).not.toHaveBeenCalled();
    });
});
