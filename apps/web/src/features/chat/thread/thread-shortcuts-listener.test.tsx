/**
 * The archive and delete shortcuts, driven by a real keydown through the keyboard manager, into the listener that
 * owns the open thread. A selector or event name that matches nothing fails here.
 */

import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { KeyboardShortcutsManager } from "@/features/keyboard/components/keyboard-shortcuts-manager";
import useKeyboardShortcutHandler from "@/features/keyboard/hooks/use-keyboard-shortcut-handler";

import ThreadShortcutsListener from "./thread-shortcuts-listener";

const state = vi.hoisted(() => {
    return {
        confirmBeforeDelete: true,
        handleDeleteThread: vi.fn(),
        handlerThreadId: undefined as string | undefined,
        markRead: vi.fn(),
        markUnread: vi.fn(),
        optimistic: new Map<string, string>(),
        impersonating: false,
        threadId: "t1" as string | undefined,
        updateThread: vi.fn(),
    };
});

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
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

vi.mock("@/features/admin/hooks/use-is-impersonating", () => {
    return { useImpersonating: () => state.impersonating };
});

vi.mock("@tanstack/react-router", () => {
    return {
        useNavigate: () => vi.fn(),
    };
});

// The sheet uses the lingui macro, which these tests do not compile; it has its own coverage.
vi.mock("@/features/keyboard/components/keyboard-shortcuts-sheet", () => {
    return { default: () => null };
});

vi.mock("@/features/chat/core/stores/thread-store-hooks", () => {
    return {
        useCurrentThreadId: () => state.threadId,
        useOptimisticStatuses: () => state.optimistic,
    };
});

vi.mock("@/features/chat/core/hooks/use-current-model", () => {
    return { default: () => "model-x" };
});

vi.mock("@/features/chat/thread-list/hooks/use-thread-handlers", () => {
    return {
        default: (_setLoadingStates: unknown, threadId?: string) => {
            state.handlerThreadId = threadId;

            return {
                confirmBeforeDelete: state.confirmBeforeDelete,
                confirmDialog: null,
                handleDeleteThread: state.handleDeleteThread,
                updateThread: state.updateThread,
            };
        },
    };
});

vi.mock("@/features/chat/thread-list/hooks/use-thread-state-actions", () => {
    return {
        useThreadStateActions: () => {
            return { markRead: state.markRead, markUnread: state.markUnread };
        },
    };
});

// The real dialog is a portal over the app; the stand-in shows its confirm button only while open.
vi.mock("@/components/delete-confirmation-dialog", () => {
    return {
        default: ({ onConfirm, open }: { onConfirm: () => void; open: boolean }) =>
            open ? (
                <button onClick={onConfirm} type="button">
                    Confirm delete
                </button>
            ) : null,
    };
});

const Shortcuts = ({ children }: { children?: ReactNode }) => {
    const onShortcut = useKeyboardShortcutHandler();

    return (
        <KeyboardShortcutsManager
            onShortcut={onShortcut}
            shortcuts={{ archiveThread: "ctrl+shift+a", deleteThread: "ctrl+shift+backspace", toggleThreadRead: "ctrl+shift+u" }}
        >
            {children}
        </KeyboardShortcutsManager>
    );
};

const listener = (props: { isOwner?: boolean; isUnseen?: boolean; lastReplyAt?: number; model?: string; status?: string } = {}) => (
    <Shortcuts>
        <ThreadShortcutsListener isOwner {...props} />
    </Shortcuts>
);

const pressArchive = (): void => {
    fireEvent.keyDown(document.body, { code: "KeyA", ctrlKey: true, key: "A", shiftKey: true });
};

const pressDelete = (): void => {
    fireEvent.keyDown(document.body, { code: "Backspace", ctrlKey: true, key: "Backspace", shiftKey: true });
};

