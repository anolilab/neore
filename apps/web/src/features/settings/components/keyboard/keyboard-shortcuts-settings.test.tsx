import { isValidShortcut } from "@neore/backend/auth/shortcut";
import { formatShortcutForDisplay } from "@neore/ui/utils/keyboard-shortcuts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { defaultKeyboardShortcuts, useUIStateStore } from "@/features/layout/stores/ui-state-store";

import KeyboardShortcutsSettings from "./keyboard-shortcuts-settings";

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

vi.mock("sonner", () => {
    return { toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() } };
});

const updateUserSettings = vi.fn(async (_args: { keyboardShortcuts: Record<string, string> }) => {});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                auth: {
                    functions: {
                        updateUserSettings: {
                            mutationOptions: () => {
                                return { mutationFn: updateUserSettings };
                            },
                        },
                    },
                },
            };
        },
    };
});

const renderSettings = () =>
    render(
        <QueryClientProvider client={new QueryClient({ defaultOptions: { mutations: { retry: false } } })}>
            <KeyboardShortcutsSettings />
        </QueryClientProvider>,
    );

const recordShortcut = (rowLabel: string, key: string) => {
    fireEvent.click(screen.getByRole("button", { name: `Record ${rowLabel}` }));
    fireEvent.keyDown(document, { ctrlKey: true, key });
    fireEvent.keyUp(document, { ctrlKey: true, key });
};

/** The field's accessible description: the text of every element its `aria-describedby` names, in order, so a removed target shows. */
const accessibleDescription = (element: HTMLElement): string =>
    (element.getAttribute("aria-describedby") ?? "")
        .split(" ")
        .filter(Boolean)
        // eslint-disable-next-line testing-library/no-node-access -- the description is found by the ids the field names
        .map((id) => document.querySelector(`#${CSS.escape(id)}`)?.textContent ?? "")
        .join(" ");

