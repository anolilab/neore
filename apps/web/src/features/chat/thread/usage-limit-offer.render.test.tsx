/**
 * The offer after a coding agent's usage limit: nothing switches or sends by itself, a pick is the ordinary switch, and the stopped
 * prompt is run again only on the person's click.
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => {
    return {
        offer: null as unknown,
        owner: "me",
        queued: [] as unknown[],
        runner: "host" as string | undefined,
        sent: [] as unknown[],
        switched: [] as unknown[],
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { i18n: { date: () => "soon" }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@tanstack/react-router", () => {
    return {
        useNavigate: () => async () => {},
    };
});
vi.mock("@neore/client-runtime", () => {
    return { useUnlockProof: () => undefined };
});
vi.mock("@neore/backend/api", () => {
    return { api: { chat: { agent_switch: { switchThreadAgent: "switch" } } } };
});
vi.mock("@/lib/lunora/crpc", () => {
    const query = (key: string, value: () => unknown) => {
        return {
            queryOptions: () => {
                return { queryFn: async () => value(), queryKey: [key] };
            },
        };
    };

    return {
        useCRPC: () => {
            return {
                acp: { usage_limit_offer: { getUsageLimitOffer: query("offer", () => harness.offer) } },
                devices: {
                    functions: {
                        listDevices: query("devices", () => [
                            {
                                _id: "d1",
                                acpOffers: [
                                    { agentKey: "claude", agentLabel: "Claude Code", folderId: "f1", folderLabel: "neore" },
                                    { agentKey: "codex", agentLabel: "Codex", folderId: "f1", folderLabel: "neore" },
                                ],
                                lastSeenAt: Date.now(),
                                name: "Laptop",
                            },
                        ]),
                    },
                },
            };
        },
        useLunoraActionOptions: () => {
            return {
                mutationFn: async (args: unknown) => {
                    harness.switched.push(args);

                    return {};
                },
            };
        },
    };
});
vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatActions: () => {
            return {
                sendMessage: async (...args: unknown[]) => {
                    harness.sent.push(args);

                    return { refused: false, started: true };
                },
            };
        },
        useChatThread: () => {
            return { thread: { runner: harness.runner, userId: harness.owner }, threadId: "t1" };
        },
    };
});
vi.mock("@/features/chat/core/stores/prompt-queue-store", () => {
    const state = {
        enqueueNext: (_threadId: string, prompt: unknown) => {
            harness.queued.push(prompt);
        },
    };

    const queue = () => {
        return { items: [] };
    };

    return {
        selectThreadQueue: () => queue,
        usePromptQueueStore: Object.assign(queue, {
            getState: () => state,
        }),
    };
});
vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: "me" } } };
        },
    };
});
vi.mock("@/hooks/use-feature-flagged-models", () => {
    return { default: () => [] };
});
vi.mock("@/components/model-picker/model-picker", () => {
    return { default: () => null };
});

const { default: UsageLimitOffer } = await import("./usage-limit-offer");

const show = () =>
    render(
        <QueryClientProvider client={new QueryClient()}>
            <UsageLimitOffer />
        </QueryClientProvider>,
    );

class NoResizeObserver {
    public disconnect = vi.fn();

    public observe = vi.fn();

    public unobserve = vi.fn();
}

beforeEach(() => {
    // The menu positions itself with a `ResizeObserver` it constructs.
    vi.stubGlobal("ResizeObserver", NoResizeObserver);
    Object.assign(harness, { offer: null, owner: "me", queued: [], runner: "host", sent: [], switched: [] });
});

describe("the offer after a usage limit", () => {
    it("switches only when an agent is picked, and leaves out the one that ran out", async () => {
        harness.offer = { agentKey: "claude", agentLabel: "Claude Code", deviceId: "d1", folderId: "f1", kind: "switch" };
        show();
        await userEvent.click(await screen.findByRole("button", { name: "Switch agent" }));

        expect(harness.switched).toEqual([]);
        expect(screen.queryByRole("menuitem", { name: "Claude Code in neore on Laptop" })).toBeNull();

        await userEvent.click(await screen.findByRole("menuitem", { name: "Codex in neore on Laptop" }));

        expect(harness.switched).toEqual([
            { clientId: expect.any(String), target: { agentKey: "codex", folderId: "f1", hostId: "d1", kind: "host" }, threadId: "t1" },
        ]);
    });

    it("queues the stopped prompt for a coding agent, on a click", async () => {
        harness.offer = { id: "rerun-1", kind: "rerun", text: "fix the build" };
        show();
        const button = await screen.findByRole("button", { name: "Run it again" });

        expect(harness.queued).toEqual([]);
        await userEvent.click(button);

        expect(harness.queued).toEqual([{ attachments: [], id: "rerun-1", text: "fix the build" }]);
    });

    it("sends it to a cloud model with its not-typed mark", async () => {
        harness.runner = undefined;
        harness.offer = { draftFrom: "extension", id: "rerun-1", kind: "rerun", text: "fix the build" };
        show();
        await userEvent.click(await screen.findByRole("button", { name: "Run it again" }));

        expect(harness.sent).toEqual([["fix the build", undefined, { draftFrom: "extension" }]]);
    });

    it("asks nothing of someone who does not own the chat", () => {
        harness.owner = "someone-else";
        harness.offer = { id: "rerun-1", kind: "rerun", text: "fix the build" };
        show();

        expect(screen.queryByRole("button")).toBeNull();
    });
});