describe("thread shortcuts", () => {
    beforeEach(() => {
        state.handleDeleteThread.mockReset();
        state.updateThread.mockReset();
        state.optimistic = new Map();
        state.threadId = "t1";
        state.impersonating = false;
        state.handlerThreadId = undefined;
        state.confirmBeforeDelete = true;
    });

    it("the read shortcut turns the open chat's mark around, for its owner and only once it was answered", async () => {
        const user = userEvent.setup();
        const press = async () => await user.keyboard("{Control>}{Shift>}U{/Shift}{/Control}");
        const { rerender } = render(listener({ isUnseen: false, lastReplyAt: 20 }));

        await press();
        expect(state.markUnread).toHaveBeenCalledWith("t1", 20);

        rerender(listener({ isUnseen: true, lastReplyAt: 20 }));
        await press();
        expect(state.markRead).toHaveBeenCalledWith("t1");

        rerender(listener({ isOwner: false, lastReplyAt: 20 }));
        await press();
        rerender(listener());
        await press();
        expect(state.markUnread).toHaveBeenCalledTimes(1);
        expect(state.markRead).toHaveBeenCalledTimes(1);
    });

    it("the archive shortcut archives the open thread on the global model when the thread has none", () => {
        render(listener({ status: "active" }));

        pressArchive();

        expect(state.updateThread).toHaveBeenCalledWith("t1", "model-x", "archived");
    });

    it("the archive shortcut archives through the open thread's own model, not the globally selected one", () => {
        render(listener({ model: "thread-model", status: "active" }));

        pressArchive();

        expect(state.updateThread).toHaveBeenCalledWith("t1", "thread-model", "archived");
    });

    it("the archive shortcut restores the open thread when its stored status is archived", () => {
        render(listener({ model: "thread-model", status: "archived" }));

        pressArchive();

        expect(state.updateThread).toHaveBeenCalledWith("t1", "thread-model", "active");
    });

    it("a second archive press while the first is pending restores, reading the pending status", () => {
        state.optimistic.set("t1", "archived");
        render(listener({ model: "thread-model", status: "active" }));

        pressArchive();

        expect(state.updateThread).toHaveBeenCalledWith("t1", "thread-model", "active");
    });

    it("the delete shortcut asks first and deletes only after the owner confirms", () => {
        render(listener());

        pressDelete();

        expect(state.handleDeleteThread).not.toHaveBeenCalled();

        fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }));

        expect(state.handleDeleteThread).toHaveBeenCalledWith("t1");
    });

    it("with the setting off, the delete shortcut deletes at once and opens no dialog", () => {
        state.confirmBeforeDelete = false;
        render(listener());

        pressDelete();

        expect(state.handleDeleteThread).toHaveBeenCalledWith("t1");
        expect(screen.queryByRole("button", { name: "Confirm delete" })).toBeNull();
    });

    it("deletes the thread the dialog was opened for, even if the route moved to another thread meanwhile", () => {
        const view = render(listener());

        pressDelete();
        state.threadId = "t2";
        view.rerender(listener());
        fireEvent.click(screen.getByRole("button", { name: "Confirm delete" }));

        expect(state.handleDeleteThread).toHaveBeenCalledWith("t1");
    });

    it("hands the open thread to the thread handlers, so deleting it leaves its route", () => {
        render(listener());

        expect(state.handlerThreadId).toBe("t1");
    });

    it("does nothing for a thread the person does not own, as a shared thread's viewer", () => {
        render(listener({ isOwner: false, status: "active" }));

        pressArchive();
        pressDelete();

        expect(state.updateThread).not.toHaveBeenCalled();
        expect(screen.queryByRole("button", { name: "Confirm delete" })).toBeNull();
    });

    it("does nothing for an admin impersonating the owner, as the server refuses both", () => {
        state.impersonating = true;

        render(listener({ isOwner: true, status: "active" }));

        pressArchive();
        pressDelete();

        expect(state.updateThread).not.toHaveBeenCalled();
        expect(screen.queryByRole("button", { name: "Confirm delete" })).toBeNull();
    });

    it("does nothing when no thread is open", () => {
        state.threadId = undefined;

        render(listener());

        pressArchive();
        pressDelete();

        expect(state.updateThread).not.toHaveBeenCalled();
        expect(screen.queryByRole("button", { name: "Confirm delete" })).toBeNull();
    });
});
