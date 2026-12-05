// @vitest-environment jsdom

/**
 * A sheet edit still waiting for its autosave is saved when the editor goes away (another document opened), not dropped, and a
 * sheet that did not change is not saved again. Univer is faked at its module: the command listener is the seam, so the real
 * workbook is not exercised.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { UniverSheetEditor } from "./univer-sheet-editor";

const fake = vi.hoisted(() => {
    return {
        csv: "a,b",
        failRead: false,
        onCommand: undefined as (() => void) | undefined,
    };
});

// eslint-disable-next-line no-restricted-syntax -- the presets need a canvas Path2D that jsdom lacks; nothing to inject into
vi.mock("@univerjs/preset-sheets-core", () => {
    return {
        UniverSheetsCorePreset: () => {
            return {};
        },
    };
});
// eslint-disable-next-line no-restricted-syntax -- as above
vi.mock("@univerjs/preset-sheets-filter", () => {
    return {
        UniverSheetsFilterPreset: () => {
            return {};
        },
    };
});
// eslint-disable-next-line no-restricted-syntax -- as above
vi.mock("@univerjs/preset-sheets-find-replace", () => {
    return {
        UniverSheetsFindReplacePreset: () => {
            return {};
        },
    };
});
// eslint-disable-next-line no-restricted-syntax -- as above
vi.mock("@univerjs/preset-sheets-sort", () => {
    return {
        UniverSheetsSortPreset: () => {
            return {};
        },
    };
});

// eslint-disable-next-line no-restricted-syntax -- the workbook is the fake the tests read and change; real Univer needs a browser
vi.mock("@univerjs/presets", () => {
    return {
        createUniver: () => {
            return {
                univerAPI: {
                    addEvent: (_event: string, listener: () => void) => {
                        fake.onCommand = listener;

                        return { dispose: vi.fn() };
                    },
                    createWorkbook: vi.fn(),
                    dispose: vi.fn(),
                    Event: { CommandExecuted: "CommandExecuted" },
                    getActiveWorkbook: () => {
                        return {
                            save: () => {
                                if (fake.failRead) {
                                    throw new Error("workbook gone");
                                }

                                return { csv: fake.csv };
                            },
                        };
                    },
                },
            };
        },
        defaultTheme: {},
        LocaleType: { EN_US: "enUS" },
        mergeLocales: () => {
            return {};
        },
    };
});

// eslint-disable-next-line no-restricted-syntax -- it observes the real Univer DOM, which is not built here
vi.mock("./univer-accessibility", () => {
    return {
        observeUniverAccessibility: () => vi.fn(),
    };
});

// eslint-disable-next-line no-restricted-syntax -- the fake workbook snapshot is already a CSV string
vi.mock("./univer-utilities", () => {
    return {
        csvToUniverWorkbook: () => {
            return {};
        },
        univerWorkbookToCsv: (snapshot: { csv: string }) => snapshot.csv,
    };
});

const renderEditor = (onContentChange: (csv: string) => void) => {
    const root = createRoot(document.createElement("div"));

    act(() => {
        root.render(<UniverSheetEditor content="a,b" onContentChange={onContentChange} />);
    });

    return {
        unmount: () => {
            act(() => root.unmount());
        },
    };
};

beforeEach(() => {
    vi.useFakeTimers();
    fake.csv = "a,b";
    fake.failRead = false;
    fake.onCommand = undefined;
});

afterEach(() => {
    vi.useRealTimers();
});

describe("UniverSheetEditor unmount", () => {
    it("saves an edit still waiting for the autosave", () => {
        const onContentChange = vi.fn();
        const { unmount } = renderEditor(onContentChange);

        fake.csv = "a,b\n1,2";
        fake.onCommand?.();
        unmount();

        expect(onContentChange).toHaveBeenCalledTimes(1);
        expect(onContentChange).toHaveBeenCalledWith("a,b\n1,2");
    });

    it("does not save a second time once the autosave has run", () => {
        const onContentChange = vi.fn();
        const { unmount } = renderEditor(onContentChange);

        fake.csv = "a,b\n1,2";
        fake.onCommand?.();
        act(() => {
            vi.advanceTimersByTime(1500);
        });

        expect(onContentChange).toHaveBeenCalledTimes(1);

        unmount();

        expect(onContentChange).toHaveBeenCalledTimes(1);
    });

    it("saves nothing when a command left the sheet as it was, a selection for one", () => {
        const onContentChange = vi.fn();
        const { unmount } = renderEditor(onContentChange);

        fake.onCommand?.();
        unmount();

        expect(onContentChange).not.toHaveBeenCalled();
    });

    it("does not write a new version when a command leaves the sheet as it was, once the autosave has run", () => {
        const onContentChange = vi.fn();
        const { unmount } = renderEditor(onContentChange);

        fake.onCommand?.();
        act(() => {
            vi.advanceTimersByTime(1500);
        });

        expect(onContentChange).not.toHaveBeenCalled();

        unmount();

        expect(onContentChange).not.toHaveBeenCalled();
    });

    it("saves nothing when no command ran", () => {
        const onContentChange = vi.fn();
        const { unmount } = renderEditor(onContentChange);

        fake.csv = "a,b\n1,2";
        unmount();

        expect(onContentChange).not.toHaveBeenCalled();
    });

    it("keeps an edit pending when the autosave cannot read the sheet, and saves it on unmount", () => {
        const onContentChange = vi.fn();
        const { unmount } = renderEditor(onContentChange);

        fake.csv = "a,b\n1,2";
        fake.onCommand?.();
        fake.failRead = true;
        act(() => {
            vi.advanceTimersByTime(1500);
        });

        expect(onContentChange).not.toHaveBeenCalled();

        fake.failRead = false;
        unmount();

        expect(onContentChange).toHaveBeenCalledTimes(1);
        expect(onContentChange).toHaveBeenCalledWith("a,b\n1,2");
    });

    it("unmounts without throwing when the sheet cannot be read", () => {
        const onContentChange = vi.fn();
        const { unmount } = renderEditor(onContentChange);

        fake.onCommand?.();
        fake.failRead = true;

        expect(() => unmount()).not.toThrow();
        expect(onContentChange).not.toHaveBeenCalled();
    });
});