describe("KeyboardShortcutsSettings", () => {
    beforeEach(() => {
        updateUserSettings.mockClear();
        act(() => {
            // Send and Next Thread is unbound by default; these tests are for a person who has bound it to Cmd/Ctrl+Enter.
            useUIStateStore.setState({ keyboardShortcuts: { ...defaultKeyboardShortcuts, sendAndNextThread: "ctrl+enter" } });
        });
    });

    it("saves a single edited shortcut", async () => {
        const user = userEvent.setup();

        renderSettings();

        recordShortcut("New Chat", "j");

        const save = screen.getByRole("button", { name: "Save Shortcuts" });

        await waitFor(() => {
            expect((save as HTMLButtonElement).disabled).toBe(false);
        });
        await user.click(save);

        await waitFor(() => {
            expect(updateUserSettings).toHaveBeenCalledTimes(1);
        });

        const keyboardShortcuts = updateUserSettings.mock.lastCall?.[0].keyboardShortcuts ?? {};

        expect(keyboardShortcuts.newChat).toBe("ctrl+j");
        // Only what the page edits is sent, and the backend accepts every value, defaults included.
        expect(Object.keys(keyboardShortcuts).toSorted((a, b) => a.localeCompare(b))).toEqual([
            "archiveThread",
            "askAside",
            "commandPalette",
            "copyLastCodeBlock",
            "decreaseEffort",
            "deleteThread",
            "escape",
            "findInThread",
            "focusSearch",
            "help",
            "increaseEffort",
            "listNext",
            "listPrevious",
            "newChat",
            "newTemporaryChat",
            "nextTurn",
            "openModelPicker",
            "previousTurn",
            "readAloud",
            "sendAndNextThread",
            "sidebarLeft",
            "sidebarRight",
            "toggleThreadRead",
        ]);
        expect(Object.values(keyboardShortcuts).every((value) => isValidShortcut(value))).toBe(true);
        await waitFor(() => {
            expect(useUIStateStore.getState().keyboardShortcuts.newChat).toBe("ctrl+j");
        });
    });

    it("lets a menu key share another command's chord, as it runs only in a menu, but not the other menu key's", async () => {
        renderSettings();
        const save = screen.getByRole<HTMLButtonElement>("button", { name: "Save Shortcuts" });

        // The command palette's own chord.
        recordShortcut("Previous Item in Menus", "k");
        await waitFor(() => expect(save.disabled).toBe(false));

        recordShortcut("Next Item in Menus", "k");
        await waitFor(() => expect(save.disabled).toBe(true));
    });

    it("refuses a chord that audio recording already answers to for the read mark", async () => {
        act(() => {
            useUIStateStore.setState({ keyboardShortcuts: { ...defaultKeyboardShortcuts, toggleThreadRead: defaultKeyboardShortcuts.audioRecord } });
        });
        renderSettings();

        recordShortcut("New Chat", "j");

        await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save Shortcuts" }).disabled).toBe(true));
    });

    it("leaves a letter that is also a diff review key to the command it is bound to", async () => {
        act(() => {
            useUIStateStore.setState({ keyboardShortcuts: { ...defaultKeyboardShortcuts, toggleThreadRead: "j" } });
        });
        renderSettings();

        recordShortcut("New Chat", "j");

        await waitFor(() => expect(screen.getByRole<HTMLButtonElement>("button", { name: "Save Shortcuts" }).disabled).toBe(false));
    });

    it("does not offer Save while a binding is invalid", async () => {
        act(() => {
            useUIStateStore.setState({ keyboardShortcuts: { ...defaultKeyboardShortcuts, help: "not a shortcut" } });
        });
        renderSettings();

        recordShortcut("New Chat", "j");

        await waitFor(() => {
            expect((screen.getByRole("button", { name: "Save Shortcuts" }) as HTMLButtonElement).disabled).toBe(true);
        });
    });

    it("refuses Save when an action takes the jump's chord, though the jump is not in the form", async () => {
        const user = userEvent.setup();

        act(() => {
            useUIStateStore.setState({ keyboardShortcuts: { ...defaultKeyboardShortcuts, jumpToLastMessage: "ctrl+shift+l" } });
        });
        renderSettings();

        await user.click(screen.getByRole("button", { name: "Record New Chat" }));
        fireEvent.keyDown(document, { ctrlKey: true, key: "l", shiftKey: true });
        fireEvent.keyUp(document, { ctrlKey: true, key: "l", shiftKey: true });

        // Save stays disabled before any recording, so the message is what shows the rule fired.
        // findByText throws when the message is absent, so the bare await is the assertion.
        await screen.findByText("Another action already uses this key combination. Change or clear one of them to save.");
        expect((screen.getByRole("button", { name: "Save Shortcuts" }) as HTMLButtonElement).disabled).toBe(true);
    });

    it("refuses Save while two actions share a key combination", async () => {
        act(() => {
            useUIStateStore.setState({ keyboardShortcuts: { ...defaultKeyboardShortcuts, newChat: "ctrl+j", commandPalette: "meta+j" } });
        });
        renderSettings();

        recordShortcut("Help", "h");

        await waitFor(() => {
            expect((screen.getByRole("button", { name: "Save Shortcuts" }) as HTMLButtonElement).disabled).toBe(false);
        });

        recordShortcut("Command Palette", "j");

        await waitFor(() => {
            expect((screen.getByRole("button", { name: "Save Shortcuts" }) as HTMLButtonElement).disabled).toBe(true);
        });
        expect(screen.getAllByRole("alert")).toHaveLength(2);
    });

    it("refuses Save when an archive chord is the audio-recording chord, which would fire both", async () => {
        act(() => {
            useUIStateStore.setState({ keyboardShortcuts: { ...defaultKeyboardShortcuts, audioRecord: "ctrl+j" } });
        });
        renderSettings();

        recordShortcut("Archive Open Chat", "j");

        await waitFor(() => {
            expect((screen.getByRole("button", { name: "Save Shortcuts" }) as HTMLButtonElement).disabled).toBe(true);
        });
        expect(screen.getAllByRole("alert")).toHaveLength(1);
    });

    it("refuses Save when an archive chord is a list-navigation chord the store has bound, which would fire both", async () => {
        act(() => {
            useUIStateStore.setState({ keyboardShortcuts: { ...defaultKeyboardShortcuts, nextItem: "ctrl+j" } });
        });
        renderSettings();

        recordShortcut("Archive Open Chat", "j");

        await waitFor(() => {
            expect((screen.getByRole("button", { name: "Save Shortcuts" }) as HTMLButtonElement).disabled).toBe(true);
        });
        expect(screen.getAllByRole("alert")).toHaveLength(1);
    });

    it("ties a refused field to its error, so the field itself says why it was refused", async () => {
        act(() => {
            useUIStateStore.setState({ keyboardShortcuts: { ...defaultKeyboardShortcuts, audioRecord: "ctrl+j" } });
        });
        renderSettings();

        recordShortcut("Archive Open Chat", "j");

        const field = screen.getByLabelText("Archive Open Chat");

        await waitFor(() => {
            expect(field.getAttribute("aria-invalid")).toBe("true");
        });
        // The error is read once, inside the row's description, with the guidance.
        const description = accessibleDescription(field);

        expect(description.split("Another action already uses this key combination")).toHaveLength(2);
        expect(description).toContain("Archive");
        expect(screen.getByRole("alert").textContent).toContain("Another action already uses this key combination");
    });

    it("refuses Save when an archive chord is Cmd+A on a Mac, which the list's select-all answers to as it does Ctrl+A", async () => {
        const user = userEvent.setup();

        renderSettings();

        await user.click(screen.getByRole("button", { name: "Record Archive Open Chat" }));
        fireEvent.keyDown(document, { key: "a", metaKey: true });
        fireEvent.keyUp(document, { key: "a", metaKey: true });

        await waitFor(() => {
            expect((screen.getByRole("button", { name: "Save Shortcuts" }) as HTMLButtonElement).disabled).toBe(true);
        });
        expect(screen.getAllByRole("alert")).toHaveLength(1);
    });

    it("keeps a key that types text, or the prompt search's Ctrl+R, out of the Send and Open Next Chat field", async () => {
        const user = userEvent.setup();

        renderSettings();

        const field = screen.getByLabelText("Send and Open Next Chat") as HTMLInputElement;

        await user.click(screen.getByRole("button", { name: "Record Send and Open Next Chat" }));
        fireEvent.keyDown(document, { key: "r" });
        fireEvent.keyUp(document, { key: "r" });
        expect(field.value).toBe(formatShortcutForDisplay("ctrl+enter"));

        recordShortcut("Send and Open Next Chat", "r");
        expect(field.value).toBe(formatShortcutForDisplay("ctrl+enter"));
        // The refusal says what the field needs, not only that the key cannot be a shortcut.
        expect(vi.mocked(toast.error)).toHaveBeenLastCalledWith(expect.stringContaining("Use Cmd/Ctrl or Alt with a key"));

        await user.click(screen.getByRole("button", { name: "Record Send and Open Next Chat" }));
        fireEvent.keyDown(document, { altKey: true, key: "Enter" });
        fireEvent.keyUp(document, { altKey: true, key: "Enter" });
        expect(field.value).toBe(formatShortcutForDisplay("alt+enter"));
    });

    it("tells the field's description that the stored chord does not run the command in a send mode where Enter does not send", () => {
        act(() => {
            useUIStateStore.getState().setUserPreferences({ sendBehavior: "modEnter" });
        });

        try {
            renderSettings();

            const field = screen.getByLabelText("Send and Open Next Chat");

            expect(accessibleDescription(field)).toContain("does not run the command in the current send mode");

            act(() => {
                useUIStateStore.getState().setUserPreferences({ sendBehavior: "enter" });
            });

            expect(accessibleDescription(field)).not.toContain("current send mode");
        } finally {
            act(() => {
                useUIStateStore.getState().setUserPreferences({ sendBehavior: "enter" });
            });
        }
    });

    it("refuses a recorded Space or Shift+R, which type text, and keeps the stored chord", async () => {
        const user = userEvent.setup();

        renderSettings();

        const field = screen.getByLabelText("Send and Open Next Chat") as HTMLInputElement;

        for (const press of [{ key: " " }, { key: "R", shiftKey: true }]) {
            await user.click(screen.getByRole("button", { name: "Record Send and Open Next Chat" }));
            fireEvent.keyDown(document, press);
            fireEvent.keyUp(document, press);

            expect(field.value).toBe(formatShortcutForDisplay("ctrl+enter"));
        }
    });

    it("lets Cmd/Ctrl+Enter be recorded for another action while send-and-next is unbound in this send mode", async () => {
        act(() => {
            useUIStateStore.getState().setUserPreferences({ sendBehavior: "modEnter" });
        });

        try {
            renderSettings();
            recordShortcut("Archive Open Chat", "Enter");

            // The stored default of send-and-next is not active here, so it is not a second owner of the chord.
            await waitFor(() => {
                expect((screen.getByRole("button", { name: "Save Shortcuts" }) as HTMLButtonElement).disabled).toBe(false);
            });
            expect(screen.queryAllByRole("alert")).toHaveLength(0);
        } finally {
            act(() => {
                useUIStateStore.getState().setUserPreferences({ sendBehavior: "enter" });
            });
        }
    });

    it("says another action owns the chord, not the send mode, when Cmd/Ctrl+Enter went to another action and Enter sends again", () => {
        act(() => {
            useUIStateStore.setState({ keyboardShortcuts: { ...defaultKeyboardShortcuts, archiveThread: "ctrl+enter", sendAndNextThread: "ctrl+enter" } });
            useUIStateStore.getState().setUserPreferences({ sendBehavior: "enter" });
        });
        renderSettings();

        const field = screen.getByLabelText("Send and Open Next Chat");
        const text = accessibleDescription(field);

        // Announced once: the hint sits inside the row's description, which the field points at alone.
        expect(text.split("Another action uses this key combination, so it does not run the command")).toHaveLength(2);
        expect(text).not.toContain("current send mode");
    });

    it("refuses Ctrl+Shift+Enter for Send and Next while the model picker has Cmd+Shift+Enter: the editor reads them as one chord", async () => {
        const user = userEvent.setup();

        act(() => {
            useUIStateStore.setState({ keyboardShortcuts: { ...defaultKeyboardShortcuts, openModelPicker: "meta+shift+enter" } });
            useUIStateStore.getState().setUserPreferences({ sendBehavior: "enter" });
        });
        renderSettings();

        await user.click(screen.getByRole("button", { name: "Record Send and Open Next Chat" }));
        fireEvent.keyDown(document, { ctrlKey: true, key: "Enter", shiftKey: true });
        fireEvent.keyUp(document, { ctrlKey: true, key: "Enter", shiftKey: true });

        await waitFor(() => {
            expect((screen.getByRole("button", { name: "Save Shortcuts" }) as HTMLButtonElement).disabled).toBe(true);
        });
    });

    it("lets Cmd/Ctrl+Enter be recorded for an effort action while send-and-next is unbound in this send mode", async () => {
        act(() => {
            useUIStateStore.getState().setUserPreferences({ sendBehavior: "modEnter" });
        });

        try {
            renderSettings();
            recordShortcut("Increase Reasoning Effort", "Enter");

            await waitFor(() => {
                expect((screen.getByRole("button", { name: "Save Shortcuts" }) as HTMLButtonElement).disabled).toBe(false);
            });
            expect(screen.queryAllByRole("alert")).toHaveLength(0);
        } finally {
            act(() => {
                useUIStateStore.getState().setUserPreferences({ sendBehavior: "enter" });
            });
        }
    });

    it("shows the reason a stored send-and-next chord does not run as visible text", () => {
        act(() => {
            useUIStateStore.getState().setUserPreferences({ sendBehavior: "modEnter" });
        });

        try {
            renderSettings();

            const note = screen.getByText("This key does not run the command in the current send mode. Record another key to use it.");

            expect(note.className).not.toContain("sr-only");
        } finally {
            act(() => {
                useUIStateStore.getState().setUserPreferences({ sendBehavior: "enter" });
            });
        }
    });

    it("points the field at the row's description, so an active binding still has its guidance", () => {
        renderSettings();

        const field = screen.getByLabelText("Archive Open Chat");

        // The description names what the shortcut does: a removed target would leave the field with no guidance.
        expect(accessibleDescription(field)).toContain("Archive");
    });

    it("lets the stored send-and-next chord stay under another action when the send mode goes back to Enter, and other changes save", async () => {
        const user = userEvent.setup();

        act(() => {
            useUIStateStore.setState({ keyboardShortcuts: { ...defaultKeyboardShortcuts, archiveThread: "ctrl+enter", sendAndNextThread: "ctrl+enter" } });
            useUIStateStore.getState().setUserPreferences({ sendBehavior: "enter" });
        });
        renderSettings();
        // An unrelated change: the shared chord was shared before this save and the editor leaves the command off there.
        await user.click(screen.getByRole("button", { name: "Record Open Model Picker" }));
        fireEvent.keyDown(document, { ctrlKey: true, key: "j", shiftKey: true });
        fireEvent.keyUp(document, { ctrlKey: true, key: "j", shiftKey: true });

        await waitFor(() => {
            expect((screen.getByRole("button", { name: "Save Shortcuts" }) as HTMLButtonElement).disabled).toBe(false);
        });
        expect(screen.queryAllByRole("alert")).toHaveLength(0);
    });

    it("refuses a send-and-next chord a saved audio-recording binding owns, which the editor would leave to that binding", async () => {
        const user = userEvent.setup();

        act(() => {
            useUIStateStore.setState({ keyboardShortcuts: { ...defaultKeyboardShortcuts, audioRecord: "ctrl+shift+j" } });
            useUIStateStore.getState().setUserPreferences({ sendBehavior: "enter" });
        });
        renderSettings();

        await user.click(screen.getByRole("button", { name: "Record Send and Open Next Chat" }));
        fireEvent.keyDown(document, { ctrlKey: true, key: "J", shiftKey: true });
        fireEvent.keyUp(document, { ctrlKey: true, key: "J", shiftKey: true });

        await waitFor(() => {
            expect((screen.getByRole("button", { name: "Save Shortcuts" }) as HTMLButtonElement).disabled).toBe(true);
        });
    });

    it("drops the conflict hint once the other action's chord is edited away, though the saved one still owns it", async () => {
        act(() => {
            useUIStateStore.setState({ keyboardShortcuts: { ...defaultKeyboardShortcuts, archiveThread: "ctrl+enter", sendAndNextThread: "ctrl+enter" } });
            useUIStateStore.getState().setUserPreferences({ sendBehavior: "enter" });
        });
        renderSettings();

        const field = screen.getByLabelText("Send and Open Next Chat");

        expect(accessibleDescription(field)).toContain("Another action uses this key combination, so it does not run the command");

        // Archive moves to another chord in the form, unsaved: send-and-next is free there now.
        recordShortcut("Archive Open Chat", "j");

        await waitFor(() => {
            expect(accessibleDescription(field)).not.toContain("Another action uses this key combination, so it does not run the command");
        });
    });

    it("refuses a press on a paste position, which the editor keeps whatever letter the layout types there", async () => {
        const user = userEvent.setup();

        renderSettings();

        const field = screen.getByLabelText("Send and Open Next Chat") as HTMLInputElement;

        await user.click(screen.getByRole("button", { name: "Record Send and Open Next Chat" }));
        // Dvorak: the key in the V position types K, so this press is the editor's plain paste.
        fireEvent.keyDown(document, { code: "KeyV", ctrlKey: true, key: "K", shiftKey: true });
        fireEvent.keyUp(document, { code: "KeyV", ctrlKey: true, key: "K", shiftKey: true });

        expect(field.value).toBe(formatShortcutForDisplay("ctrl+enter"));
    });

    it("refuses a recorded Ctrl+Tab, which the browser takes before the page sees it", async () => {
        const user = userEvent.setup();

        renderSettings();

        const field = screen.getByLabelText("Send and Open Next Chat") as HTMLInputElement;

        await user.click(screen.getByRole("button", { name: "Record Send and Open Next Chat" }));
        fireEvent.keyDown(document, { ctrlKey: true, key: "Tab" });
        fireEvent.keyUp(document, { ctrlKey: true, key: "Tab" });

        expect(field.value).toBe(formatShortcutForDisplay("ctrl+enter"));
    });

    it("refuses a recorded Ctrl+Alt+J, which Windows reads as AltGr and the command would never run on", async () => {
        const user = userEvent.setup();

        renderSettings();

        const field = screen.getByLabelText("Send and Open Next Chat") as HTMLInputElement;

        await user.click(screen.getByRole("button", { name: "Record Send and Open Next Chat" }));
        fireEvent.keyDown(document, { altKey: true, ctrlKey: true, key: "j" });
        fireEvent.keyUp(document, { altKey: true, ctrlKey: true, key: "j" });

        expect(field.value).toBe(formatShortcutForDisplay("ctrl+enter"));
        expect(vi.mocked(toast.error)).toHaveBeenLastCalledWith(expect.stringContaining("Use Cmd/Ctrl or Alt with a key"));
    });

    it("shows a saved Send and Open Next Chat chord that the command refuses as cleared", () => {
        act(() => {
            useUIStateStore.setState({ keyboardShortcuts: { ...defaultKeyboardShortcuts, sendAndNextThread: "ctrl+r" } });
        });
        renderSettings();

        expect((screen.getByLabelText("Send and Open Next Chat") as HTMLInputElement).value).toBe("Not set");
    });

    it("saves the defaults to the server on reset", async () => {
        const user = userEvent.setup();

        act(() => {
            useUIStateStore.setState({ keyboardShortcuts: { ...defaultKeyboardShortcuts, newChat: "ctrl+j" } });
        });
        renderSettings();

        await user.click(screen.getByRole("button", { name: "Reset to Defaults" }));

        await waitFor(() => {
            expect(updateUserSettings).toHaveBeenCalledTimes(1);
        });
        expect((updateUserSettings.mock.lastCall?.[0].keyboardShortcuts ?? {}).newChat).toBe(defaultKeyboardShortcuts.newChat);
        // The server merges, so the bindings the page does not edit (audio, list navigation) must be sent too.
        expect(updateUserSettings.mock.lastCall?.[0].keyboardShortcuts ?? {}).toEqual(defaultKeyboardShortcuts);
        expect(useUIStateStore.getState().keyboardShortcuts).toEqual(defaultKeyboardShortcuts);
    });

    it("keeps the previous bindings when the reset cannot be saved", async () => {
        const user = userEvent.setup();

        act(() => {
            useUIStateStore.setState({ keyboardShortcuts: { ...defaultKeyboardShortcuts, newChat: "ctrl+j" } });
        });
        updateUserSettings.mockRejectedValueOnce(new Error("offline"));
        renderSettings();

        await user.click(screen.getByRole("button", { name: "Reset to Defaults" }));

        await waitFor(() => {
            expect(updateUserSettings).toHaveBeenCalledTimes(1);
        });
        await waitFor(() => {
            expect((screen.getByRole("button", { name: "Reset to Defaults" }) as HTMLButtonElement).disabled).toBe(false);
        });
        expect(useUIStateStore.getState().keyboardShortcuts.newChat).toBe("ctrl+j");
    });

    it("refuses to record a combination the backend would reject", () => {
        renderSettings();

        const before = (screen.getByLabelText("New Chat") as HTMLInputElement).value;

        recordShortcut("New Chat", ",");

        expect((screen.getByLabelText("New Chat") as HTMLInputElement).value).toBe(before);
    });

    it("ends a recording in progress when Reset starts, so a later key cannot change the form", async () => {
        const user = userEvent.setup();

        renderSettings();

        const before = (screen.getByLabelText("New Chat") as HTMLInputElement).value;

        await user.click(screen.getByRole("button", { name: "Record New Chat" }));
        fireEvent.keyDown(document, { ctrlKey: true, key: "j" });
        await user.click(screen.getByRole("button", { name: "Reset to Defaults" }));

        await waitFor(() => {
            expect(updateUserSettings).toHaveBeenCalledTimes(1);
        });
        await waitFor(() => {
            expect((screen.getByRole("button", { name: "Reset to Defaults" }) as HTMLButtonElement).disabled).toBe(false);
        });
        fireEvent.keyUp(document, { ctrlKey: true, key: "j" });

        expect((screen.getByLabelText("New Chat") as HTMLInputElement).value).toBe(before);
    });

    describe("the table", () => {
        /** The row of the command named `command`: a row's name starts with it. */
        const queryRow = (command: string) => screen.queryByRole("row", { name: (name) => name.startsWith(command) });
        const rowOf = (command: string) => screen.getByRole("row", { name: (name) => name.startsWith(command) });

        it("lists each command with its keys and when it runs, the fixed ones included", () => {
            renderSettings();

            for (const column of ["Command", "Keys", "When"]) {
                expect(screen.getByRole("columnheader", { name: column })).toBeTruthy();
            }

            expect(within(rowOf("New Chat")).getByRole("button", { name: "Record New Chat" })).toBeTruthy();
            expect(within(rowOf("New Chat")).getByRole("cell", { name: "Not typing in a field" })).toBeTruthy();

            const closeTab = rowOf("Close chat tab");

            expect(within(closeTab).getByText("Fixed")).toBeTruthy();
            expect(within(closeTab).queryByRole("button")).toBeNull();
        });

        it("filters by command, key and condition", async () => {
            renderSettings();

            const filter = screen.getByRole("searchbox", { name: "Filter shortcuts" });

            await userEvent.type(filter, "split view is on");
            expect(queryRow("New Chat")).toBeNull();
            expect(rowOf("Close chat tab")).toBeTruthy();

            await userEvent.clear(filter);
            await userEvent.type(filter, "zzz");
            expect(screen.getByText('No shortcuts match "zzz".')).toBeTruthy();
        });

        it("keeps a refused row in view whatever the filter says, since it is why Save is off", async () => {
            renderSettings();
            recordShortcut("New Chat", "k");
            await userEvent.type(screen.getByRole("searchbox", { name: "Filter shortcuts" }), "sidebar");

            await waitFor(() => {
                expect(rowOf("New Chat")).toBeTruthy();
            });
            expect(rowOf("Command Palette")).toBeTruthy();
            expect(queryRow("Open Model Picker")).toBeNull();
        });
    });
});
