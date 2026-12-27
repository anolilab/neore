// @vitest-environment jsdom

import type { ToolPart } from "@neore/chat-ui/types";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import ToolApproval from "./tool-approval";

// What `useQuery` answers, by query.
const { queries, refetch } = vi.hoisted(() => {
    const answers: Record<string, unknown> = {
        permissions: {
            builtIn: [
                { defaultMode: "auto", key: "builtin:webSearch", name: "webSearch" },
                { defaultMode: "ask", key: "builtin:imageGeneration", name: "imageGeneration" },
            ],
            overrides: {},
        },
        tools: [
            { description: "Search the web for information", name: "webSearch" },
            { description: "Generate images from text prompts", name: "imageGeneration" },
        ],
    };

    return { queries: answers, refetch: vi.fn() };
});

vi.mock("@lingui/react/macro", () => {
    return {
        Plural: ({ other, value }: { other: string; value: number }) => `${String(value)}${other.slice(1)}`,
        useLingui: () => {
            return {
                t: (strings: TemplateStringsArray | string, ...values: unknown[]) => {
                    if (typeof strings === "string") {
                        return strings;
                    }

                    return strings.map((chunk, index) => `${chunk}${String(values[index] ?? "")}`).join("");
                },
            };
        },
    };
});
vi.mock("@tanstack/react-query", () => {
    return {
        skipToken: Symbol("skip"),
        useMutation: () => {
            return { isPending: false, mutate: vi.fn() };
        },
        useQuery: ({ queryKey }: { queryKey?: string }) => {
            const data = queryKey === undefined ? undefined : queries[queryKey];

            return { data, isError: queryKey !== undefined && data === undefined, refetch };
        },
    };
});
vi.mock("@/features/auth/lib/auth-ui-provider", () => {
    return {
        useAuth: () => {
            return {
                hooks: {
                    useSession: () => {
                        return { data: { user: { id: "owner" } } };
                    },
                },
            };
        },
    };
});
const { viewer } = vi.hoisted(() => {
    return { viewer: { id: "owner" } };
});

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: viewer } };
        },
    };
});
vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatThread: () => {
            return { thread: { userId: "owner" }, threadId: "thread-1" };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            const query = (queryKey: string) => {
                return {
                    queryOptions: (args: unknown) => (typeof args === "symbol" ? {} : { queryKey }),
                };
            };

            return {
                skills: { functions: { getAvailableSkillTools: query("tools") } },
                sub_agents: { delegation_model: { getDelegationModel: query("delegationModel") } },
                chat: {
                    sidebar_agent: { describeArrangement: query("arrangement") },
                    connector_sign_in_request: { getConnectorSignInRequest: query("signInRequest") },
                    tool_permissions: {
                        getToolPermissionSettings: query("permissions"),
                        respondToToolApproval: {
                            mutationOptions: () => {
                                return {};
                            },
                        },
                    },
                },
            };
        },
    };
});
vi.mock("@/hooks/use-relay-flags", () => {
    return {
        useRelayFlag: () => {
            return { isChecking: false, isOn: false };
        },
    };
});
vi.mock("@/lib/toast", () => {
    return { showError: vi.fn() };
});

const FOR_AN_HOUR = /for 1 hour/;
const FOR_TODAY = /for today/;
const ALWAYS_ALLOW = /Always allow/;

const part = (type: string, input: unknown = {}): ToolPart =>
    ({ approval: { id: "approval-1" }, input, state: "approval-requested", type }) as unknown as ToolPart;

