/** The read-aloud shortcut: what it reads, what stops it, and that the message box keeps the focus. */
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@neore/ui/components/dropdown-menu";
import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { KeyboardShortcutsManager } from "@/features/keyboard/components/keyboard-shortcuts-manager";
import useKeyboardShortcutHandler from "@/features/keyboard/hooks/use-keyboard-shortcut-handler";
import { showInfo } from "@/lib/toast";

import { readAloud, readingMessageId, stopReadingAloud } from "./read-aloud";
import { ReadAloudItem, StopReadingAction } from "./read-aloud-controls";
import ReadAloudShortcutListener from "./read-aloud-shortcut";

// Unit tests do not compile the Lingui macros.
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@tanstack/react-router", () => {
    return { useNavigate: () => vi.fn() };
});

vi.mock("@/lib/toast", () => {
    return { showError: vi.fn(), showInfo: vi.fn() };
});

vi.mock("@/features/keyboard/components/keyboard-shortcuts-sheet", () => {
    return { default: () => null };
});

vi.mock("@neore/ui/components/ai-elements/message", () => {
    return {
        MessageAction: ({ onClick, tooltip }: { onClick: () => void; tooltip: string }) => (
            <button aria-label={tooltip} onClick={onClick} type="button">
                x
            </button>
        ),
    };
});

const { chat } = vi.hoisted(() => {
    return { chat: { messages: [] as unknown[], threadId: "thread-1" } };
});

vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatMessages: () => {
            return { messages: chat.messages };
        },
        useChatThread: () => {
            return { threadId: chat.threadId };
        },
    };
});

const row = (id: string, role: "assistant" | "user", text: string, status = "success") => {
    return { id, parts: [{ text, type: "text" }], role, status, text };
};

class Utterance extends EventTarget {
    text: string;

    constructor(text: string) {
        super();
        this.text = text;
    }
}

const synthesis = { cancel: vi.fn(), getVoices: () => [], speak: vi.fn<(utterance: Utterance) => void>() };

const Shortcuts = ({ active = true }: { active?: boolean }) => {
    const onShortcut = useKeyboardShortcutHandler();

    return (
        <KeyboardShortcutsManager onShortcut={onShortcut} shortcuts={{ readAloud: "ctrl+shift+l" }}>
            <textarea aria-label="Message" />
            <ReadAloudShortcutListener active={active} />
        </KeyboardShortcutsManager>
    );
};

const spoken = () => synthesis.speak.mock.calls.map(([utterance]) => utterance.text).join(" ");
const press = async (user: ReturnType<typeof userEvent.setup>) => {
    await user.keyboard("{Control>}{Shift>}l{/Shift}{/Control}");
};

beforeEach(() => {
    vi.stubGlobal("speechSynthesis", synthesis);
    vi.stubGlobal("SpeechSynthesisUtterance", Utterance);
    synthesis.cancel.mockClear();
    synthesis.speak.mockClear();
    vi.mocked(showInfo).mockClear();
    chat.threadId = "thread-1";
    chat.messages = [row("a1", "assistant", "An older answer."), row("u1", "user", "And now?"), row("a2", "assistant", "The **latest** answer.")];
});

afterEach(() => {
    act(() => {
        stopReadingAloud();
    });
    vi.unstubAllGlobals();
});

/** A reply as far as reading goes: the entry in its menu, and the Stop in its bar. */
const Reply = () => (
    <>
        <StopReadingAction messageId="a2" />
        <DropdownMenu>
            <DropdownMenuTrigger>More actions</DropdownMenuTrigger>
            <DropdownMenuContent>
                <ReadAloudItem messageId="a2" text="The latest answer." />
            </DropdownMenuContent>
        </DropdownMenu>
    </>
);

describe("read aloud shortcut", () => {
    it("reads the latest reply, stops on the next press, and leaves the focus in the message box", async () => {
        const user = userEvent.setup();

        render(<Shortcuts />);

        const box = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Message" });

        await user.type(box, "draft");
        await press(user);

        expect(spoken()).toBe("The latest answer.");
        expect(readingMessageId()).toBe("a2");

        await press(user);

        expect(readingMessageId()).toBeNull();
        expect(synthesis.speak).toHaveBeenCalledTimes(1);
        expect(box.matches(":focus")).toBe(true);
        expect(box.value).toBe("draft");
    });

    it("stops a reply the message's own button started, instead of reading over it", async () => {
        const user = userEvent.setup();

        render(<Shortcuts />);
        act(() => {
            readAloud("a1", "An older answer.");
        });
        await press(user);

        expect(readingMessageId()).toBeNull();
        expect(synthesis.speak).toHaveBeenCalledTimes(1);
    });

    it("says why nothing is read: no reply, one still being written, one that is only code", async () => {
        const user = userEvent.setup();

        chat.messages = [];
        const { rerender } = render(<Shortcuts />);

        for (const messages of [[], [row("a1", "assistant", "Done."), row("a2", "assistant", "Half", "streaming")], [row("a3", "assistant", "```\nx\n```")]]) {
            chat.messages = messages;
            rerender(<Shortcuts />);
            await press(user);
        }

        expect(vi.mocked(showInfo).mock.calls.map(([message]) => message)).toEqual([
            "There is no reply to read yet",
            "The reply is still being written",
            "The latest reply has no text to read aloud",
        ]);
        expect(synthesis.speak).not.toHaveBeenCalled();
    });

    it("reads on while the row is scrolled away or another pane is focused, and stops when the chat changes or the message goes", async () => {
        const user = userEvent.setup();
        const { rerender } = render(<Shortcuts />);
        const { unmount } = render(<Reply />);

        await press(user);
        unmount();
        rerender(<Shortcuts active={false} />);
        expect(readingMessageId()).toBe("a2");

        chat.threadId = "thread-2";
        rerender(<Shortcuts />);
        expect(readingMessageId()).toBeNull();

        await press(user);
        expect(readingMessageId()).toBe("a2");
        chat.messages = [row("a1", "assistant", "An older answer.")];
        rerender(<Shortcuts />);
        expect(readingMessageId()).toBeNull();
    });

    it("still stops with its row when the button started it", async () => {
        const user = userEvent.setup();
        const { unmount } = render(<Reply />);

        await user.click(screen.getByRole("button", { name: "More actions" }));
        await user.click(await screen.findByRole("menuitem", { name: "Read aloud" }));
        expect(readingMessageId()).toBe("a2");
        // The bar has the way to stop it, without going through the menu again.
        expect(screen.getByRole("button", { name: "Stop reading" })).toBeTruthy();
        unmount();
        expect(readingMessageId()).toBeNull();
    });
});
