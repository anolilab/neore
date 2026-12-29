import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode, Ref } from "react";
import { useImperativeHandle } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ComposerInputAreaRef } from "./composer-input-area";

const harness = vi.hoisted(() => {
    return {
        flag: true as boolean | undefined,
        followUpSteer: false,
        cancelStream: vi.fn(),
        isStreaming: false,
        mediaRun: false,
        openSettings: vi.fn(),
        /** The runner's report: `steer` gives the composer its steer control. */
        runner: null as unknown,
        sendMessage: vi.fn(async () => undefined),
        showError: vi.fn(),
        showInfo: vi.fn(),
        sseStreamState: null as string | null,
        threadId: undefined as string | undefined,
    };
});

vi.mock("@/features/connection/hooks/use-connection", () => {
    return { useConnectionView: () => "online" };
});

vi.mock("@lingui/react/macro", () => {
    return {
        Trans: ({ children }: { children: ReactNode }) => children,
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { id: string }) => descriptor.id, locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("@/lib/analytics/posthog-client", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("@/lib/analytics/posthog-client")>()), useFeatureFlagEnabled: () => harness.flag };
});

vi.mock("@/components/settings/settings-link", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("@/components/settings/settings-link")>()), useOpenSettings: () => harness.openSettings };
});

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: "user-1" } }, isPending: false };
        },
    };
});
vi.mock("@/features/auth/hooks/use-invite-only", () => {
    return {
        default: () => {
            return { canSignUp: false, inviteOnly: false, mustSignIn: false, signUpHref: "/auth/sign-in" };
        },
    };
});

vi.mock("@/features/chat/core/hooks/use-pending-send", async (importOriginal) => {
    const original = await importOriginal<typeof import("@/features/chat/core/hooks/use-pending-send")>();

    return { ...original, default: () => undefined };
});

vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatActions: () => {
            return { cancelStream: harness.cancelStream, jwtToken: "", sendMessage: harness.sendMessage };
        },
        useChatIsRunning: () => harness.isStreaming,
        useChatIsStreaming: () => {
            return { isMediaRunStoppable: harness.mediaRun, isStreaming: harness.isStreaming, sseStreamState: harness.sseStreamState };
        },
        useChatLunora: () => {
            return {};
        },
        useChatMessages: () => {
            return { isStreaming: false, messages: [], messagesStatus: "loaded" };
        },
        useChatThread: () => {
            return { isNewThread: harness.threadId === undefined, threadId: harness.threadId };
        },
    };
});

vi.mock("@/features/layout/hooks/use-ui-state", () => {
    return {
        useUserPreferences: () => {
            return { sendBehavior: "enter" };
        },
    };
});

vi.mock("@/features/chat/core/hooks/use-comparison-chat", () => {
    return {
        default: () => {
            return { isLoading: false, sendComparisonMessage: vi.fn(async () => undefined) };
        },
    };
});

vi.mock("@/features/chat/core/hooks/use-runner-capabilities", () => {
    return { default: () => harness.runner };
});

vi.mock("@/features/auth/hooks/use-user-settings", () => {
    return {
        useUserSettings: () => {
            return { data: harness.followUpSteer ? { followUpSteer: true } : null };
        },
    };
});

vi.mock("@/lib/auth/server-functions", () => {
    return { default: vi.fn() };
});

vi.mock("@/lib/toast", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("@/lib/toast")>()), showError: harness.showError, showInfo: harness.showInfo };
});

vi.mock("@/lib/env", () => {
    return { default: { VITE_LUNORA_URL: "http://localhost:8788" } };
});

vi.mock("@/lib/lunora/crpc", () => {
    const proxy: unknown = new Proxy(() => undefined, {
        apply: () => {
            return { mutationFn: async () => undefined };
        },
        get: () => proxy,
    });

    return {
        useCRPC: () => proxy,
        useAction: () => async () => undefined,
        useLunoraActionOptions: () => {
            return { mutationFn: async () => undefined };
        },
    };
});

vi.mock("./composer-tiptap/use-composer-autocomplete", () => {
    return { default: () => undefined };
});

// The input row stands in with the one contract this test is about: Stop while it is told a reply is running, Send otherwise.
const InputArea = ({
    isStreaming,
    onCancel,
    onSubmit,
    ref,
}: {
    isStreaming?: boolean;
    onCancel?: () => void;
    onSubmit: () => void;
    ref?: Ref<ComposerInputAreaRef>;
}) => {
    useImperativeHandle(ref, () => {
        return { blur: () => undefined, focus: () => undefined, getEditor: () => null };
    });

    return isStreaming ? (
        <button aria-label="Stop generating" onClick={onCancel} type="button">
            Stop
        </button>
    ) : (
        <button onClick={onSubmit} type="button">
            Send
        </button>
    );
};

vi.mock("./composer-input-area", () => {
    return { default: InputArea };
});

for (const path of [
    "@/features/chat/voice-mode/auto-read-replies",
    "@/features/chat/voice-mode/voice-mode-button",
    "@/features/chat/fork/fork-command-source",
    "@/features/chat/prompt-improvement/components/composer-prompt-improvement-button",
    "@/features/chat/components/reference-picker/reference-strip",
    "./completion-sound",
    "./composer-prompt-queue",
    "./teammate-steer-panel",
    "./reply-complete-announcement",
    "./turn-step-announcement",
]) {
    vi.doMock(path, () => {
        return { default: () => null };
    });
}

const { default: ComposerInput } = await import("./composer-input");

const renderComposer = () =>
    render(
        <QueryClientProvider client={new QueryClient()}>
            <ComposerInput />
        </QueryClientProvider>,
    );

describe("the composer's Stop and Send", () => {
    beforeEach(() => {
        harness.isStreaming = false;
        harness.mediaRun = false;
        harness.sseStreamState = null;
        harness.threadId = "thread-1";
    });

    afterEach(() => {
        vi.clearAllMocks();
    });

    it("shows Send when nothing runs", () => {
        renderComposer();

        expect(screen.getByRole("button", { name: "Send" })).toBeTruthy();
        expect(screen.queryByRole("button", { name: "Stop generating" })).toBeNull();
    });

    it("shows Stop while a media run the person can stop is pending (it has no stream), and Stop is the chat's own stop", async () => {
        const user = userEvent.setup();

        harness.mediaRun = true;
        renderComposer();
        await user.click(screen.getByRole("button", { name: "Stop generating" }));

        expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
        expect(harness.cancelStream).toHaveBeenCalledOnce();
    });

    it("still shows Stop for a text stream, which stops the stream", async () => {
        const user = userEvent.setup();

        harness.sseStreamState = "stream-1";
        renderComposer();
        await user.click(screen.getByRole("button", { name: "Stop generating" }));

        expect(harness.cancelStream).toHaveBeenCalledOnce();
    });
});
