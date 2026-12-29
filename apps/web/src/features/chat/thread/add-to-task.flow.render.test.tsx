/**
 * "Add to task" from the chip to `createTask`, through the real host and dialog: a task is sent for an unchanged account, and
 * refused when the epoch changed or when only the signed-in user changed.
 */
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";

import { ComposerNewChatActions } from "./composer-context";
import { useDraftTaskStore } from "./draft-task-store";

// Unit tests do not compile the Lingui macros.
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

const state = vi.hoisted(() => {
    return {
        createTask: vi.fn(),
        submit: undefined as ((payload: unknown) => Promise<void>) | undefined,
        userId: "me",
    };
});

vi.mock("@tanstack/react-query", () => {
    return {
        onlineManager: { isOnline: () => true },
        skipToken: Symbol("skipToken"),
        useMutation: () => {
            return { mutateAsync: state.createTask };
        },
        useQuery: () => {
            return { data: { goals: [], tasks: [] }, isError: false, isFetching: false, refetch: () => {} };
        },
        useQueryClient: () => {
            return {
                fetchQuery: async () => {
                    return { userId: "me" };
                },
                invalidateQueries: async () => {},
            };
        },
    };
});
vi.mock("@tanstack/react-router", () => {
    return { useNavigate: () => vi.fn() };
});
vi.mock("sonner", () => {
    return { toast: { error: vi.fn() } };
});
vi.mock("@/lib/lunora/crpc", () => {
    const option = () => {
        return {
            mutationOptions: () => {
                return {};
            },
            queryKey: () => ["k"],
            queryOptions: () => {
                return { queryKey: ["k"] };
            },
        };
    };

    return {
        useCRPC: () => {
            return {
                chat: { functions: { getThread: option() } },
                devices: { functions: { listDevices: option() } },
                projects: { functions: { getProject: option(), listProjectRepos: option() } },
                tasks: { functions: { createTask: option(), getTaskBoard: option() } },
            };
        },
    };
});
vi.mock("@/lib/auth/current-user", () => {
    return { currentUserId: () => state.userId };
});
vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: state.userId } } };
        },
    };
});
vi.mock("@/features/auth/hooks/use-is-anonymous", () => {
    return {
        default: () => {
            return { isAnonymous: false, user: { isAnonymous: false } };
        },
    };
});
vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUserSettings: () => {
            return { data: { newChatsTemporary: false } };
        },
    };
});
vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatThread: () => {
            return { isNewThread: true, thread: undefined, threadId: undefined };
        },
    };
});
vi.mock("@/features/chat/fork/fork-command-source", () => {
    return { default: () => null };
});
vi.mock("./composer-project-hint", () => {
    return { default: () => null };
});
vi.mock("./composer-runs-on", () => {
    return { default: () => null };
});
vi.mock("@/features/tasks/components/task-form-dialog", () => {
    return {
        default: ({ onSubmit }: { onSubmit: (payload: unknown) => Promise<void> }) => {
            state.submit = onSubmit;

            return <div role="dialog">form</div>;
        },
    };
});

const open = async () => {
    useChatUIStore.setState({ composerText: "Fix the flaky test" });
    render(<ComposerNewChatActions busy={false} textMode />);
    await userEvent.setup().click(await screen.findByRole("button", { name: "Add to task" }));
    await screen.findByRole("dialog");
};

// The dialog loads on the first click; loading it up front keeps the first test from waiting on the chunk's import under load.
beforeAll(async () => {
    await import("@/features/tasks/components/draft-task-dialog");
});

beforeEach(() => {
    state.createTask.mockReset();
    state.submit = undefined;
    state.userId = "me";
    useDraftTaskStore.setState({ entries: {}, epoch: 0, token: 0 });
});

describe("add to task, end to end", () => {
    it("sends the task for an unchanged account", async () => {
        await open();
        await state.submit?.({ instructions: "Fix the flaky test", title: "Fix the flaky test" });

        expect(state.createTask).toHaveBeenCalledWith({ instructions: "Fix the flaky test", title: "Fix the flaky test" });
    });

    it("refuses, and sends nothing, when the epoch changed since the form opened", async () => {
        await open();
        useDraftTaskStore.setState({ epoch: useDraftTaskStore.getState().epoch + 1 });

        await expect(state.submit?.({})).rejects.toThrow("Failed to save task");
        expect(state.createTask).not.toHaveBeenCalled();
    });

    it("refuses, and sends nothing, when only the signed-in user changed", async () => {
        await open();
        state.userId = "someone-else";

        await expect(state.submit?.({})).rejects.toThrow("Failed to save task");
        expect(state.createTask).not.toHaveBeenCalled();
    });
});
