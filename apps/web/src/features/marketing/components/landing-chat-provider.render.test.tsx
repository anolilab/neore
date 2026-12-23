import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useChatActions } from "@/features/chat/core/context/chat-context-hooks";
import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { takeLandingMessage } from "@/features/marketing/stores/landing-store";

import LandingChatProvider from "./landing-chat-provider";

const harness = vi.hoisted(() => {
    return { mustSignIn: false, navigate: vi.fn(async () => {}) };
});

vi.mock("@tanstack/react-router", async (importOriginal) => {
    return { ...(await importOriginal<typeof import("@tanstack/react-router")>()), useNavigate: () => harness.navigate };
});
vi.mock("@/features/auth/hooks/use-invite-only", () => {
    return {
        default: () => {
            return { mustSignIn: harness.mustSignIn };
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

const SendButton = () => {
    const { sendMessage } = useChatActions();

    return (
        <button
            onClick={() => {
                // As the composer does before it hands a message on.
                useChatUIStore.getState().setIsSubmitting(true);
                void sendMessage("Plan my launch");
            }}
            type="button"
        >
            Send
        </button>
    );
};

const send = async () => {
    render(
        <LandingChatProvider>
            <SendButton />
        </LandingChatProvider>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Send" }));
};

describe("a message sent from the public main page", () => {
    beforeEach(() => {
        harness.mustSignIn = false;
        harness.navigate.mockClear();
    });

    afterEach(() => {
        useChatUIStore.getState().setComposerText("");
        useChatUIStore.getState().setIsSubmitting(false);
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
});
