// @vitest-environment jsdom

/**
 * A design edit still waiting for its autosave is saved when the editor goes away (another document opened), not dropped.
 * Fabric is faked at the `fabric` module: the listeners the editor registers are the seam, so the real canvas is not exercised.
 */
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { FabricCanvasEditor } from "./fabric-canvas-editor";

type Listener = () => void;

const fake = vi.hoisted(() => {
    return {
        canvas: undefined as { enableRetinaScaling: boolean; getRetinaScaling: () => number } | undefined,
        /** The size of the exported picture against the design's own, the zoom included. */
        exportedAt: undefined as number | undefined,
        failExport: false,
        json: { objects: [], version: "test" } as Record<string, unknown>,
        listeners: {} as Record<string, Listener[] | undefined>,
        loadCalls: 0,
        loaded: [] as unknown[],
        loadFailed: undefined as ((error: Error) => void) | undefined,
        loadFinished: undefined as (() => void) | undefined,
        remove: vi.fn(),
        setDimensions: vi.fn(),
        zoom: 1,
    };
});

// eslint-disable-next-line no-restricted-syntax -- no macro transform in this package's vitest; nothing to inject into
vi.mock("@lingui/react/macro", () => {
    const t = (strings: TemplateStringsArray | string, ...values: unknown[]) =>
        typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values);

    return {
        useLingui: () => {
            return { t };
        },
    };
});

// eslint-disable-next-line no-restricted-syntax -- a side panel that is not under test
vi.mock("./canvas-element-palette", () => {
    return { default: () => null };
});

// eslint-disable-next-line no-restricted-syntax -- a side panel that is not under test
vi.mock("./canvas-property-panel", () => {
    return { default: () => null };
});

// eslint-disable-next-line no-restricted-syntax -- the canvas is the fake whose listeners the tests fire; real Fabric needs a browser canvas
vi.mock("fabric", () => {
    // eslint-disable-next-line prefer-arrow-callback -- `new` needs a function, not an arrow
    const FakeCanvas = vi.fn(function createCanvas() {
        const canvas = {
            add: vi.fn(),
            discardActiveObject: vi.fn(),
            dispose: vi.fn(),
            enableRetinaScaling: true,
            getActiveObject: () => undefined,
            getActiveObjects: () => ["a selected shape"],
            getObjects: () => [],
            getRetinaScaling: () => 3,
            getZoom: () => fake.zoom,
            loadFromJSON: (json: unknown) => {
                fake.loadCalls += 1;
                fake.loaded.push(json);

                return new Promise<void>((resolve, reject) => {
                    fake.loadFinished = resolve;
                    fake.loadFailed = reject;
                });
            },
            on: (event: string, listener: Listener) => {
                fake.listeners[event] = [...(fake.listeners[event] ?? []), listener];
            },
            remove: fake.remove,
            renderAll: vi.fn(),
            setDimensions: fake.setDimensions,
            setZoom: (zoom: number) => {
                fake.zoom = zoom;
            },
            toDataURL: ({ multiplier }: { multiplier: number }) => {
                fake.exportedAt = multiplier * fake.zoom;

                if (fake.failExport) {
                    throw new Error("tainted canvas");
                }

                return "data:image/png;base64,PREVIEW";
            },
            toJSON: () => fake.json,
        };

        fake.canvas = canvas;

        return canvas;
    });
    const Shape = vi.fn();

    return { ActiveSelection: Shape, Canvas: FakeCanvas, Circle: Shape, IText: Shape, Line: Shape, PencilBrush: Shape, Rect: Shape };
});

const emit = (event: string) => {
    const listeners = fake.listeners[event] ?? [];

    for (const listener of listeners) {
        listener();
    }
};

const clickUndo = (container: HTMLElement) => {
    act(() => {
        container.querySelector<HTMLButtonElement>('button[aria-label="Undo"]')?.click();
    });
};

const renderEditor = (onSave: (json: Record<string, unknown>, preview: string) => void, side = 100) => {
    const container = document.createElement("div");
    const root = createRoot(container);

    act(() => {
        root.render(<FabricCanvasEditor canvasJson={{ objects: [] }} height={side} onSave={onSave} width={side} />);
    });

    return {
        container,
        unmount: () => {
            act(() => root.unmount());
        },
    };
};

/** Lets the dynamic `fabric` import and the editor's mount effect finish, and the JSON load too when asked. */
const settle = async (finishLoad: boolean) => {
    await act(async () => {
        await vi.dynamicImportSettled();
    });

    if (finishLoad) {
        await act(async () => {
            fake.loadFinished?.();
        });
    }
};

