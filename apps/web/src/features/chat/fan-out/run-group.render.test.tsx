/** The chats of one message, from inside one of them: what it lists, and what a Stop of all of them does and says. */
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import RunGroup from "./run-group";

type Answer = "offline" | { cancelled: boolean; delivered?: boolean; reason?: string };

const state = vi.hoisted(() => {
    return {
        answers: {} as Record<string, Answer>,
        chats: [] as Record<string, unknown>[],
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
            return { data: state.chats };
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
vi.mock("./open-side-by-side", () => {
    return { openSideBySide: state.openSideBySide };
});

const TRIGGER = /agents/u;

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
        await waitFor(() => expect(state.showSuccess).toHaveBeenCalledWith("All agents of this message were stopped."));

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

    it("offers no Stop when nothing runs", async () => {
        await open(chat("claude", { liveStreamId: undefined, state: "ready" }), chat("codex", { liveStreamId: undefined, state: "ended" }));

        expect(screen.getByRole("button", { name: "Stop all" }).hasAttribute("disabled")).toBe(true);
    });

    it("shows those not archived side by side again, on a screen with room for it", async () => {
        const user = await open(chat("claude"), chat("codex"), chat("gemini", { archived: true }));

        await user.click(screen.getByRole("button", { name: "Show side by side" }));
        await waitFor(() => expect(state.navigate).toHaveBeenCalledOnce());
        expect(state.openSideBySide).toHaveBeenCalledWith(["claude", "codex"]);
    });

    it("is not there once the others are gone", () => {
        state.chats = [chat("claude")];

        render(<RunGroup threadId="claude" />);

        expect(screen.queryByRole("button")).toBeNull();
    });
});
