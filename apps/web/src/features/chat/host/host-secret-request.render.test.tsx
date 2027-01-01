// @vitest-environment jsdom

import { QueryClient, QueryClientProvider, skipToken } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import HostSecretRequest from "./host-secret-request";

const SECRET = "typed by the person";

const { answer, request } = vi.hoisted(() => {
    return {
        answer: vi.fn(async (_variables: unknown): Promise<{ outcome: string }> => {
            return { outcome: "saved" };
        }),
        request: { current: null as unknown },
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                t: (strings: TemplateStringsArray, ...values: unknown[]) => strings.map((chunk, index) => `${chunk}${String(values[index] ?? "")}`).join(""),
            };
        },
    };
});
vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatThread: () => {
            return { threadId: "t1" };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    const query = (key: string, read: () => unknown) => {
        return {
            queryOptions: (args: unknown) => {
                return { queryFn: args === skipToken ? skipToken : async () => read(), queryKey: [key] };
            },
        };
    };

    return {
        useCRPC: () => {
            return {
                acp: {
                    secret_requests: {
                        answerHostSecretRequest: {
                            mutationOptions: () => {
                                return { mutationFn: answer };
                            },
                        },
                        getHostSecretRequest: query("request", () => request.current),
                    },
                },
                auth: {
                    functions: {
                        getAIUserPreferences: query("preferences", () => {
                            return { mcpServers: [{ name: "Tracker", url: "https://tracker.example/mcp?token=hidden" }] };
                        }),
                    },
                },
            };
        },
    };
});

const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });

const draw = () => {
    client.clear();

    return render(
        <QueryClientProvider client={client}>
            <HostSecretRequest agent="Claude Code" threadId="t1" unlockProof={undefined} />
        </QueryClientProvider>,
    );
};

beforeEach(() => {
    answer.mockClear();
    request.current = { asked: { label: "Tracker token", use: { header: "Authorization", kind: "mcp_header", server: "Tracker" } }, id: "r1", leftMs: 60_000 };
});

describe("a secret a coding agent asks for", () => {
    it("shows what it is and where it goes, and sends what is typed there alone", async () => {
        const { container } = draw();

        await userEvent.type(await screen.findByLabelText("Tracker token", { selector: "input" }), SECRET);
        expect(await screen.findByText("https://tracker.example/mcp", { exact: false })).toBeTruthy();
        expect(screen.getByText("never sent to your computer", { exact: false })).toBeTruthy();
        expect(container.textContent).not.toContain("hidden");
        await userEvent.click(screen.getByRole("button", { name: "Save" }));

        await waitFor(() => expect(answer).toHaveBeenCalledTimes(1));
        expect(answer.mock.calls[0]?.[0]).toEqual({
            answers: [{ expectedUrl: "https://tracker.example/mcp?token=hidden", value: SECRET }],
            id: "r1",
            threadId: "t1",
            unlockProof: undefined,
        });
        expect(screen.queryByDisplayValue(SECRET)).toBeNull();
        expect(await screen.findByText("Saved")).toBeTruthy();
        // No copy of it outlives the call, in the page or in the cache.
        expect(
            JSON.stringify(
                client
                    .getMutationCache()
                    .getAll()
                    .map((mutation) => mutation.state.variables),
            ),
        ).not.toContain(SECRET);
    });

    it("declines with no value, and says so when the request had run out", async () => {
        draw();
        await userEvent.click(await screen.findByRole("button", { name: "Decline" }));
        await waitFor(() => expect(answer).toHaveBeenCalledWith(expect.objectContaining({ answers: null, id: "r1" }), expect.anything()));

        answer.mockResolvedValueOnce({ outcome: "closed" });
        request.current = { asked: { label: "OpenAI key", use: { kind: "provider_key", provider: "openai" } }, id: "r2", leftMs: 60_000 };
        draw();
        await userEvent.type(await screen.findByLabelText("OpenAI key", { selector: "input" }), SECRET);
        await userEvent.click(screen.getAllByRole("button", { name: "Save" }).at(-1)!);
        expect(await screen.findByText("nothing was saved", { exact: false })).toBeTruthy();
    });

    it("goes once it ran out, which the server does not tell", async () => {
        request.current = { asked: { label: "OpenAI key", use: { kind: "provider_key", provider: "openai" } }, id: "r3", leftMs: 30 };
        draw();
        await waitFor(() => expect(screen.queryByText("OpenAI key")).toBeNull());
    });

    it("is not there when nothing is asked for", async () => {
        request.current = null;

        const { container } = draw();

        await waitFor(() => expect(client.getQueryState(["request"])?.status).toBe("success"));
        expect(container.textContent).toBe("");
    });
});
