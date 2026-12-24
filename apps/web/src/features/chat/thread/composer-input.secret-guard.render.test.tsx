/**
 * A draft that looks like a secret is held once before it is sent: the notice under the input offers to save it, remove it or send
 * it anyway. The check runs in the browser, behind the `composer-secret-guard` flag, and the notice never shows the value.
 */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode, Ref } from "react";
import { useImperativeHandle } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { usePromptQueueStore } from "@/features/chat/core/stores/prompt-queue-store";

import type { ComposerInputAreaRef } from "./composer-input-area";

const harness = vi.hoisted(() => {
    return {
        flag: true as boolean | undefined,
        followUpSteer: false,
        isStreaming: false,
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
            return { cancelStream: vi.fn(), jwtToken: "", sendMessage: harness.sendMessage };
        },
        useChatIsRunning: () => harness.isStreaming,
        useChatIsStreaming: () => {
            return { isStreaming: harness.isStreaming, sseStreamState: harness.sseStreamState };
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
        useLunoraActionOptions: () => {
            return { mutationFn: async () => undefined };
        },
    };
});

vi.mock("./composer-tiptap/use-composer-autocomplete", () => {
    return { default: () => undefined };
});

// The input row stands in with its contract: a send control, a paste control that hands the composer a clipboard, and the notice slot.
const InputArea = ({
    onPaste,
    onQueue,
    onSteer,
    onSubmit,
    ref,
    secretNotice,
}: {
    onPaste?: (event: unknown) => void;
    onQueue?: () => void;
    onSteer?: () => void;
    onSubmit: () => void;
    ref?: Ref<ComposerInputAreaRef>;
    secretNotice?: ReactNode;
}) => {
    useImperativeHandle(ref, () => {
        return { blur: () => undefined, focus: () => undefined, getEditor: () => null };
    });

    const paste = (text: string) => {
        onPaste?.({
            clipboardData: { getData: (type: string) => (type === "text/plain" ? text : ""), items: [], types: ["text/plain"] },
            defaultPrevented: false,
            preventDefault: () => undefined,
        });
    };

    return (
        <div>
            <button onClick={onSubmit} type="button">
                Send
            </button>
            {onQueue && (
                <button onClick={onQueue} type="button">
                    Queue
                </button>
            )}
            {onSteer && (
                <button onClick={onSteer} type="button">
                    Steer
                </button>
            )}
            <button onClick={() => paste(useChatUIStore.getState().composerText)} type="button">
                Paste the draft
            </button>
            <div data-testid="notice">{secretNotice}</div>
        </div>
    );
};

vi.mock("./composer-input-area", () => {
    return { default: InputArea };
});

for (const path of [
    "@/features/chat/voice-mode/auto-read-replies",
    "@/features/chat/voice-mode/voice-mode-button",
    "@/features/chat/prompt-improvement/components/composer-prompt-improvement-button",
    "@/features/chat/components/reference-picker/reference-strip",
    "./completion-sound",
    "@/features/chat/fork/fork-command-source",
    "./composer-prompt-queue",
    "./reply-complete-announcement",
    "./turn-step-announcement",
]) {
    vi.doMock(path, () => {
        return { default: () => null };
    });
}

const { default: ComposerInput } = await import("./composer-input");

const LETTERS = "abcdefghijklmnopqrstuvwxyz0123456789";

/** A deterministic random-looking string, assembled at runtime so no literal here reads as a real credential. */
const randomLike = (length: number): string => {
    let state = 5;
    let out = "";

    for (let index = 0; index < length; index += 1) {
        state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
        out += LETTERS[Math.floor(state / 65_536) % LETTERS.length];
    }

    return out;
};

const SECRET = ["sk", "-", randomLike(40)].join("");
const SECRET_DRAFT = `use ${SECRET} for staging`;

const renderComposer = () =>
    render(
        <QueryClientProvider client={new QueryClient()}>
            <ComposerInput />
        </QueryClientProvider>,
    );

const pressSend = () => {
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
};

const noticeText = () => screen.getByTestId("notice").textContent;

