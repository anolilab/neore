/**
 * Sending from the signed-out chat sends nothing: the draft stays, it is held
 * for after sign-in, and the sign-in prompt opens.
 */
import { fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { useLoginPromptStore } from "@/features/auth/stores/login-prompt-store";
import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { markComposerDraft } from "@/features/chat/core/utils/draft-origin";

import SignedOutChat, { askToSignIn, SignedOutComposer } from "./signed-out-chat";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { id: string }) => descriptor.id, locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray) => {
            return { id: strings.join("") };
        },
    };
});

// The chrome around the input is static and covered by the render check; these tests are about sending.
vi.mock("@/features/chat/thread/composer", () => {
    return { ComposerDisclaimer: () => <div>AI disclaimer</div>, ComposerModeSwitcher: () => null };
});

vi.mock("@/features/chat/thread/composer-search-mode", () => {
    return { default: () => null };
});

vi.mock("@/features/chat/thread/thread-welcome-suggestions", () => {
    return { default: () => null };
});

vi.mock("@/features/layout/components/workspace-switch", () => {
    return { default: () => null };
});

vi.mock("@/assets/logo/neore.svg?react", () => {
    return { default: () => null };
});

vi.mock("@/features/chat/thread/thread-welcome", () => {
    return { default: () => null };
});

vi.mock("@/features/layout/components/sidebar-shortcut", () => {
    return { NAV_LINK_DEFS: [] };
});

vi.mock("@/features/chat/thread/composer-base", () => {
    return { ComposerBase: ({ children }: { children: ReactNode }) => children };
});

// The real input row is a tiptap editor; this stands in with the same contract. That the real editor opens no
// suggestion popup here is `composer-tiptap-editor.suggestions.render.test.tsx`.
vi.mock("@/features/chat/thread/composer-input-area", () => {
    return {
        default: ({ onChange, onSubmit, value }: { onChange: (text: string) => void; onSubmit: () => void; value: string }) => (
            <div>
                <textarea aria-label="Message" onChange={(event) => onChange(event.target.value)} value={value} />
                <button onClick={onSubmit} type="button">
                    Send message
                </button>
            </div>
        ),
    };
});

vi.mock("@/features/chat/core/hooks/use-pending-send", async () => {
    const pending = await import("@/features/chat/core/utils/pending-send");
    const prompt = await import("@/features/auth/stores/login-prompt-store");

    return {
        holdForSignIn: (text: string, draftFrom?: "suggestion") => {
            pending.savePendingSend(text, undefined, undefined, draftFrom);
            prompt.openLoginPrompt();
        },
    };
});

describe("SignedOutComposer", () => {
    afterEach(() => {
        sessionStorage.clear();
        useChatUIStore.getState().setComposerText("");
        useLoginPromptStore.getState().setOpen(false);
    });

    it("opens the sign-in prompt on send, keeps the draft and holds it for after sign-in", () => {
        render(<SignedOutComposer />);

        fireEvent.change(screen.getByRole("textbox", { name: "Message" }), { target: { value: "hello" } });
        fireEvent.click(screen.getByRole("button", { name: "Send message" }));

        expect(useLoginPromptStore.getState().isOpen).toBe(true);
        expect(useChatUIStore.getState().composerText).toBe("hello");
        expect(JSON.parse(sessionStorage.getItem("neore:pending-send") ?? "{}")).toMatchObject({ text: "hello" });
    });

    it("holds a picked suggestion with its mark, so the send after sign-in is marked", () => {
        render(<SignedOutComposer />);

        useChatUIStore.getState().setComposerText("Summarize the history of the internet");
        markComposerDraft("suggestion");
        fireEvent.click(screen.getByRole("button", { name: "Send message" }));

        expect(JSON.parse(sessionStorage.getItem("neore:pending-send") ?? "{}")).toMatchObject({ draftFrom: "suggestion" });
    });

    it("says under the box that answers can be wrong, as the signed-in composer does", () => {
        render(<SignedOutComposer />);

        expect(screen.getByText("AI disclaimer")).toBeTruthy();
    });

    it("does nothing for an empty draft", () => {
        render(<SignedOutComposer />);

        fireEvent.click(screen.getByRole("button", { name: "Send message" }));

        expect(useLoginPromptStore.getState().isOpen).toBe(false);
        expect(sessionStorage.getItem("neore:pending-send")).toBeNull();
    });
});

describe("askToSignIn", () => {
    afterEach(() => {
        useLoginPromptStore.getState().setOpen(false);
    });

    it("leaves focus on the control that opened the prompt, so closing it returns there", () => {
        render(
            <button onClick={askToSignIn} type="button">
                New Thread
            </button>,
        );

        const trigger = screen.getByRole("button", { name: "New Thread" });

        trigger.focus();
        fireEvent.click(trigger);

        expect(useLoginPromptStore.getState().isOpen).toBe(true);
        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this asserts
        expect(document.activeElement).toBe(trigger);
    });
});

describe("SignedOutChat header", () => {
    it("offers one sidebar toggle, the real one, and no right panel that opens a sign-in prompt instead", () => {
        render(<SignedOutChat />);

        expect(screen.getAllByRole("button", { name: "Toggle Sidebar" })).toHaveLength(1);
    });
});

describe("SignedOutChat sidebar", () => {
    afterEach(() => {
        useLoginPromptStore.getState().setOpen(false);
    });

    it.each(["Search threads", "Search filters", "Add project", "New Thread"])("keeps the %s control in the dock, and it asks to sign in", (name) => {
        render(<SignedOutChat />);

        fireEvent.click(screen.getByRole("button", { name }));

        expect(useLoginPromptStore.getState().isOpen).toBe(true);
    });
});
