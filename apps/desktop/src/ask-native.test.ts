import type { BrowserWindow } from "electron";
import { dialog } from "electron";
import { afterEach, describe, expect, it, vi } from "vitest";

import { askOn, guardRecording } from "./ask-native.js";

vi.mock("electron", () => {
    const answer = { checkboxChecked: false, response: 1 };

    return { dialog: { showMessageBox: vi.fn(async () => answer) } };
});

const QUESTION = { accept: "Install", detail: "All of it.", message: "Install?" };
const windowThat = (isVisible: boolean): BrowserWindow => ({ isVisible: () => isVisible } as BrowserWindow);
const platform = Object.getOwnPropertyDescriptor(process, "platform") as PropertyDescriptor;

afterEach(() => {
    Object.defineProperty(process, "platform", platform);
    vi.mocked(dialog.showMessageBox).mockClear();
});

describe("where a native question goes", () => {
    const own = windowThat(true);
    const main = windowThat(true);
    const recording = { isRecording: true, main, os: "darwin", parent: undefined };

    it.each([
        ["on its own window, also while a recording runs", { ...recording, parent: own }, own, 0],
        ["on the main window while a recording runs, where it would stop everything else", recording, main, 0],
        ["on its own once the recording has ended, when the main window cannot be seen", { ...recording, main: windowThat(false) }, undefined, 1],
        ["on its own once the recording has ended, when there is no main window", { ...recording, main: undefined }, undefined, 1],
        ["on its own when nothing is recorded", { ...recording, isRecording: false }, undefined, 0],
        ["on its own where that stops nothing", { ...recording, os: "win32" }, undefined, 0],
    ])("%s", async (_name, { isRecording, main: mainWindow, os, parent }, place, interrupted) => {
        const interrupt = vi.fn(async () => {
            expect(dialog.showMessageBox).not.toHaveBeenCalled();
        });

        Object.defineProperty(process, "platform", { value: os });
        guardRecording({ interrupt, isRecording: () => isRecording, mainWindow: () => mainWindow });

        expect(await askOn(parent, QUESTION)).toBe(true);
        expect(interrupt).toHaveBeenCalledTimes(interrupted);

        const shown = vi.mocked(dialog.showMessageBox).mock.lastCall as unknown[];

        expect(shown.length === 2 ? shown[0] : undefined).toBe(place);
        expect(shown.at(-1)).toMatchObject({ buttons: ["Cancel", "Install"], defaultId: 0, detail: "All of it." });
    });
});