describe("tool approval card", () => {
    it("names the chats an arrangement moves by title, and waits for the titles before it can be approved", () => {
        const input = {
            moves: [
                { chatIds: ["c1", "c2"], move: "file", newCollection: { name: "Launch" } },
                { chatIds: ["c3", "gone"], move: "snooze" },
            ],
        };
        const approve = () => screen.getByRole<HTMLButtonElement>("button", { name: "Approve arrangeChats once" });
        const { unmount } = render(<ToolApproval part={part("tool-arrangeChats", input)} />);

        expect(approve().disabled).toBe(true);
        expect(screen.getByRole("alert").textContent).toContain("could not be loaded");
        unmount();

        queries["arrangement"] = {
            chats: [
                { id: "c1", isLocked: false, title: "Press release" },
                { id: "c2", isLocked: false, title: "Launch email" },
                { id: "c3", isLocked: true, title: "" },
            ],
            collections: [],
        };
        render(<ToolApproval part={part("tool-arrangeChats", input)} />);

        const list = screen.getByRole("region", { name: "Changes to your chats" });

        expect(approve().disabled).toBe(false);
        // Each arrangement is approved for its own chats: nothing allows the next one ahead.
        expect(screen.queryByRole("button", { name: ALWAYS_ALLOW })).toBeNull();
        expect(screen.queryByRole("button", { name: FOR_AN_HOUR })).toBeNull();
        expect(
            within(list)
                .getAllByRole("listitem")
                .map((item) => item.textContent),
        ).toEqual(["Press release", "Launch email", "Locked chat", "A chat that is no longer available"]);
        expect(list.textContent).toContain("Put in a new collection, “Launch”");
        expect(list.textContent).toContain("Snooze until you wake them");
        delete queries["arrangement"];
    });

    it("shows everything a new agent would store, and offers only Approve and Deny", () => {
        const input = { description: "Reviews diffs", instructions: "Review the diff I paste.", name: "Code reviewer", slug: "code-reviewer" };

        render(<ToolApproval part={part("tool-createAgent", input)} />);

        expect(screen.getByRole("region", { name: "Instructions" }).textContent).toBe(input.instructions);
        expect(screen.getByText("/code-reviewer")).toBeTruthy();
        expect(screen.queryByRole("button", { name: ALWAYS_ALLOW })).toBeNull();
        expect(screen.queryByRole("button", { name: FOR_AN_HOUR })).toBeNull();
    });

    it("shows the exact change an updateProject call makes, and offers only Approve and Deny", () => {
        const { unmount } = render(<ToolApproval part={part("tool-updateProject", { editInstructions: { newText: "Use spaces.", oldText: "Use tabs." } })} />);

        expect(screen.getByRole("region", { name: "Text to replace" }).textContent).toBe("Use tabs.");
        expect(screen.getByRole("region", { name: "New text" }).textContent).toBe("Use spaces.");
        expect(screen.queryByRole("button", { name: ALWAYS_ALLOW })).toBeNull();
        expect(screen.queryByRole("button", { name: FOR_AN_HOUR })).toBeNull();

        unmount();
        render(<ToolApproval part={part("tool-updateProject", { description: "", name: "Shop" })} />);

        expect(screen.getByText("Shop")).toBeTruthy();
        expect(screen.getByText("The description is removed.")).toBeTruthy();
    });

    it("offers the time-boxed choices for an ordinary tool", () => {
        render(<ToolApproval part={part("tool-mcp_Files__delete")} />);

        expect(screen.getByRole("button", { name: FOR_AN_HOUR })).toBeTruthy();
        expect(screen.getByRole("button", { name: FOR_TODAY })).toBeTruthy();
    });

    it("offers no Always allow for an MCP tool that sends, and keeps it for one that only reads posts", () => {
        const { unmount } = render(<ToolApproval part={part("tool-mcp_Mail__send_email")} />);

        expect(screen.queryByRole("button", { name: ALWAYS_ALLOW })).toBeNull();
        expect(screen.getByRole("button", { name: FOR_AN_HOUR })).toBeTruthy();

        unmount();
        render(<ToolApproval part={part("tool-mcp_Blog__get_post")} />);

        expect(screen.getByRole("button", { name: ALWAYS_ALLOW })).toBeTruthy();
    });

    it("names the model a delegation would run on when its role or skill has one of its own", () => {
        queries.delegationModel = "vendor/fast-model";

        const { unmount } = render(<ToolApproval part={part("tool-delegateToSubAgent", { role: "review", task: "Check it" })} />);

        expect(screen.getByRole("group", { name: 'Allow "delegateToSubAgent" to run on vendor/fast-model?' })).toBeTruthy();

        unmount();
        render(<ToolApproval part={part("tool-delegateToSubAgent", { task: "Check it" })} />);

        expect(screen.getByRole("group", { name: 'Allow "delegateToSubAgent"?' })).toBeTruthy();
    });

    it("offers neither for a device tool, whose call is approved again on the device", () => {
        render(<ToolApproval part={part("tool-device_abc123__fs_read")} />);

        expect(screen.getByRole("button", { name: ALWAYS_ALLOW })).toBeTruthy();
        expect(screen.queryByRole("button", { name: FOR_AN_HOUR })).toBeNull();
        expect(screen.queryByRole("button", { name: FOR_TODAY })).toBeNull();
    });

    it("names a new agent's extra tools and flags only those that run without asking", () => {
        const input = {
            additionalTools: ["webSearch", "imageGeneration"],
            description: "Reviews diffs",
            instructions: "Review the diff I paste.",
            name: "Code reviewer",
            slug: "code-reviewer",
        };

        render(<ToolApproval part={part("tool-createAgent", input)} />);

        const items = screen.getAllByRole("listitem");
        const itemOf = (label: string) => items.find((item) => item.textContent.includes(label));

        expect(itemOf("Search the web for information")?.textContent).toContain("May run without asking");
        expect(itemOf("Generate images from text prompts")?.textContent).not.toContain("May run without asking");
    });

    it("says the tool details failed to load, retries them and holds Approve", () => {
        const { tools } = queries;
        const input = { additionalTools: ["webSearch"], description: "d", instructions: "Review the diff.", name: "n", slug: "s" };

        delete queries.tools;
        render(<ToolApproval part={part("tool-createAgent", input)} />);
        queries.tools = tools;

        expect(screen.getByRole("alert").textContent).toContain("could not be loaded");
        expect(screen.getByRole<HTMLButtonElement>("button", { name: "Approve createAgent once" }).disabled).toBe(true);
        expect(screen.getByRole<HTMLButtonElement>("button", { name: "Deny createAgent" }).disabled).toBe(false);
        fireEvent.click(screen.getByRole("button", { name: "Try again" }));
        expect(refetch).toHaveBeenCalledTimes(1);
    });

    it("lists the memories a forget confirm deletes, and offers only Approve and Deny", () => {
        render(<ToolApproval part={part("tool-forget", { memories: [{ id: "m1", text: "User lives in Berlin" }] })} />);

        expect(screen.getByRole("list", { name: "Memories to forget" }).textContent).toContain("User lives in Berlin");
        expect(screen.getByRole("button", { name: "Approve forget once" })).toBeTruthy();
        expect(screen.getByRole("button", { name: "Deny forget" })).toBeTruthy();
        expect(screen.queryByRole("button", { name: ALWAYS_ALLOW })).toBeNull();
        expect(screen.queryByRole("button", { name: FOR_AN_HOUR })).toBeNull();
    });

    it("shows an id named twice once, and two memories with the same text as two rows, with no key warning", () => {
        const warn = vi.spyOn(console, "error").mockImplementation(() => undefined);

        try {
            render(
                <ToolApproval
                    part={part("tool-forget", {
                        memories: [
                            { id: "m1", text: "User lives in Berlin" },
                            { id: "m1", text: "User lives in Berlin" },
                            { id: "m2", text: "User likes tea" },
                            { id: "m3", text: "User likes tea" },
                        ],
                    })}
                />,
            );

            const rows = within(screen.getByRole("list", { name: "Memories to forget" })).getAllByRole("listitem");

            expect(rows.map((row) => row.textContent)).toStrictEqual(["User lives in Berlin", "User likes tea", "User likes tea"]);
            expect(warn.mock.calls.flat().join(" ")).not.toContain("same key");
        } finally {
            warn.mockRestore();
        }
    });

    it("shows a viewer who is not the owner how many memories wait, never what they say", () => {
        viewer.id = "guest";

        try {
            render(<ToolApproval part={part("tool-forget", { memories: [{ id: "m1", text: "User lives in Berlin" }] })} />);

            expect(screen.queryByText("User lives in Berlin")).toBeNull();
            expect(document.body.textContent).not.toContain("Berlin");
            expect(screen.getByText("1 memories are waiting for the chat owner to confirm.")).toBeTruthy();
            expect(screen.queryByRole("button", { name: "Approve forget once" })).toBeNull();
        } finally {
            viewer.id = "owner";
        }
    });

    it("shows a forget lookup that asks as any other call, with its time-boxed choices", () => {
        render(<ToolApproval part={part("tool-forget", { query: "User lives in Berlin" })} />);

        expect(screen.queryByRole("list", { name: "Memories to forget" })).toBeNull();
        expect(screen.getByRole("button", { name: ALWAYS_ALLOW })).toBeTruthy();
        expect(screen.getByRole("button", { name: FOR_AN_HOUR })).toBeTruthy();
    });

    describe("a file write whose content starts with a byte order mark", () => {
        const labelled = (type: string, serverName: string): ToolPart =>
            ({
                approval: { id: "approval-1" },
                callProviderMetadata: { neore: { mcpServerName: serverName, mcpToolName: "fs_write" } },
                input: { content: "\u{FEFF}hello", path: "a.txt" },
                state: "approval-requested",
                type,
            }) as unknown as ToolPart;

        it("is a file's for a computer's tool, which the card words like a server's: no warning, and Always allow is offered", () => {
            const { unmount } = render(<ToolApproval part={labelled("tool-device_ab12cd__fs_write", "My laptop")} />);

            expect(screen.queryByRole("alert")).toBeNull();
            expect(screen.getByRole("button", { name: ALWAYS_ALLOW })).toBeTruthy();
            unmount();
        });

        it("is words for a server's tool named the same: the warning shows, and Always allow is not offered", () => {
            const { unmount } = render(<ToolApproval part={labelled("tool-mcp_files__fs_write", "Files")} />);

            expect(screen.getByRole("alert").textContent).toContain("hidden characters");
            expect(screen.queryByRole("button", { name: ALWAYS_ALLOW })).toBeNull();
            unmount();
        });
    });
});
