import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import ToolPermissionsSettings from "./tool-permissions-settings";

const SHOWN = `mcp:Files@${"a".repeat(32)}:delete`;
const NO_SERVERS = "No enabled MCP servers.";

const state = vi.hoisted(() => {
    return {
        grants: {} as Record<string, number>,
        listMcpTools: vi.fn(),
        preferences: vi.fn(),
        setToolPermission: vi.fn(async () => null),
    };
});

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { date: (date: Date) => date.toISOString() },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    const mutation = (mutationFunction: unknown) => {
        return {
            mutationOptions: () => {
                return { mutationFn: mutationFunction };
            },
        };
    };
    const query = (name: string, queryFunction: () => unknown) => {
        return {
            queryOptions: () => {
                return { queryFn: queryFunction, queryKey: [name] };
            },
        };
    };
    const crpc = {
        auth: { functions: { getAIUserPreferences: query("preferences", state.preferences) } },
        chat: {
            sensitive_terms_store: { setSensitiveTermsInMedia: mutation(vi.fn()) },
            tool_permissions: {
                getToolPermissionSettings: query("settings", () => {
                    return { builtIn: [], grants: state.grants, overrides: {} };
                }),
                revokeToolPermissionGrant: mutation(vi.fn()),
                setAutoApproveLowRisk: mutation(vi.fn()),
                setToolPermission: mutation(state.setToolPermission),
            },
        },
    };

    return { useAction: () => state.listMcpTools, useCRPC: () => crpc };
});

vi.mock("@/features/auth/hooks/use-effective-setting", () => {
    return {
        useEffectiveSetting: () => {
            return { note: () => undefined, readOnly: () => false, value: () => false };
        },
    };
});

vi.mock("./new-chat-permission-mode-setting", () => {
    return { default: () => null };
});

const show = (): QueryClient => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

    render(
        <QueryClientProvider client={client}>
            <ToolPermissionsSettings />
        </QueryClientProvider>,
    );

    return client;
};

const savedAt = (url: string) => {
    return { mcpServers: [{ enabled: true, name: "Files", url }] };
};

describe("ToolPermissionsSettings", () => {
    beforeEach(() => {
        vi.clearAllMocks();
        state.grants = {};
        state.preferences.mockResolvedValue(savedAt("https://files.example/mcp"));
        state.listMcpTools.mockResolvedValue({
            servers: [
                {
                    error: null,
                    name: "Files",
                    tools: [{ alwaysAsks: false, defaultMode: "ask", destructive: true, key: SHOWN, name: "delete", readOnly: false }],
                },
            ],
        });
    });

    it.each([
        ["the server's present address", SHOWN],
        ["another address, or for a server of the same name", `mcp:Files@${"b".repeat(32)}:delete`],
    ])("sends Ask, though it is pressed already, while an allow given under %s runs", async (_case, key) => {
        state.grants = { [key]: Date.now() + 3_600_000 };
        show();

        await userEvent.click(await screen.findByRole("button", { name: "Ask for delete" }));

        await waitFor(() => expect(state.setToolPermission).toHaveBeenCalledOnce());
        expect(state.setToolPermission).toHaveBeenCalledWith({ key: SHOWN, mode: null }, expect.anything());
    });

    it("sends nothing for the pressed mode when only another tool is allowed", async () => {
        state.grants = { [`mcp:Files@${"a".repeat(32)}:write`]: Date.now() + 3_600_000 };
        show();

        await userEvent.click(await screen.findByRole("button", { name: "Ask for delete" }));

        expect(state.setToolPermission).not.toHaveBeenCalled();
    });

    it("names a timed allow's server and tool, a colon in either included", async () => {
        state.grants = { [`mcp:Files: work@${"a".repeat(32)}:read:all`]: Date.now() + 3_600_000 };
        show();

        await expect(screen.findByRole("button", { name: "Revoke the allow for read:all on Files: work" })).resolves.toBeDefined();
    });

    it("does not say that there are no servers while the saved ones load", async () => {
        let isAnswered = false;

        state.preferences.mockImplementation(async () => {
            await vi.waitUntil(() => isAnswered);

            return { mcpServers: [] };
        });
        state.listMcpTools.mockResolvedValue({ servers: [] });
        show();

        await screen.findByText("Built-in tools");
        expect(screen.queryByText(NO_SERVERS)).toBeNull();

        isAnswered = true;
        await expect(screen.findByText(NO_SERVERS)).resolves.toBeDefined();
    });

    it("lists the tools again once a server's address changed", async () => {
        const client = show();

        await screen.findByRole("button", { name: "Ask for delete" });
        client.setQueryData(["preferences"], savedAt("https://moved.example/mcp"));

        await waitFor(() => expect(state.listMcpTools).toHaveBeenCalledTimes(2));
    });
});
