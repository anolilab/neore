/**
 * The offer after a coding agent's usage limit: nothing switches or sends by itself, a pick is the ordinary switch, and the stopped
 * prompt is run again only on the person's click.
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => {
    return {
        /** What the offer reads after a press, as the live query pushes it. */
        after: null as unknown,
        carries: false,
        client: undefined as { invalidateQueries: (filter: { queryKey: string[] }) => Promise<void> } | undefined,
        continued: [] as unknown[],
        offer: null as unknown,
        owner: "me",
        hostSends: [] as unknown[],
        sessionStatus: "idle",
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
vi.mock("@neore/client-runtime", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("@neore/client-runtime")>()), useUnlockProof: () => undefined };
});
vi.mock("@neore/backend/api", () => {
    return { api: { chat: { agent_switch: { switchThreadAgent: "switch" } } } };
});
vi.mock("@/lib/analytics/posthog-client", () => {
    return { useFeatureFlagEnabled: () => harness.carries };
});
vi.mock("@/features/chat/handoff/handoff-dialog", () => {
    return { default: ({ initialTarget }: { initialTarget: { deviceId: string } }) => <div>{`files for ${initialTarget.deviceId}`}</div> };
});
vi.mock("@/lib/lunora/crpc", () => {
    const query = (key: string, value: () => unknown) => {
        return {
            queryOptions: () => {
                return { queryFn: async () => value(), queryKey: [key] };
            },
        };
    };

    const mutation = (name: string) => {
        return {
            mutationOptions: () => {
                return {
                    mutationFn: async (args: unknown) => {
                        harness.continued.push([name, args]);
                        harness.offer = harness.after;
                        void harness.client?.invalidateQueries({ queryKey: ["offer"] });
                    },
                };
            },
        };
    };

    return {
        useCRPC: () => {
            return {
                acp: {
                    functions: {
                        getHostSession: query("session", () => {
                            return { deviceId: "d1", folderId: "f1", status: harness.sessionStatus };
                        }),
                    },
                    usage_limit_continue: { cancelContinueAtReset: mutation("cancel"), continueAtReset: mutation("continue") },
                    usage_limit_offer: { getUsageLimitOffer: query("offer", () => harness.offer) },
                },
                devices: {
                    functions: {
                        listDevices: query("devices", () => [
                            {
                                _id: "d1",
                                acpOffers: [
                                    { agentKey: "claude", agentLabel: "Claude Code", folderId: "f1", folderLabel: "neore", repoKey: "r1" },
                                    { agentKey: "codex", agentLabel: "Codex", folderId: "f1", folderLabel: "neore" },
                                ],
                                lastSeenAt: Date.now(),
                                name: "Laptop",
                            },
                            {
                                _id: "d2",
                                acpOffers: [{ agentKey: "claude", agentLabel: "Claude Code", folderId: "f9", folderLabel: "neore", repoKey: "r1" }],
                                lastSeenAt: Date.now(),
                                name: "Desk",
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
            return { thread: { activeAgent: { model: "switched-model" }, runner: harness.runner, userId: harness.owner }, threadId: "t1" };
        },
    };
});
vi.mock("@/features/chat/host/host-send", () => {
    return {
        sendHostMessage: async (input: unknown) => {
            harness.hostSends.push(input);

            return { ok: true };
        },
    };
});
vi.mock("@/features/chat/host/host-send-errors", () => {
    return {
        default: () => {
            return {};
        },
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
const { usePromptQueueStore } = await import("@/features/chat/core/stores/prompt-queue-store");

const DESK = /Claude Code in neore on Desk/u;

const show = () => {
    const client = new QueryClient();

    harness.client = client;

    return render(
        <QueryClientProvider client={client}>
            <UsageLimitOffer />
        </QueryClientProvider>,
    );
};

class NoResizeObserver {
    public disconnect = vi.fn();

    public observe = vi.fn();

    public unobserve = vi.fn();
}

beforeEach(() => {
    // The menu positions itself with a `ResizeObserver` it constructs.
    vi.stubGlobal("ResizeObserver", NoResizeObserver);
    Object.assign(harness, {
        after: null,
        carries: false,
        continued: [],
        offer: null,
        owner: "me",
        hostSends: [],
        sessionStatus: "idle",
        runner: "host",
        sent: [],
        switched: [],
    });
});

afterEach(() => {
    vi.useRealTimers();
});

const stopped = (extra: object) => {
    return { agentKey: "claude", agentLabel: "Claude Code", deviceId: "d1", folderId: "f1", kind: "switch", ...extra };
};

const CONTINUE = "Continue when the limit resets";
const RERUN = { id: "rerun-p-m", text: "fix the build" };

/** A wish that waits, as the backend says it: its job runs at `at`, and none may send after `expiresAt`. */
const waiting = (at: number) => {
    return { at, expiresAt: at + 60_000, state: "waiting" };
};

const focused = async (element: Element) => await waitFor(() => expect(element.matches(":focus")).toBe(true));

describe("the offer after a usage limit", () => {
    it("offers to continue only while the reset is ahead, then to run the prompt again", async () => {
        harness.offer = stopped({ autoContinue: { state: "available" }, rerun: RERUN, resetAt: Date.now() - 1000 });

        const { unmount } = show();

        await screen.findByRole("button", { name: "Run it again" });
        expect(screen.queryByRole("button", { name: CONTINUE })).toBeNull();
        unmount();

        // A faked clock that still runs, so the queries resolve.
        vi.useFakeTimers({ shouldAdvanceTime: true });
        harness.offer = stopped({ autoContinue: { state: "available" }, rerun: RERUN, resetAt: Date.now() + 60_000 });
        show();
        await screen.findByRole("button", { name: CONTINUE });
        expect(screen.queryByRole("button", { name: "Run it again" })).toBeNull();
        expect(harness.continued).toEqual([]);

        // The reset passes with the card on screen.
        await act(async () => await vi.advanceTimersByTimeAsync(61_000));
        expect(screen.queryByRole("button", { name: CONTINUE })).toBeNull();
        expect(screen.getByRole("button", { name: "Run it again" })).toBeDefined();
    });

    it("moves the focus to the control that takes the pressed one's place", async () => {
        const resetAt = Date.now() + 60_000;
        const available = stopped({ autoContinue: { state: "available" }, rerun: RERUN, resetAt });
        const user = userEvent.setup();

        harness.offer = available;
        harness.after = stopped({ autoContinue: waiting(resetAt), rerun: RERUN, resetAt });
        show();
        await user.click(await screen.findByRole("button", { name: CONTINUE }));
        await focused(await screen.findByRole("button", { name: "Cancel" }));
        expect(screen.getByRole("status").textContent).toBe("This chat will continue by itself at soon.");

        harness.after = available;
        await user.keyboard("{Enter}");
        await focused(await screen.findByRole("button", { name: CONTINUE }));
        expect(harness.continued).toEqual([
            ["continue", { threadId: "t1" }],
            ["cancel", { threadId: "t1" }],
        ]);
    });

    const past = Date.now() - 1000;
    const stillWaiting = stopped({ autoContinue: waiting(Date.now() + 30_000), rerun: RERUN, resetAt: past });
    // "Run it again" is on screen already, beside the Cancel.
    const held = stopped({ autoContinue: { pending: true, reason: "archived", state: "failed" }, rerun: RERUN, resetAt: past });
    const withPrompt = stopped({ autoContinue: { state: "available" }, rerun: RERUN, resetAt: past });
    // The chat is archived, so nothing is left of the wish.
    const bare = stopped({ resetAt: past });

    it.each([
        ["Run it again", "a waiting wish", stillWaiting, withPrompt],
        ["Run it again", "a wish held up", held, withPrompt],
        ["Switch agent", "a waiting wish", stillWaiting, bare],
        ["Switch agent", "a wish held up", held, bare],
    ])("keeps the focus on the card, on %s, after cancelling %s", async (name, _from, before, after) => {
        const user = userEvent.setup();

        harness.offer = before;
        harness.after = after;
        show();
        await user.click(await screen.findByRole("button", { name: "Cancel" }));
        await focused(await screen.findByRole("button", { name }));
    });

    it("leaves the focus where the person has gone since the press", async () => {
        const resetAt = Date.now() + 60_000;
        const user = userEvent.setup();

        harness.offer = stopped({ autoContinue: { state: "available" }, resetAt });
        // The press alone changes nothing: the answer comes later.
        harness.after = harness.offer;
        show();
        render(<textarea aria-label="Message" />);
        await user.click(await screen.findByRole("button", { name: CONTINUE }));

        const field = screen.getByRole("textbox", { name: "Message" });

        await user.type(field, "hel");
        harness.offer = stopped({ autoContinue: waiting(resetAt), resetAt });
        await act(async () => await harness.client?.invalidateQueries({ queryKey: ["offer"] }));
        await screen.findByRole("button", { name: "Cancel" });
        await user.keyboard("lo wor");

        expect(field).toHaveProperty("value", "hello wor");
        expect(harness.continued).toEqual([["continue", { threadId: "t1" }]]);
    });

    it("holds the re-run while the chat's session is starting", async () => {
        harness.sessionStatus = "starting";
        harness.offer = stopped({ autoContinue: { state: "available" }, rerun: RERUN, resetAt: Date.now() - 1000 });
        show();

        const button = await screen.findByRole("button", { name: "Run it again" });

        await waitFor(() => expect(button).toHaveProperty("disabled", true));
    });

    it("says why the chat does not continue, and runs the stopped prompt again on a click", async () => {
        harness.offer = stopped({ autoContinue: { reason: "offline", state: "failed" }, rerun: RERUN, resetAt: Date.now() - 1000 });
        show();

        const status = await screen.findByRole("status");

        expect(status.textContent).toBe("This chat will not continue by itself: the computer was not reachable.");
        expect(screen.queryByRole("button", { name: CONTINUE })).toBeNull();
        expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
        expect(harness.hostSends).toEqual([]);
        await userEvent.click(screen.getByRole("button", { name: "Run it again" }));

        await waitFor(() => expect(harness.hostSends).toEqual([{ draftFrom: undefined, requestId: "rerun-p-m", text: "fix the build", threadId: "t1" }]));
    });

    it("keeps Cancel while the wish still stands, and offers no re-run before the reset", async () => {
        harness.offer = stopped({ autoContinue: { pending: true, reason: "archived", state: "failed" }, rerun: RERUN, resetAt: Date.now() + 60_000 });
        show();

        const status = await screen.findByRole("status");

        expect(status.textContent).toBe("This chat will not continue by itself while it is archived.");
        // A send now would meet the same limit.
        expect(screen.queryByRole("button", { name: "Run it again" })).toBeNull();
        await userEvent.click(screen.getByRole("button", { name: "Cancel" }));

        expect(harness.continued).toEqual([["cancel", { threadId: "t1" }]]);
    });

    it("stops promising a time once its job can no longer send", async () => {
        vi.useFakeTimers({ shouldAdvanceTime: true });
        harness.offer = stopped({ autoContinue: waiting(Date.now() + 60_000), rerun: RERUN, resetAt: Date.now() - 1000 });
        show();
        await screen.findByRole("button", { name: "Cancel" });

        await act(async () => await vi.advanceTimersByTimeAsync(121_000));

        expect(screen.getByRole("status").textContent).toBe("This chat will not continue by itself.");
        expect(screen.getByRole("button", { name: "Run it again" })).toBeDefined();
        expect(screen.getByRole("button", { name: "Cancel" })).toBeDefined();
    });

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

    it("asks about the files first for another computer with the same repository, and only behind the flag", async () => {
        harness.offer = { agentKey: "claude", agentLabel: "Claude Code", deviceId: "d1", folderId: "f1", kind: "switch" };

        const { unmount } = show();

        await userEvent.click(await screen.findByRole("button", { name: "Switch agent" }));
        await userEvent.click(await screen.findByRole("menuitem", { name: DESK }));
        expect(harness.switched).toHaveLength(1);
        unmount();

        harness.carries = true;
        show();
        await userEvent.click(await screen.findByRole("button", { name: "Switch agent" }));
        await screen.findByText("Same repository");
        await userEvent.click(await screen.findByRole("menuitem", { name: DESK }));
        expect(await screen.findByText("files for d2")).toBeTruthy();
        expect(harness.switched).toHaveLength(1);
    });

    it("sends a coding agent that one prompt alone, and leaves a paused queue as it is", async () => {
        const { enqueue, setPaused } = usePromptQueueStore.getState();

        enqueue("t1", { attachments: [], id: "held-1", text: "held one" });
        enqueue("t1", { attachments: [], id: "held-2", text: "held two" });
        setPaused("t1", true);

        const before = usePromptQueueStore.getState().queues.t1;

        harness.offer = { draftFrom: "assistantText", id: "rerun-1", kind: "rerun", text: "fix the build" };
        show();
        const button = await screen.findByRole("button", { name: "Run it again" });

        expect(harness.hostSends).toEqual([]);
        await userEvent.click(button);

        expect(harness.hostSends).toEqual([{ draftFrom: "assistantText", requestId: "rerun-1", text: "fix the build", threadId: "t1" }]);
        expect(usePromptQueueStore.getState().queues.t1).toBe(before);
    });

    it("waits for the new agent to start", async () => {
        harness.sessionStatus = "starting";
        harness.offer = { id: "rerun-1", kind: "rerun", text: "fix the build" };
        show();

        await waitFor(() => {
            expect(screen.getByRole("button", { name: "Run it again" })).toHaveProperty("disabled", true);
        });
    });

    it("sends it to a cloud model under the offer's id, with its not-typed mark", async () => {
        harness.runner = undefined;
        harness.offer = { draftFrom: "extension", id: "rerun-1", kind: "rerun", text: "fix the build" };
        show();
        await userEvent.click(await screen.findByRole("button", { name: "Run it again" }));

        expect(harness.sent).toEqual([
            ["fix the build", undefined, { clientMessageId: "rerun-1", draftFrom: "extension", model: "switched-model", standalone: true }],
        ]);
    });

    it("asks nothing of someone who does not own the chat", () => {
        harness.owner = "someone-else";
        harness.offer = { id: "rerun-1", kind: "rerun", text: "fix the build" };
        show();

        expect(screen.queryByRole("button")).toBeNull();
    });
});