beforeEach(() => {
    vi.useFakeTimers();
    // Neither is in jsdom, which has no layout to watch or to scroll.
    vi.stubGlobal(
        "ResizeObserver",
        class {
            public disconnect = vi.fn();

            public observe = vi.fn();
        },
    );
    Element.prototype.scrollTo = vi.fn();
    fake.exportedAt = undefined;
    fake.failExport = false;
    fake.remove.mockClear();
    fake.setDimensions.mockClear();
    fake.zoom = 1;
    fake.json = { objects: [], version: "test" };
    fake.listeners = {};
    fake.loadCalls = 0;
    fake.loaded = [];
    fake.loadFailed = undefined;
    fake.loadFinished = undefined;
});

afterEach(() => {
    vi.useRealTimers();
});

describe("FabricCanvasEditor unmount", () => {
    it("saves an edit still waiting for the autosave", async () => {
        const onSave = vi.fn();
        const { unmount } = renderEditor(onSave);

        await settle(true);
        act(() => emit("object:modified"));
        unmount();

        expect(onSave).toHaveBeenCalledTimes(1);
        expect(onSave).toHaveBeenCalledWith({ objects: [], version: "test" }, "data:image/png;base64,PREVIEW");
    });

    it("does not save a second time once the autosave has run", async () => {
        const onSave = vi.fn();
        const { unmount } = renderEditor(onSave);

        await settle(true);
        act(() => emit("object:modified"));
        act(() => {
            vi.advanceTimersByTime(1500);
        });

        expect(onSave).toHaveBeenCalledTimes(1);

        unmount();

        expect(onSave).toHaveBeenCalledTimes(1);
    });

    it("saves nothing when nothing was edited", async () => {
        const onSave = vi.fn();
        const { unmount } = renderEditor(onSave);

        await settle(true);
        unmount();

        expect(onSave).not.toHaveBeenCalled();
    });

    it("does not save the events of the load itself, which would write a half-loaded canvas over the document", async () => {
        const onSave = vi.fn();
        const { unmount } = renderEditor(onSave);

        await settle(false);
        act(() => emit("object:added"));
        unmount();

        expect(onSave).not.toHaveBeenCalled();
    });

    it("does not save a design that was only opened, when its load ends within the autosave delay", async () => {
        const onSave = vi.fn();
        const { unmount } = renderEditor(onSave);

        await settle(false);
        act(() => emit("object:added"));
        await act(async () => {
            fake.loadFinished?.();
        });
        act(() => {
            vi.advanceTimersByTime(1500);
        });

        expect(onSave).not.toHaveBeenCalled();

        unmount();

        expect(onSave).not.toHaveBeenCalled();
    });

    it("keeps an edit pending when the autosave cannot read the canvas, and saves it on unmount", async () => {
        const onSave = vi.fn();
        const { unmount } = renderEditor(onSave);

        await settle(true);
        act(() => emit("object:modified"));
        fake.failExport = true;
        act(() => {
            vi.advanceTimersByTime(1500);
        });

        expect(onSave).not.toHaveBeenCalled();

        fake.failExport = false;
        unmount();

        expect(onSave).toHaveBeenCalledTimes(1);
    });

    it("saves the canvas as it was before an undo that is still reloading, and nothing more after the editor is gone", async () => {
        const onSave = vi.fn();
        const { container, unmount } = renderEditor(onSave);

        await settle(true);
        fake.json = { objects: [{ type: "rect" }], version: "edited" };
        act(() => emit("object:modified"));
        act(() => {
            container.querySelector<HTMLButtonElement>('button[aria-label="Undo"]')?.click();
        });

        // The canvas is half loaded from here on.
        fake.json = { objects: [], version: "half-loaded" };
        unmount();

        expect(onSave).toHaveBeenCalledTimes(1);
        expect(onSave).toHaveBeenCalledWith({ objects: [{ type: "rect" }], version: "edited" }, "data:image/png;base64,PREVIEW");

        await act(async () => {
            fake.loadFinished?.();
        });
        act(() => {
            vi.advanceTimersByTime(1500);
        });

        expect(onSave).toHaveBeenCalledTimes(1);
    });

    it("unmounts without throwing when the canvas cannot be exported", async () => {
        const onSave = vi.fn();
        const { unmount } = renderEditor(onSave);

        await settle(true);
        act(() => emit("object:modified"));
        fake.failExport = true;

        expect(() => unmount()).not.toThrow();
        expect(onSave).not.toHaveBeenCalled();
    });

    it("keeps saving after an undo whose reload failed", async () => {
        const onSave = vi.fn();
        const { container, unmount } = renderEditor(onSave);

        await settle(true);
        act(() => emit("object:modified"));
        act(() => {
            vi.advanceTimersByTime(1500);
        });
        clickUndo(container);
        await act(async () => {
            fake.loadFailed?.(new Error("bad json"));
        });
        act(() => emit("object:modified"));
        act(() => {
            vi.advanceTimersByTime(1500);
        });

        expect(onSave).toHaveBeenCalledTimes(2);

        unmount();

        expect(onSave).toHaveBeenCalledTimes(2);
    });

    it("saves an edit that was pending before an undo whose reload failed, with no new edit", async () => {
        const onSave = vi.fn();
        const { container } = renderEditor(onSave);

        await settle(true);
        act(() => emit("object:modified"));
        clickUndo(container);
        await act(async () => {
            fake.loadFailed?.(new Error("bad json"));
        });
        act(() => {
            vi.advanceTimersByTime(1500);
        });

        expect(onSave).toHaveBeenCalledTimes(1);
    });

    it("puts the entry of a failed undo back, so the next undo shows it again", async () => {
        const onSave = vi.fn();
        const { container } = renderEditor(onSave);

        await settle(true);
        fake.json = { objects: [{ type: "rect" }], version: "edited" };
        act(() => emit("object:modified"));
        clickUndo(container);
        await act(async () => {
            fake.loadFailed?.(new Error("bad json"));
        });
        clickUndo(container);

        expect(fake.loaded[1]).toEqual(fake.loaded[2]);
    });

    it("ignores a second undo while the first reload is under way", async () => {
        const onSave = vi.fn();
        const { container, unmount } = renderEditor(onSave);

        await settle(true);
        fake.json = { objects: [{ type: "rect" }], version: "edited" };
        act(() => emit("object:modified"));
        clickUndo(container);
        clickUndo(container);

        expect(fake.loadCalls).toBe(2);

        fake.json = { objects: [], version: "half-loaded" };
        unmount();

        expect(onSave).toHaveBeenCalledTimes(1);
        expect(onSave).toHaveBeenCalledWith({ objects: [{ type: "rect" }], version: "edited" }, "data:image/png;base64,PREVIEW");
    });
});

