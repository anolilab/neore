/** The chats of one message, from inside one of them: what it lists, and what a Stop of all of them does and says. */
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { usePromptQueueStore } from "@/features/chat/core/stores/prompt-queue-store";

import RunGroup from "./run-group";

type Answer = "offline" | { cancelled: boolean; delivered?: boolean; reason?: string; unreachable?: true };

const state = vi.hoisted(() => {
    return {
        answers: {} as Record<string, Answer>,
        chats: [] as Record<string, unknown>[],
        chatsNow: undefined as Record<string, unknown>[] | undefined,
        navigate: vi.fn(async () => {}),
        openSideBySide: vi.fn(async () => true),
        showInfo: vi.fn(),
        showSuccess: vi.fn(),
        showWarning: vi.fn(),
        stop: vi.fn(),
        stopContinue: vi.fn(async () => null),
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { i18n: { locale: "en" }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@tanstack/react-query", () => {
    return {
        useMutation: (name: string) => {
            return { mutateAsync: name === "stop" ? state.stop : state.stopContinue };
        },
        useQuery: () => {
            return {
                data: state.chats,
                refetch: async () => {
                    return { data: state.chatsNow };
                },
            };
        },
    };
});
vi.mock("@tanstack/react-router", () => {
    return {
        Link: ({ children, params }: { children: ReactNode; params: { threadId: string } }) => <a href={`/chat/${params.threadId}`}>{children}</a>,
        useNavigate: () => state.navigate,
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                acp: {
                    fan_out: { getRun: { queryOptions: () => null } },
                    remote: { cancelHostTurn: { mutationOptions: () => "stop" } },
                    usage_limit_continue: { cancelContinueAtReset: { mutationOptions: () => "stopContinue" } },
                },
            };
        },
    };
});
vi.mock("@/lib/toast", () => {
    return { showInfo: state.showInfo, showSuccess: state.showSuccess, showWarning: state.showWarning };
});
vi.mock("@/features/chat/split/desktop-layout", () => {
    return { isDesktopNow: () => true };
});
vi.mock("@/features/chat/split/use-open-chat-link-props", () => {
    return { useOpenChatLinkProps: () => () => null };
});
vi.mock("./compare-changes", () => {
    return { CompareChanges: () => null };
});
vi.mock("./keep-one", () => {
    return { KeepOne: ({ name }: { name: string }) => <button type="button">Keep {name}</button> };
});
vi.mock("./open-side-by-side", () => {
    return { openSideBySide: state.openSideBySide };
});

const TRIGGER = /agents/u;
const KEEP = /^Keep/u;

const chat = (threadId: string, extra: Record<string, unknown> = {}) => {
    return { agentLabel: threadId, liveStreamId: `turn-${threadId}`, state: "working", threadId, ...extra };
};

const open = async (...chats: Record<string, unknown>[]) => {
    state.chats = chats;
    render(<RunGroup threadId="claude" />);

    const user = userEvent.setup();

    await user.click(screen.getByRole("button", { name: TRIGGER }));

    return user;
};

beforeEach(() => {
    vi.clearAllMocks();
    state.answers = {};
    state.chatsNow = undefined;
    usePromptQueueStore.setState({ queues: {} });
    state.stop.mockImplementation(async ({ threadId }: { threadId: string }) => {
        const answer = state.answers[threadId] ?? { cancelled: true, delivered: true };

        if (answer === "offline") {
            throw new Error("offline");
        }

        return answer;
    });
});

