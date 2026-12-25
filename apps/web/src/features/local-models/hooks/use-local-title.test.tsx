// @vitest-environment jsdom

/** A title from the person's local model, from the question whether the chat needs one to the save, and which address is asked. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import useLocalTitle from "./use-local-title";

const SERVER = "11111111-2222-3333-4444-555555555555";
const backend = vi.hoisted(() => {
    return { baseUrl: "", need: null as unknown, origin: undefined as string | undefined, save: vi.fn(), wanted: vi.fn() };
});

vi.mock("@lingui/core/macro", () => {
    return { msg: (strings: TemplateStringsArray) => strings.join("") };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                chat: {
                    custom_providers: {
                        listCustomProviders: {
                            queryOptions: () => {
                                return {
                                    queryFn: () => [
                                        { baseUrl: backend.baseUrl, enabled: true, id: "home", models: [{ id: "small" }], name: "Home", type: "local-browser" },
                                    ],
                                    queryKey: ["providers"],
                                };
                            },
                        },
                    },
                    local_titles: {
                        getLocalTitleNeed: {
                            queryOptions: (args: unknown) => {
                                return {
                                    queryFn: () => {
                                        backend.wanted(args);

                                        return backend.need;
                                    },
                                    queryKey: ["need", args],
                                };
                            },
                        },
                        saveLocalTitle: {
                            mutationOptions: () => {
                                return { mutationFn: backend.save };
                            },
                        },
                    },
                },
            };
        },
    };
});
vi.mock("@/lib/native/device-bridge", () => {
    return { isNativeShell: () => false, readNativeInferenceServers: async () => backend.origin && { origin: backend.origin, servers: [] } };
});

const NEED = {
    expectedTitleDigest: "digest",
    instructions: "Start with a verb",
    language: "German",
    model: "custom:home/small",
    prompt: "Bread?",
    promptId: "p1",
};
const asked = vi.fn();

const titleWriter = () => {
    const client = new QueryClient();

    return renderHook(() => useLocalTitle(), {
        wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
    }).result.current;
};
const answer = (content: string) => {
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
        asked(url, init?.body && JSON.parse(init.body as string));

        return Response.json({ choices: [{ message: { content } }] });
    });
};

beforeEach(() => {
    vi.clearAllMocks();
    backend.baseUrl = "http://localhost:11434/v1";
    backend.need = NEED;
    backend.origin = undefined;
    backend.save.mockResolvedValue({ saved: true });
    answer('"Bake Bread"');
});

describe(useLocalTitle, () => {
    it("asks the chosen model with the person's wishes and saves its title", async () => {
        await expect(titleWriter()("t1")).resolves.toBe("saved");

        const [url, body] = asked.mock.calls[0] ?? [];

        expect(url).toBe("http://localhost:11434/v1/chat/completions");
        expect(body).toMatchObject({ model: "small", stream: false });
        expect(body.messages[0].content).toContain("German");
        expect(body.messages[0].content).toContain("Start with a verb");
        expect(body.messages[1].content).toContain("Bread?");
        expect(backend.save.mock.calls[0]?.[0]).toStrictEqual({ expectedTitleDigest: "digest", promptId: "p1", threadId: "t1", title: "Bake Bread" });
    });

    it("asks no model for a chat that needs no title", async () => {
        backend.need = null;

        await expect(titleWriter()("t1", { regenerate: true })).resolves.toBe("kept");
        expect(backend.wanted).toHaveBeenCalledWith({ regenerate: true, threadId: "t1" });
        expect(asked).not.toHaveBeenCalled();
    });

    it("goes behind the chats of a server on the network, at the address the app has now, and never to the saved one without the app", async () => {
        backend.baseUrl = `http://127.0.0.1:4000/s/${SERVER}/v1`;

        await expect(titleWriter()("t1")).rejects.toMatchObject({ info: { kind: "app-needed" } });
        expect(asked).not.toHaveBeenCalled();

        backend.origin = "http://127.0.0.1:5000";
        await expect(titleWriter()("t1")).resolves.toBe("saved");
        expect(asked.mock.calls[0]?.[0]).toBe(`http://127.0.0.1:5000/b/${SERVER}/v1/chat/completions`);
    });

    it("says that a chat renamed meanwhile kept its name", async () => {
        backend.save.mockResolvedValue({ saved: false });

        await expect(titleWriter()("t1")).resolves.toBe("kept");
    });

    it("saves nothing when the model is gone or writes no title", async () => {
        answer("---");
        await expect(titleWriter()("t1")).resolves.toBe("unusable");

        backend.need = { ...NEED, model: "custom:other/small" };
        await expect(titleWriter()("t1")).rejects.toMatchObject({ info: { kind: "not-found" } });
        expect(backend.save).not.toHaveBeenCalled();
    });
});
