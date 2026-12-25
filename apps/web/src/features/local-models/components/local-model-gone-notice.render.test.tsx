import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import LocalModelGoneNotice from "./local-model-gone-notice";

const mocks = vi.hoisted(() => {
    return {
        changeModel: vi.fn(async () => undefined),
        listLocalModels: vi.fn<() => Promise<string[]>>(),
        model: "custom:ollama/llama3.2",
        saveProvider: vi.fn(async () => {
            return { id: "ollama" };
        }),
    };
});
const provider = {
    baseUrl: "http://localhost:11434/v1",
    enabled: true,
    hasApiKey: false,
    id: "ollama",
    models: [{ id: "llama3.2" }],
    name: "Ollama",
    supportsTools: false,
    type: "local-browser",
};

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@/features/chat/core/hooks/use-current-model", () => {
    return { default: () => mocks.model };
});
vi.mock("@/features/chat/model-settings/use-model-combobox", () => {
    return {
        default: () => {
            return { changeModel: mocks.changeModel };
        },
    };
});
vi.mock("@/features/chat/model-settings/agent-switch-confirm-dialog", () => {
    return { default: () => null };
});
vi.mock("../hooks/use-local-model-turn", () => {
    return {
        useLocalModelTarget: () =>
            mocks.model.startsWith("custom:") ? { baseUrl: provider.baseUrl, modelId: "llama3.2", providerId: "ollama", providerName: "Ollama" } : undefined,
    };
});
vi.mock("../lib/local-client", () => {
    return { listLocalModels: mocks.listLocalModels };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                chat: {
                    custom_providers: {
                        listCustomProviders: {
                            queryOptions: () => {
                                return { queryFn: () => [provider], queryKey: ["providers"] };
                            },
                        },
                        saveCustomProvider: {
                            mutationOptions: () => {
                                return { mutationFn: mocks.saveProvider };
                            },
                        },
                    },
                },
            };
        },
    };
});

const show = () =>
    render(
        <QueryClientProvider client={new QueryClient()}>
            <LocalModelGoneNotice threadId="thread-1" />
        </QueryClientProvider>,
    );

beforeEach(() => {
    vi.clearAllMocks();
    mocks.model = "custom:ollama/llama3.2";
});

describe(LocalModelGoneNotice, () => {
    it("offers what the server serves now, and lists a new model on the endpoint before choosing it", async () => {
        mocks.listLocalModels.mockResolvedValue(["qwen3:8b", "nomic-embed-text"]);
        show();

        const notice = await screen.findByRole("status");

        expect(notice.textContent).toContain("Ollama no longer serves llama3.2");
        expect(screen.queryByRole("button", { name: "nomic-embed-text" })).toBeNull();
        await userEvent.click(screen.getByRole("button", { name: "qwen3:8b" }));
        await waitFor(() => expect(mocks.changeModel).toHaveBeenCalledWith("custom:ollama/qwen3:8b"));
        expect(mocks.saveProvider).toHaveBeenCalledWith(expect.objectContaining({ models: [{ id: "llama3.2" }, { id: "qwen3:8b" }] }), expect.anything());
    });

    it.each([
        ["still serves the model", async () => ["llama3.2:latest"]],
        [
            "does not answer",
            async () => {
                throw new TypeError("Failed to fetch");
            },
        ],
    ])("stays quiet when the server %s", async (_label, answer) => {
        mocks.listLocalModels.mockImplementation(answer);
        show();

        await waitFor(() => expect(mocks.listLocalModels).toHaveBeenCalled());
        expect(screen.queryByRole("status")).toBeNull();
    });

    it("asks nothing for a hosted model", () => {
        mocks.model = "openai/gpt-4.1";
        show();

        expect(mocks.listLocalModels).not.toHaveBeenCalled();
    });
});