describe(RunGroup, () => {
    it("lists every chat with its model and where it stands, and links to the others", async () => {
        await open(
            chat("claude", { modelName: "Opus" }),
            chat("codex", { liveStreamId: undefined, state: "ready" }),
            chat("gemini", { archived: true, liveStreamId: undefined, state: "not_started" }),
        );

        expect(screen.getByRole("button", { name: "3 agents, 1 working" })).toBeTruthy();
        expect(screen.getByText("claude (Opus)").getAttribute("aria-current")).toBe("page");
        expect(screen.getAllByRole("link").map((link) => link.getAttribute("href"))).toStrictEqual(["/chat/codex", "/chat/gemini"]);
        expect(screen.getAllByRole("listitem").map(({ textContent }) => textContent)).toStrictEqual([
            "claude (Opus)Working",
            "codexReady",
            "geminiNot started · Archived",
        ]);
    });

    it("stops all of them and says so", async () => {
        const user = await open(chat("claude"), chat("codex", { continuesLater: true, liveStreamId: undefined, state: "ready" }));

        await user.click(screen.getByRole("button", { name: "Stop all" }));
        await waitFor(() => expect(state.showSuccess).toHaveBeenCalledWith("All agents of this message were asked to stop."));

        expect(state.stop.mock.calls).toStrictEqual([[{ streamId: "turn-claude", threadId: "claude" }]]);
        expect(state.stopContinue).toHaveBeenCalledWith({ threadId: "codex" });
    });

    it("names each one that could not be stopped, and stops the rest", async () => {
        const user = await open(chat("claude"), chat("codex"), chat("gemini"));

        state.answers = { claude: "offline", codex: { cancelled: true, delivered: false } };
        await user.click(screen.getByRole("button", { name: "Stop all" }));
        await waitFor(() => expect(state.showWarning).toHaveBeenCalledOnce());

        const [said] = state.showWarning.mock.calls[0] as [string];

        expect(said).toContain("The stop did not reach the computer for codex");
        expect(said).toContain("Could not stop claude.");
        expect(said).not.toContain("gemini");
        expect(state.stop).toHaveBeenCalledTimes(3);
    });

    it("says of a computer that is not reachable that work may go on there", async () => {
        const user = await open(chat("claude"), chat("codex"));

        state.answers = { codex: { cancelled: true, delivered: true, unreachable: true } };
        await user.click(screen.getByRole("button", { name: "Stop all" }));
        await waitFor(() =>
            expect(state.showWarning).toHaveBeenCalledWith(
                "Asked to stop, but the computer is not reachable, so work may still go on there: codex.",
                expect.anything(),
            ),
        );
        expect(state.showSuccess).not.toHaveBeenCalled();
    });

    it("does not say that an agent began something else when it only opened by then", async () => {
        const user = await open(chat("claude", { isOpening: true, liveStreamId: undefined, state: "starting" }), chat("codex"));

        state.answers = { claude: { cancelled: false, reason: "no_turn" } };
        state.chatsNow = [chat("claude", { liveStreamId: undefined, state: "ready" }), chat("codex", { liveStreamId: undefined, state: "ready" })];
        await user.click(screen.getByRole("button", { name: "Stop all" }));
        await waitFor(() => expect(state.showSuccess).toHaveBeenCalledOnce());
        expect(state.showWarning).not.toHaveBeenCalled();
    });

    it("holds what is queued in each chat of the run, also in one that is not on screen and where nothing runs", async () => {
        for (const id of ["codex", "gemini", "elsewhere"]) {
            usePromptQueueStore.getState().enqueue(id, { attachments: [], heldAt: Date.now(), text: "carry on" });
        }

        const user = await open(chat("claude"), chat("codex"), chat("gemini", { liveStreamId: undefined, state: "ready" }));

        await user.click(screen.getByRole("button", { name: "Stop all" }));
        await waitFor(() => expect(state.showSuccess).toHaveBeenCalledOnce());

        const { queues } = usePromptQueueStore.getState();

        expect(["codex", "gemini"].map((id) => [queues[id]?.paused, queues[id]?.items[0]?.heldAt, queues[id]?.items[0]?.text])).toStrictEqual([
            [true, undefined, "carry on"],
            [true, undefined, "carry on"],
        ]);
        expect(queues.elsewhere?.paused).toBe(false);
    });

    it("keeps the focus on the pressed button while it stops", async () => {
        const user = await open(chat("claude"), chat("codex"));

        // Never answered within the test: the button stays as it is while the stops are out.
        state.stop.mockImplementation(async () => await new Promise(() => {}));
        await user.click(screen.getByRole("button", { name: "Stop all" }));

        const button = screen.getByRole("button", { name: "Stop all" });

        expect(button.getAttribute("aria-disabled")).toBe("true");
        expect(button.matches(":focus")).toBe(true);
        await user.click(button);
        expect(state.stop).toHaveBeenCalledTimes(2);
    });

    it("offers no Stop when nothing runs", async () => {
        await open(chat("claude", { liveStreamId: undefined, state: "ready" }), chat("codex", { liveStreamId: undefined, state: "ended" }));

        expect(screen.getByRole("button", { name: "Stop all" }).getAttribute("aria-disabled")).toBe("true");
    });

    it("shows those not archived side by side again, on a screen with room for it", async () => {
        const user = await open(chat("claude"), chat("codex"), chat("gemini", { archived: true }));

        await user.click(screen.getByRole("button", { name: "Show side by side" }));
        await waitFor(() => expect(state.navigate).toHaveBeenCalledOnce());
        expect(state.openSideBySide).toHaveBeenCalledWith(["claude", "codex"]);
    });

    it("offers to keep the chat it is in while another one is left, and says of the others what became of their folders", async () => {
        await open(
            chat("claude", { modelName: "Opus" }),
            chat("codex", { liveStreamId: undefined, retire: { reason: "in_use", state: "stayed" }, state: "ready" }),
            chat("gemini", { archived: true, liveStreamId: undefined, retire: { state: "removed" }, state: "ready" }),
        );

        expect(screen.getByRole("button", { name: "Keep claude (Opus)" })).toBeTruthy();
        expect(screen.getAllByRole("listitem").map(({ textContent }) => textContent)).toStrictEqual([
            "claude (Opus)Working",
            "codexFolder stays",
            "geminiFolder removed · Archived",
        ]);
    });

    it.each([
        ["the others are archived", {}, { archived: true }],
        ["the chat it is in is being given up itself", { retire: { state: "running" } }, {}],
        ["the chat it is in was given up itself", { archived: true, retire: { state: "removed" } }, {}],
        ["the folder of the chat it is in was left", { archived: true, retire: { reason: "outdated", state: "left" } }, {}],
    ])("offers no choice once %s", async (_case, here, other) => {
        await open(chat("claude", here), chat("codex", other));

        expect(screen.queryByRole("button", { name: KEEP })).toBeNull();
    });

    it("is not there once the others are gone", () => {
        state.chats = [chat("claude")];

        render(<RunGroup threadId="claude" />);

        expect(screen.queryByRole("button")).toBeNull();
    });
});
