/**
 * The composer's server list under a project's choice: it shows only the servers the project keeps, and the "all selected" test counts
 * only those, so a name saved for a server the project hides never turns a partial pick into "all".
 */
import { mcpServerKey } from "@neore/backend/bots/tool-selectors";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import ComposerMCPSelector from "./composer-mcp-selector";

const server = (name: string) => {
    return { enabled: true, name, protocol: "http" as const, url: `https://${name.toLowerCase()}.example/mcp` };
};
const KEY = (name: string) => mcpServerKey(`https://${name.toLowerCase()}.example/mcp`) ?? "";

const harness = vi.hoisted(() => {
    return {
        choice: null as string[] | null,
        names: [] as string[],
        selected: [] as string[][],
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatThread: () => {
            return { isNewThread: true, thread: undefined };
        },
    };
});

vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUserSettings: () => {
            return { data: {} };
        },
    };
});

vi.mock("@/features/chat/core/utils/new-chat-temporary", () => {
    return { newChatTemporaryFields: () => undefined };
});

vi.mock("@/features/chat/core/utils/mcp", () => {
    return { getServerFaviconUrl: () => undefined, getServerInitials: (name: string) => name.slice(0, 2) };
});

vi.mock("@/features/chat/core/stores/model-store", () => {
    const state = () => {
        return {
            mcpServerNames: harness.names,
            pendingSettings: { projectId: "p1" },
            setMCPServerNames: (names: string[]) => {
                harness.selected.push(names);
            },
        };
    };

    return {
        selectPendingSettings: (store: { pendingSettings: unknown }) => store.pendingSettings,
        useModelStore: (selector: (store: ReturnType<typeof state>) => unknown) => selector(state()),
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                auth: {
                    functions: {
                        getAIUserPreferences: {
                            queryOptions: () => {
                                return {
                                    queryFn: async () => {
                                        return { mcpServers: [server("Alpha"), server("Beta"), server("Xray")] };
                                    },
                                    queryKey: ["prefs"],
                                };
                            },
                        },
                    },
                },
                projects: {
                    tool_choice: {
                        getProjectToolChoice: {
                            queryOptions: () => {
                                return { queryFn: async () => harness.choice, queryKey: ["choice"] };
                            },
                        },
                    },
                },
            };
        },
    };
});

// The menu's own positioning and portal are not what is asserted: its items render in place.
vi.mock("@neore/ui/components/responsive-dropdown-menu", () => {
    return {
        DropdownMenu: ({ children }: { children: ReactNode }) => <div>{children}</div>,
        DropdownMenuContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
        DropdownMenuItem: ({ children, onClick }: { children: ReactNode; onClick?: () => void }) => (
            <button onClick={onClick} type="button">
                {children}
            </button>
        ),
        DropdownMenuTrigger: ({ render: trigger }: { render: ReactNode }) => <div>{trigger}</div>,
    };
});

vi.mock("@neore/ui/components/tooltip", () => {
    return {
        Tooltip: ({ children }: { children: ReactNode }) => <div>{children}</div>,
        TooltipContent: () => null,
        TooltipTrigger: ({ render: trigger }: { render: ReactNode }) => <div>{trigger}</div>,
    };
});

beforeEach(() => {
    harness.choice = null;
    harness.names = [];
    harness.selected = [];
});

const mount = () =>
    render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
            <ComposerMCPSelector />
        </QueryClientProvider>,
    );

describe("the composer's MCP server list under a project's choice", () => {
    it("lists every enabled server without a choice, and only the project's servers under one", async () => {
        mount();

        expect(await screen.findByText("Xray")).toBeTruthy();

        harness.choice = [KEY("Alpha"), KEY("Beta")];
        mount();

        await vi.waitFor(() => expect(screen.getAllByText("Alpha").length).toBeGreaterThan(0));
        // The second mount is the one narrowed: its list has no Xray, so only the first mount's copy remains.
        expect(screen.getAllByText("Xray")).toHaveLength(1);
    });

    it("does not count a name saved for a hidden server toward selecting everything shown", async () => {
        harness.choice = [KEY("Alpha"), KEY("Beta")];
        harness.names = ["Xray"];
        mount();

        const alpha = await screen.findByText("Alpha");

        await userEvent.setup().click(alpha);

        // Alpha and Beta are shown, Beta is not selected: the pick stays a pick, and the hidden Xray is not dropped from it.
        expect(harness.selected).toEqual([["Xray", "Alpha"]]);
    });

    it("resets to all once every shown server is selected, hidden names or not", async () => {
        harness.choice = [KEY("Alpha"), KEY("Beta")];
        harness.names = ["Xray", "Beta"];
        mount();

        await userEvent.setup().click(await screen.findByText("Alpha"));

        expect(harness.selected).toEqual([[]]);
    });
});
