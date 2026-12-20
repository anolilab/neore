/**
 * A recorded chord the browser or the system takes before the page sees it is flagged on its row as a note, not an error:
 * the form still saves it.
 */

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { DesktopPlatform } from "@/features/download/lib/detect-platform";
import { defaultKeyboardShortcuts, useUIStateStore } from "@/features/layout/stores/ui-state-store";

import KeyboardShortcutsSettings from "./keyboard-shortcuts-settings";

const { environment, updateUserSettings } = vi.hoisted(() => {
    return {
        environment: { inDesktopShell: false, platform: "windows" as DesktopPlatform },
        updateUserSettings: vi.fn(async (_variables: unknown) => null),
    };
});

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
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

// jsdom's user agent is no platform's, so the page is told where it runs.
vi.mock("@/features/download/lib/detect-platform", () => {
    return {
        detectPlatform: () => {
            return { platform: environment.platform };
        },
    };
});

vi.mock("@/lib/native/bridge", () => {
    return { isNativeShell: () => environment.inDesktopShell };
});

vi.mock("sonner", () => {
    return { toast: { error: vi.fn(), info: vi.fn(), success: vi.fn() } };
});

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

const renderForm = () =>
    render(
        <QueryClientProvider client={new QueryClient()}>
            <KeyboardShortcutsSettings />
        </QueryClientProvider>,
    );

const record = (label: string, chord: Partial<Pick<KeyboardEventInit, "altKey" | "ctrlKey" | "shiftKey">> & { key: string }) => {
    fireEvent.click(screen.getByRole("button", { name: `Record ${label}` }));
    fireEvent.keyDown(document, chord);
    fireEvent.keyUp(document, chord);
};

/** The row ids of every note with this text: the defaults already put a note on New Chat and New Temporary Chat on Windows. */
const noteIds = (text: string): string[] => screen.queryAllByText(text).map((element) => element.id);

const INCREASE_EFFORT_FIELD = /Increase Reasoning Effort/u;
const BROWSER_NOTE = "Your browser may take this key combination before Neore sees it, so the shortcut might not run. You can still save it.";
const APP_MENU_NOTE = "The desktop app's menu may take this key combination before Neore sees it, so the shortcut might not run. You can still save it.";
const SYSTEM_NOTE = "Your system may take this key combination before Neore sees it, so the shortcut might not run. You can still save it.";

describe("KeyboardShortcutsSettings reserved chords", () => {
    beforeEach(() => {
        updateUserSettings.mockClear();
        environment.inDesktopShell = false;
        environment.platform = "windows";
        act(() => {
            useUIStateStore.setState({ keyboardShortcuts: { ...defaultKeyboardShortcuts } });
        });
    });

    it("notes a recorded browser chord on its row and still saves it", async () => {
        renderForm();
        record("Increase Reasoning Effort", { ctrlKey: true, key: "w" });

        await waitFor(() => {
            expect(noteIds(BROWSER_NOTE)).toContain("increaseEffort-reserved");
        });

        // The note sits in the row's description, which the field points to, and is not an alert.
        expect(screen.getByRole("textbox", { name: INCREASE_EFFORT_FIELD }).getAttribute("aria-describedby")).toBe("increaseEffort-description");
        expect(screen.queryByRole("alert")).toBeNull();

        const save = screen.getByRole("button", { name: "Save Shortcuts" });

        await waitFor(() => {
            expect((save as HTMLButtonElement).disabled).toBe(false);
        });
        fireEvent.click(save);

        await waitFor(() => {
            expect(updateUserSettings).toHaveBeenCalledTimes(1);
        });
        expect(updateUserSettings.mock.calls[0]?.[0]).toMatchObject({ keyboardShortcuts: { increaseEffort: "ctrl+w" } });
    });

    it("notes a chord the system takes", async () => {
        renderForm();
        record("Increase Reasoning Effort", { altKey: true, key: "F4" });

        await waitFor(() => {
            expect(noteIds(SYSTEM_NOTE)).toStrictEqual(["increaseEffort-reserved"]);
        });
    });

    it("notes a stored default that is a browser chord, not only a recorded one", async () => {
        renderForm();

        // New Chat (Ctrl+N) and New Temporary Chat (Ctrl+Shift+N) default to browser chords on Windows.
        await waitFor(() => {
            expect(noteIds(BROWSER_NOTE).toSorted((first, second) => first.localeCompare(second))).toStrictEqual([
                "newChat-reserved",
                "newTemporaryChat-reserved",
            ]);
        });
    });

    it("drops the note when the chord is changed or cleared", async () => {
        renderForm();
        record("Increase Reasoning Effort", { ctrlKey: true, key: "w" });
        await waitFor(() => {
            expect(noteIds(BROWSER_NOTE)).toContain("increaseEffort-reserved");
        });

        record("Increase Reasoning Effort", { altKey: true, key: "ArrowUp" });

        await waitFor(() => {
            expect(noteIds(BROWSER_NOTE)).not.toContain("increaseEffort-reserved");
        });
    });

    it("shows no note for a free chord", async () => {
        renderForm();
        record("Increase Reasoning Effort", { altKey: true, key: "ArrowUp" });

        await waitFor(() => {
            expect(screen.getByRole("textbox", { name: INCREASE_EFFORT_FIELD })).toBeTruthy();
        });
        expect(noteIds(BROWSER_NOTE)).not.toContain("increaseEffort-reserved");
        expect(noteIds(SYSTEM_NOTE)).not.toContain("increaseEffort-reserved");
    });

    it("shows no note where the platform is not known", async () => {
        environment.platform = "other";
        renderForm();
        record("Increase Reasoning Effort", { ctrlKey: true, key: "w" });

        await waitFor(() => {
            expect(screen.getByRole("textbox", { name: INCREASE_EFFORT_FIELD })).toBeTruthy();
        });
        expect([...noteIds(BROWSER_NOTE), ...noteIds(SYSTEM_NOTE)]).toStrictEqual([]);
    });

    it("leaves a browser tab chord alone in the desktop shell", async () => {
        environment.inDesktopShell = true;
        renderForm();
        record("Increase Reasoning Effort", { ctrlKey: true, key: "t" });

        await waitFor(() => {
            expect(screen.getByRole("textbox", { name: INCREASE_EFFORT_FIELD })).toBeTruthy();
        });
        expect([...noteIds(BROWSER_NOTE), ...noteIds(SYSTEM_NOTE), ...noteIds(APP_MENU_NOTE)]).toStrictEqual([]);
    });

    it("notes a chord the desktop shell's menu takes, and still saves it", async () => {
        environment.inDesktopShell = true;
        renderForm();
        record("Increase Reasoning Effort", { ctrlKey: true, key: "w" });

        await waitFor(() => {
            expect(noteIds(APP_MENU_NOTE)).toStrictEqual(["increaseEffort-reserved"]);
        });
        expect(noteIds(BROWSER_NOTE)).toStrictEqual([]);

        const save = screen.getByRole("button", { name: "Save Shortcuts" });

        await waitFor(() => {
            expect((save as HTMLButtonElement).disabled).toBe(false);
        });
        fireEvent.click(save);

        await waitFor(() => {
            expect(updateUserSettings).toHaveBeenCalledTimes(1);
        });
        expect(updateUserSettings.mock.calls[0]?.[0]).toMatchObject({ keyboardShortcuts: { increaseEffort: "ctrl+w" } });
    });
});
