import { ANONYMOUS_FREE_MODEL } from "@neore/ai/constants";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps, FC } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useChatActions } from "@/features/chat/core/context/chat-context-hooks";
import type { PendingAttachment } from "@/features/chat/core/stores/chat-ui-store";
import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { useModelStore } from "@/features/chat/core/stores/model-store";
import { takeLandingMessage } from "@/features/marketing/stores/landing-store";
import { takeTaskHandOff } from "@/features/tasks/lib/task-hand-off";
import { browserTimeZone } from "@/features/time-zone/lib/zones";

import type { When } from "../landing-chat/hero-schedule";
import { cronFor } from "../landing-chat/hero-schedule";
import LandingChatProvider from "./landing-chat-provider";

const harness = vi.hoisted(() => {
    return {
        mustSignIn: false,
        navigate: vi.fn(async () => {}),
        session: { data: null, error: null, isPending: false } as { data: { user: { isAnonymous?: boolean } } | null; error: unknown; isPending: boolean },
        showInfo: vi.fn(),
    };
});

vi.mock("@tanstack/react-router", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("@tanstack/react-router")>()), useNavigate: () => harness.navigate };
});
vi.mock("@/features/auth/hooks/use-invite-only", () => {
    return {
        default: () => {
            return { mustSignIn: harness.mustSignIn, signUpHref: "/auth/sign-up" };
        },
    };
});
vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return { useAuthSession: () => harness.session };
});
vi.mock("@/lib/toast", () => {
    return { showInfo: harness.showInfo };
});
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray) => strings.join("") };
        },
    };
});
vi.mock("@/lib/lunora/crpc", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("@/lib/lunora/crpc")>()),
        useLunora: () => {
            return {};
        },
    };
});

const SendButton: FC<{ files?: PendingAttachment[]; text?: string }> = ({ files, text = "Plan my launch" }) => {
    const { sendMessage } = useChatActions();

    return (
        <button
            onClick={() => {
                // As the composer does before it hands a message on.
                useChatUIStore.getState().setIsSubmitting(true);
                void sendMessage(text, files);
            }}
            type="button"
        >
            Send
        </button>
    );
};

const send = async (when?: When, message: ComponentProps<typeof SendButton> = {}) => {
    render(
        <LandingChatProvider when={when}>
            <SendButton {...message} />
        </LandingChatProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
};

describe("a message sent from the public main page", () => {
    beforeEach(() => {
        harness.session = { data: null, error: null, isPending: false };
        harness.showInfo.mockClear();
        harness.mustSignIn = false;
        harness.navigate.mockClear();
    });

    afterEach(() => {
        useChatUIStore.getState().setComposerText("");
        useChatUIStore.getState().setIsSubmitting(false);
        useModelStore.setState(useModelStore.getInitialState());
        localStorage.clear();
        sessionStorage.clear();
    });

    it("opens a new chat with the text handed over, and frees the composer", async () => {
        await send();

        expect(harness.navigate).toHaveBeenCalledWith({ search: { initialMessage: true }, to: "/chat" });
        expect(takeLandingMessage()).toEqual({ from: undefined, text: "Plan my launch" });
        expect(useChatUIStore.getState().isSubmitting).toBe(false);
    });

    it("leaves the text as the draft for a visitor who has to sign in first, with no hand-over to come back later", async () => {
        harness.mustSignIn = true;
        await send();

        expect(harness.navigate).toHaveBeenCalledWith({ search: {}, to: "/chat" });
        expect(useChatUIStore.getState().composerText).toBe("Plan my launch");
        expect(takeLandingMessage()).toBeUndefined();
    });

    it("sends a visitor with a request for later to sign up, and on to the tasks page, where it waits", async () => {
        await send("night");

        expect(harness.navigate).toHaveBeenCalledWith({ href: "/auth/sign-up?redirectTo=%2Ftasks" });
        expect(takeTaskHandOff()).toEqual({ cronExpression: cronFor("night"), instructions: "Plan my launch", timezone: browserTimeZone() });
        expect(takeLandingMessage()).toBeUndefined();
        expect(useChatUIStore.getState().composerText).toBe("Plan my launch");
    });

    it.each([
        ["signed-in", { data: { user: {} }, error: null, isPending: false }],
        ["still loading", { data: null, error: null, isPending: true }],
        ["unreadable", { data: null, error: new Error("offline"), isPending: false }],
    ])("goes to the tasks page, not to sign-up, with a session that is %s", async (_state, session) => {
        harness.session = session;
        await send("weekdays");

        expect(harness.navigate).toHaveBeenCalledWith({ to: "/tasks" });
        expect(takeTaskHandOff()).toEqual({ cronExpression: cronFor("weekdays"), instructions: "Plan my launch", timezone: browserTimeZone() });
    });

    it("keeps the model the visitor picked, and not the free one their chats run on", async () => {
        useModelStore.getState().setSelectedModel("picked/model", undefined);
        await send("night");

        expect(takeTaskHandOff()?.model).toBe("picked/model");

        useModelStore.getState().setSelectedModel(ANONYMOUS_FREE_MODEL, undefined);
        await userEvent.click(screen.getByRole("button", { name: "Send" }));

        expect(takeTaskHandOff()).toEqual({ cronExpression: cronFor("night"), instructions: "Plan my launch", timezone: browserTimeZone() });
    });

    it.each([
        ["a file", { files: [{ id: "file" } as PendingAttachment] }],
        ["no words", { text: " " }],
    ])("says why a request with %s cannot be a task, and stays", async (_what, message) => {
        await send("night", message);

        expect(harness.showInfo).toHaveBeenCalledOnce();
        expect(harness.navigate).not.toHaveBeenCalled();
        expect(takeTaskHandOff()).toBeUndefined();
        expect(useChatUIStore.getState().isSubmitting).toBe(false);
    });

    it("makes an image at once, whatever the hour says", async () => {
        useModelStore.getState().setComposerMode("image", undefined, true);
        await send("night");

        expect(harness.navigate).toHaveBeenCalledWith({ search: { initialMessage: true }, to: "/chat" });
        expect(takeTaskHandOff()).toBeUndefined();
    });
});