describe("FabricCanvasEditor keys and zoom", () => {
    it("deletes the selection on Backspace, but not while a box is typed in, the chat's beside the editor included", async () => {
        const editor = renderEditor(vi.fn());
        const box = document.createElement("input");

        document.body.append(box);
        await settle(true);

        const press = (target: EventTarget) => {
            const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key: "Backspace" });

            act(() => {
                target.dispatchEvent(event);
            });

            return event;
        };

        const typed = press(box);

        expect(typed.defaultPrevented).toBe(false);
        expect(fake.remove).not.toHaveBeenCalled();

        press(document.body);

        expect(fake.remove).toHaveBeenCalledWith("a selected shape");

        box.remove();
        editor.unmount();
    });

    it("zooms the canvas with its content, and saves the picture at the size it always has", async () => {
        const onSave = vi.fn();
        const editor = renderEditor(onSave);

        await settle(true);

        act(() => {
            editor.container.querySelector<HTMLButtonElement>('button[aria-label="Zoom Out"]')?.click();
        });

        expect(fake.zoom).toBeCloseTo(0.9);
        expect(fake.setDimensions).toHaveBeenLastCalledWith({ height: 90, width: 90 });

        emit("object:modified");
        act(() => {
            vi.advanceTimersByTime(1500);
        });

        expect(onSave).toHaveBeenCalledOnce();
        expect(fake.exportedAt).toBeCloseTo(0.5);

        editor.unmount();
    });

    it("draws a design that is zoomed in with no more pixels than a phone's browser can hold", async () => {
        vi.stubGlobal("devicePixelRatio", 3);

        const editor = renderEditor(vi.fn(), 1080);

        await settle(true);

        expect(fake.canvas?.getRetinaScaling()).toBe(3);

        for (let step = 0; step < 40; step += 1) {
            act(() => {
                editor.container.querySelector<HTMLButtonElement>('button[aria-label="Zoom In"]')?.click();
            });
        }

        expect(fake.zoom).toBeCloseTo(5);
        expect(1080 * 5 * (fake.canvas?.getRetinaScaling() ?? 0)).toBeLessThanOrEqual(4096.5);

        // A picture to save is drawn at its own size.
        Object.assign(fake.canvas ?? {}, { enableRetinaScaling: false });

        expect(fake.canvas?.getRetinaScaling()).toBe(1);

        editor.unmount();
        vi.unstubAllGlobals();
    });
});
