// @vitest-environment jsdom

import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { setPinOverride, useGoalComposer } from "@/features/chat/goal/goal-store";

import ComposerStatusLine from "./composer-status-line";

const THREAD_ID = "k57abcdefghjkmnpqrstvwxyz0123456";

const env = vi.hoisted(() => {
    return {
        cachedPin: undefined as { maxRounds: number; text: string } | undefined,
        impersonating: false,
        local: false,
        localWait: undefined as { position: number } | { serverDown: string } | undefined,
        ownerId: "owner-1",
        permission: "supervised",
        runStartedBy: undefined as string | undefined,
        users: [{ email: "ana@example.test", name: "Ana Writer", userId: "writer-1" }],
        viewerId: "owner-1",
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        Trans: ({ children }: { children: unknown }) => children,
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});
vi.mock("@neore/client-runtime", () => {
    return { useUnlockProof: () => undefined };
});
vi.mock("@tanstack/react-query", () => {
    return {
        skipToken: Symbol("skipToken"),
        useQuery: (options: { kind?: string }) => {
            if (options.kind === "access") {
                return { data: { users: env.users } };
            }

            return { data: env.cachedPin };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                chat: {
                    sharing: {
                        getThreadAccess: {
                            queryOptions: () => {
                                return { kind: "access" };
                            },
                        },
                    },
                    goals: {
                        functions: {
                            getPinnedGoal: {
                                queryOptions: () => {
                                    return {};
                                },
                            },
                        },
                    },
                },
            };
        },
    };
});
vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: env.viewerId } } };
        },
    };
});
vi.mock("@/features/admin/hooks/use-is-impersonating", () => {
    return { useImpersonating: () => env.impersonating };
});
vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatIsStreaming: () => {
            return {
                isLocalModel: env.local,
                localWait: env.localWait,
                sseStreamState: env.runStartedBy === undefined ? undefined : "s1",
                startedBy: env.runStartedBy,
            };
        },
        useChatThread: () => {
            return { thread: { userId: env.ownerId }, threadId: THREAD_ID };
        },
    };
});
vi.mock("@/features/chat/core/utils/thread-id", () => {
    return { getValidThreadId: (id: string | undefined) => id };
});
vi.mock("./composer-model-selector", () => {
    return {
        useBotThread: () => {
            return { isBotThread: false };
        },
    };
});
vi.mock("./composer-permission-mode", () => {
    return { useShownPermissionMode: () => env.permission };
});
vi.mock("./composer-research-depth", () => {
    return {
        useResearchDepthLabels: () => {
            return {};
        },
    };
});
vi.mock("./composer-search-mode", () => {
    return {
        useSearchModeInfo: () => {
            return { icon: () => null, label: "" };
        },
    };
});

const GOAL = "Goal: run until done";
const RUN_BY = /Run by/;
const renderLine = () => render(<ComposerStatusLine researchDepth={"standard" as never} searchMode="chat" textMode />);

beforeEach(() => {
    env.cachedPin = undefined;
    env.impersonating = false;
    env.local = false;
    env.localWait = undefined;
    env.permission = "supervised";
    env.runStartedBy = undefined;
    env.viewerId = "owner-1";
    useGoalComposer.setState({ enabled: false });
    setPinOverride(THREAD_ID, undefined);
    useChatUIStore.setState({ composerAttachments: [], composerText: "" });
});

describe(ComposerStatusLine, () => {
    it.each([
        [{ position: 2 }, "place 2 in line"],
        [{ serverDown: "GPU box" }, "Waiting for GPU box to come back"],
    ])("announces what a local reply waits for: %j", (wait, text) => {
        env.local = true;
        env.localWait = wait;
        render(<ComposerStatusLine researchDepth="balanced" searchMode="chat" textMode />);

        expect(screen.getByRole("status").textContent).toContain(text);
    });

    it("shows the goal chip for the chat's pinned goal, which the next send runs", () => {
        env.cachedPin = { maxRounds: 3, text: "Ship it" };
        renderLine();

        expect(screen.getByText(GOAL)).toBeTruthy();
    });

    it("follows this tab's pending pin before the cache catches up", () => {
        env.cachedPin = { maxRounds: 3, text: "Ship it" };
        setPinOverride(THREAD_ID, null);
        renderLine();

        expect(screen.queryByText(GOAL)).toBeNull();
    });

    it("shows no pinned goal to an admin acting as the owner, whose sends go without it", () => {
        env.cachedPin = { maxRounds: 3, text: "Ship it" };
        env.impersonating = true;
        renderLine();

        expect(screen.queryByText(GOAL)).toBeNull();
    });

    it("drops the goal chip for a draft of attachments with no text, which sends without a goal", () => {
        env.cachedPin = { maxRounds: 3, text: "Ship it" };
        useChatUIStore.setState({ composerAttachments: [{ id: "a1" } as never], composerText: " " });
        renderLine();

        expect(screen.queryByText(GOAL)).toBeNull();
    });

    it("keeps the goal chip once text is typed beside the attachments", () => {
        env.cachedPin = { maxRounds: 3, text: "Ship it" };
        useChatUIStore.setState({ composerAttachments: [{ id: "a1" } as never], composerText: "Draft the brief" });
        renderLine();

        expect(screen.getByText(GOAL)).toBeTruthy();
    });

    it("shows no goal for a local model, which runs one plain turn", () => {
        env.cachedPin = { maxRounds: 3, text: "Ship it" };
        env.local = true;
        renderLine();

        expect(screen.queryByText(GOAL)).toBeNull();
    });

    it("shows neither web search nor full access for a local model, which runs neither", () => {
        env.local = true;
        env.permission = "full";
        const { container } = render(<ComposerStatusLine researchDepth={"standard" as never} searchMode="web" textMode />);

        expect(container.textContent).toBe("");
    });

    it("names whose account a running reply is on when a teammate started it", () => {
        env.runStartedBy = "writer-1";
        renderLine();

        expect(screen.getByText(RUN_BY).textContent).toBe("Run by Ana Writer, on their account");
    });

    it("says nothing of a reply the viewer started or one on the owner's own account", () => {
        env.runStartedBy = "writer-1";
        env.viewerId = "writer-1";
        const { rerender } = renderLine();

        expect(screen.queryByText(RUN_BY)).toBeNull();

        env.viewerId = "writer-2";
        env.runStartedBy = "owner-1";
        rerender(<ComposerStatusLine researchDepth={"standard" as never} searchMode="chat" textMode />);

        expect(screen.queryByText(RUN_BY)).toBeNull();
    });

    it("renders nothing with no goal, pinned or armed", () => {
        const { container } = renderLine();

        expect(container.textContent).toBe("");
    });
});