describe("ComposerInput with a secret in the draft", () => {
    beforeEach(() => {
        harness.flag = true;
    });

    afterEach(() => {
        useChatUIStore.getState().clearComposer();
        useChatUIStore.getState().setIsSubmitting(false);
        vi.clearAllMocks();
    });

    it("holds the first send, says why, and never prints the value", () => {
        useChatUIStore.getState().setComposerText(SECRET_DRAFT);
        renderComposer();
        pressSend();

        expect(harness.sendMessage).not.toHaveBeenCalled();
        expect(screen.getByRole("alert").textContent).toBe("This looks like a secret. Save it, remove it, or send it anyway.");
        // The whole markup, attributes included, not only the text a person reads.
        expect(new XMLSerializer().serializeToString(screen.getByTestId("notice"))).not.toContain(SECRET);
        expect(noticeText()).not.toContain(SECRET);
        expect(useChatUIStore.getState().composerText).toBe(SECRET_DRAFT);
    });

    it("sends the same draft on the next press", () => {
        useChatUIStore.getState().setComposerText(SECRET_DRAFT);
        renderComposer();
        pressSend();
        pressSend();

        expect(harness.sendMessage).toHaveBeenCalledTimes(1);
    });

    it("sends at once from Send anyway", () => {
        useChatUIStore.getState().setComposerText(SECRET_DRAFT);
        renderComposer();
        pressSend();
        fireEvent.click(screen.getByRole("button", { name: "Send anyway" }));

        expect(harness.sendMessage).toHaveBeenCalledTimes(1);
    });

    it("checks an edited draft again", () => {
        useChatUIStore.getState().setComposerText(SECRET_DRAFT);
        renderComposer();
        pressSend();
        fireEvent.click(screen.getByRole("button", { name: "Send anyway" }));
        harness.sendMessage.mockClear();

        useChatUIStore.getState().setComposerText(`${SECRET_DRAFT} please`);
        pressSend();

        expect(harness.sendMessage).not.toHaveBeenCalled();
    });

    it("takes only the secret out of the draft with Remove, and clears the notice", () => {
        useChatUIStore.getState().setComposerText(SECRET_DRAFT);
        renderComposer();
        pressSend();
        fireEvent.click(screen.getByRole("button", { name: "Remove it" }));

        expect(useChatUIStore.getState().composerText).toBe("use for staging");
        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("opens the key settings from Save without carrying the value", () => {
        useChatUIStore.getState().setComposerText(SECRET_DRAFT);
        renderComposer();
        pressSend();
        fireEvent.click(screen.getByRole("button", { name: "Save it" }));

        expect(harness.openSettings).toHaveBeenCalledWith("chat-api-keys");
        expect(JSON.stringify(harness.openSettings.mock.calls)).not.toContain(SECRET);
    });

    it("shows the notice on a paste, before any send", () => {
        useChatUIStore.getState().setComposerText(SECRET_DRAFT);
        renderComposer();
        fireEvent.click(screen.getByRole("button", { name: "Paste the draft" }));

        expect(screen.getByRole("alert")).toBeTruthy();
        expect(harness.sendMessage).not.toHaveBeenCalled();
    });

    it("says nothing about an ordinary draft, and sends it on the first press", () => {
        useChatUIStore.getState().setComposerText("Can you plan a trip to Lisbon? The order id is 3f2b8c1e-9a4d-4e7b-8f10-5c6d7e8f9a0b.");
        renderComposer();
        fireEvent.click(screen.getByRole("button", { name: "Paste the draft" }));

        expect(screen.queryByRole("alert")).toBeNull();

        pressSend();

        expect(screen.queryByRole("alert")).toBeNull();
        expect(harness.sendMessage).toHaveBeenCalledTimes(1);
    });

    it("does nothing with the flag off: no notice, and the first press sends", () => {
        harness.flag = false;
        useChatUIStore.getState().setComposerText(SECRET_DRAFT);
        renderComposer();
        fireEvent.click(screen.getByRole("button", { name: "Paste the draft" }));

        expect(screen.queryByRole("alert")).toBeNull();

        pressSend();

        expect(screen.queryByRole("alert")).toBeNull();
        expect(harness.sendMessage).toHaveBeenCalledTimes(1);
    });

    it("treats a flag that has not loaded as off", () => {
        harness.flag = undefined;
        useChatUIStore.getState().setComposerText(SECRET_DRAFT);
        renderComposer();
        pressSend();

        expect(harness.sendMessage).toHaveBeenCalledTimes(1);
    });
});

describe("ComposerInput with a secret in the draft while a reply streams", () => {
    beforeEach(() => {
        harness.flag = true;
        harness.isStreaming = true;
        harness.sseStreamState = "stream-1";
        harness.threadId = "thread-1";
        harness.runner = { groups: { turns: { followUp: { kind: "steer" } } } };
        usePromptQueueStore.setState({ offlineHolds: {}, queues: {} });
        useChatUIStore.getState().setComposerText(SECRET_DRAFT);
    });

    afterEach(() => {
        harness.followUpSteer = false;
        harness.isStreaming = false;
        harness.runner = null;
        harness.sseStreamState = null;
        harness.threadId = undefined;
        useChatUIStore.getState().clearComposer();
        vi.clearAllMocks();
    });

    const queued = () => usePromptQueueStore.getState().queues["thread-1"]?.items ?? [];

    it("holds the steer button, and Send anyway steers", () => {
        renderComposer();
        fireEvent.click(screen.getByRole("button", { name: "Steer" }));

        expect(queued()).toHaveLength(0);
        expect(screen.getByRole("alert")).toBeTruthy();

        fireEvent.click(screen.getByRole("button", { name: "Send anyway" }));

        expect(queued()).toHaveLength(1);
        expect(queued()[0]).toMatchObject({ steer: { pending: true, streamId: "stream-1" } });
    });

    it("holds the queue button, and Send anyway queues without steering even when steering is the default", () => {
        harness.followUpSteer = true;
        renderComposer();
        fireEvent.click(screen.getByRole("button", { name: "Queue" }));

        expect(queued()).toHaveLength(0);

        fireEvent.click(screen.getByRole("button", { name: "Send anyway" }));

        expect(queued()).toHaveLength(1);
        expect(queued()[0]?.steer).toBeUndefined();
    });
});
