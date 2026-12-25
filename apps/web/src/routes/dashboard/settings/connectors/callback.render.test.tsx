import { render, waitFor } from "@testing-library/react";
import type { FC } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

const state = vi.hoisted(() => {
    return {
        completed: { kind: "connector", name: "Notion" } as { kind: "connector" | "mcp"; name: string; returnTo?: string },
        navigate: vi.fn(async () => {}),
    };
});

vi.mock("@neore/backend/api", () => {
    return { api: { connectors: { oauth: { completeConnectorOAuth: "complete" } } } };
});
vi.mock("sonner", () => {
    return { toast: { error: vi.fn(), success: vi.fn() } };
});
vi.mock("@/features/settings/lib/settings-link", () => {
    return {
        settingsLocation: (tab: string) => {
            return { params: {}, to: "/settings", tab };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useLunoraActionOptions: () => {
            return { mutationFn: async () => state.completed };
        },
    };
});
vi.mock("@tanstack/react-query", () => {
    return {
        useMutation: (options: { mutationFn: () => Promise<unknown> }) => {
            return { mutateAsync: options.mutationFn };
        },
    };
});
vi.mock("@tanstack/react-router", () => {
    return {
        createFileRoute: () => (options: { component: FC }) => {
            return {
                ...options,
                useSearch: () => {
                    return { code: "the-code", state: "the-state" };
                },
            };
        },
        useNavigate: () => state.navigate,
    };
});

const { Route } = (await import("./callback")) as unknown as { Route: { component: FC } };

const finish = async () => {
    const Callback = Route.component;

    render(<Callback />);

    await waitFor(() => {
        expect(state.navigate).toHaveBeenCalledTimes(1);
    });

    return (state.navigate.mock.calls[0] as unknown as [Record<string, unknown>])[0];
};

beforeEach(() => {
    state.navigate.mockClear();
    state.completed = { kind: "connector", name: "Notion" };
});

describe("the connector callback page", () => {
    it("goes back to the chat the sign-in started from", async () => {
        state.completed = { kind: "connector", name: "Notion", returnTo: "/chat/abc123" };

        await expect(finish()).resolves.toStrictEqual({ params: { threadId: "abc123" }, replace: true, to: "/chat/$threadId" });
    });

    it.each(["//evil.example", "https://evil.example/chat/abc", "/other", "/chat/../other"])(
        "never navigates to %s, whatever the answer says",
        async (returnTo) => {
            state.completed = { kind: "connector", name: "Notion", returnTo };

            const target = await finish();

            expect(target).toMatchObject({ replace: true, tab: "connectors" });
            expect(target).not.toHaveProperty("to", "/chat/$threadId");
        },
    );

    it("keeps its old way for a sign-in started from settings", async () => {
        await expect(finish()).resolves.toMatchObject({ replace: true, tab: "connectors" });
    });

    it("returns a sign-in to one of the person's own servers to the chat it started from", async () => {
        state.completed = { kind: "mcp", name: "Tools", returnTo: "/chat/abc123" };
        await expect(finish()).resolves.toStrictEqual({ params: { threadId: "abc123" }, replace: true, to: "/chat/$threadId" });
    });

    it("returns one that was started from its list to that list", async () => {
        state.completed = { kind: "mcp", name: "Tools" };
        await expect(finish()).resolves.toMatchObject({ replace: true, tab: "chat-mcp" });
    });
});
