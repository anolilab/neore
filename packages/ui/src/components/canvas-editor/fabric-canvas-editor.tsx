/**
 * FabricCanvasEditor — Interactive Fabric.js canvas editor for design documents.
 *
 * This component is designed to be **code-split** (lazy-loaded) to avoid including
 * Fabric.js (~200KB gzip) in the main bundle. Import via:
 *
 * ```ts
 * const FabricCanvasEditor = lazy(() => import("@neore/ui/components/canvas-editor/fabric-canvas-editor"));
 * ```
 *
 * Features:
 * - Load/save Fabric.js JSON (via `canvasJson` / `onSave` props)
 * - Object manipulation: select, move, resize, rotate
 * - Drawing tools: text, rect, circle, line, freehand
 * - Layer controls: bring forward, send back
 * - Property panel for selected objects
 * - Element palette with shapes, text presets, and image upload
 * - Zoom by buttons, and by two fingers, which also move the design; one finger selects, drags and draws
 * - Undo/redo stack
 * - Keyboard shortcuts: Delete, Ctrl+Z, Ctrl+Y, Ctrl+C, Ctrl+V, Ctrl+A
 * - Auto-save with debounce (1500ms)
 * - PNG preview generation on save
 */

"use client";

import { useLingui } from "@lingui/react/macro";
import {
    ArrowLeftIcon,
    ArrowRightIcon,
    ArrowUUpLeftIcon,
    ArrowUUpRightIcon,
    CircleIcon,
    CursorIcon,
    DotsThreeIcon,
    MinusIcon,
    PencilSimpleIcon,
    PlusIcon,
    SidebarSimpleIcon,
    SquareIcon,
    TextTIcon,
    TrashIcon,
} from "@phosphor-icons/react";
import MOBILE_BREAKPOINT_QUERY from "@ui/utils/breakpoints";
import cn from "@ui/utils/cn";
import type { Canvas, CanvasEvents, FabricObject, TOptions } from "fabric";
import { ActiveSelection, Circle, IText, Line, PencilBrush, Rect } from "fabric";
import type { FC, ReactNode } from "react";
import { memo, useCallback, useEffect, useRef, useState } from "react";
import { useMediaMatch } from "rooks";

import CanvasElementPalette from "./canvas-element-palette";
import { pixelRatioFor } from "./canvas-pixels";
import CanvasPropertyPanel from "./canvas-property-panel";
import type TouchCanvas from "./touch-canvas";
import { followTwoFingers, withinZoomLimits } from "./two-finger-view";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export type DesignTool = "select" | "text" | "rect" | "circle" | "line" | "pencil";

export interface FabricCanvasEditorProps {
    /** Background color (hex). */
    backgroundColor?: string;
    /** Initial Fabric.js JSON to load. */
    canvasJson?: Record<string, unknown>;
    /** Dark mode for editor chrome (canvas itself uses backgroundColor). */
    darkMode?: boolean;
    /** Canvas height in pixels. */
    height: number;
    /** Called when canvas has unsaved changes. */
    onDirty?: () => void;
    /** Called on save with canvas JSON + PNG data URL preview. */
    onSave?: (canvasJson: Record<string, unknown>, previewDataUrl: string) => void;
    /** Read-only mode. */
    readOnly?: boolean;
    /** Canvas width in pixels. */
    width: number;
}

// ---------------------------------------------------------------------------
// Undo/Redo Manager
// ---------------------------------------------------------------------------

interface HistoryState {
    json: string;
}

const createHistoryManager = (maxSize = 50) => {
    const undoStack: HistoryState[] = [];
    const redoStack: HistoryState[] = [];
    let ignoreChanges = false;

    return {
        get canRedo() {
            return redoStack.length > 0;
        },
        get canUndo() {
            return undoStack.length > 0;
        },
        push(json: string) {
            if (ignoreChanges) {
                return;
            }

            undoStack.push({ json });

            if (undoStack.length > maxSize) {
                undoStack.shift();
            }

            redoStack.length = 0;
        },
        pushToRedo(json: string) {
            redoStack.push({ json });
        },
        redo(): string | null {
            const state = redoStack.pop();

            if (!state) {
                return null;
            }

            return state.json;
        },
        /** Takes back a `redo()` whose entry could not be shown: the entry goes back on the redo stack. */
        restoreRedone(json: string) {
            undoStack.pop();
            redoStack.push({ json });
        },
        /** Takes back an `undo()` whose entry could not be shown: the entry goes back on the undo stack. */
        restoreUndone(json: string) {
            redoStack.pop();
            undoStack.push({ json });
        },
        setIgnore(value: boolean) {
            ignoreChanges = value;
        },
        undo(): string | null {
            const state = undoStack.pop();

            if (!state) {
                return null;
            }

            return state.json;
        },
    };
};

// ---------------------------------------------------------------------------
// Toolbar button helper
// ---------------------------------------------------------------------------

const ToolButton: FC<{
    active?: boolean;
    children: ReactNode;
    className?: string;
    disabled?: boolean;
    /** For a button that unfolds others. */
    expanded?: boolean;
    label: string;
    onClick: () => void;
}> = ({ active, children, className, disabled, expanded, label, onClick }) => (
    <button
        aria-expanded={expanded}
        aria-label={label}
        aria-pressed={active}
        className={cn(
            "flex size-8 items-center justify-center rounded-md transition-colors max-md:pointer-coarse:size-11",
            active ? "bg-primary text-primary-foreground" : "hover:bg-accent text-foreground",
            disabled ? "cursor-not-allowed opacity-30" : "cursor-pointer",
            className,
        )}
        disabled={disabled}
        onClick={onClick}
        title={label}
        type="button"
    >
        {children}
    </button>
);

/** A group of tools: set apart by a line, or on a phone part of the one row they share. */
const GROUP = "mr-1 flex items-center gap-0.5 border-r pr-2 max-md:contents";
/** On a phone, a side panel lies under the canvas. Over the keyboard the one being typed in has the room to itself. */
const PHONE_PANEL =
    "h-[45%] w-full shrink-0 border-x-0 border-t in-data-[keyboard=open]:focus-within:h-full pointer-coarse:[&_button]:min-h-11 [&_input]:text-base pointer-coarse:[&_input]:min-h-11 [&_input[type=color]]:w-11 [&_input[type=number]]:w-24 [&_select]:text-base pointer-coarse:[&_select]:min-h-11";
/** Room around a design that is fitted into the editor, in pixels. */
const FIT_GAP = 16;

/**
 * The area of a selection's corner that a finger can take, in pixels on the screen: 44, and less on a small shape, whose corners would
 * otherwise leave nothing to drag it by.
 */
const touchCornerSize = (side: number): number => Math.round(Math.min(44, Math.max(24, side / 3)));

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

/** Pixels to the point of the screen. Fabric takes no less than one, which a page zoomed out in the browser reports. */
const screenRatio = (): number => Math.max(1, window.devicePixelRatio);

/** Whether a key pressed on `target` belongs to a box being typed in: one of the editor's fields, or the chat's message box beside it. */
const isTypedInto = (target: EventTarget | null): boolean =>
    target instanceof HTMLElement && (target.isContentEditable || target.matches("input, select, textarea"));

/** The canvas as it is saved, whatever zoom it is looked at. Null when it cannot be read (a tainted canvas throws on export), so an unmount can go on. */
const snapshotCanvas = (canvas: Canvas): { json: Record<string, unknown>; preview: string } | null => {
    try {
        return { json: canvas.toJSON() as Record<string, unknown>, preview: canvas.toDataURL({ format: "png", multiplier: 0.5 / canvas.getZoom() }) };
    } catch {
        return null;
    }
};

const FabricCanvasEditor: FC<FabricCanvasEditorProps> = memo(
    ({ backgroundColor = "#ffffff", canvasJson, darkMode = false, height, onDirty, onSave, readOnly = false, width }) => {
        const { t } = useLingui();
        const canvasElementRef = useRef<HTMLCanvasElement>(null);
        const fabricRef = useRef<Canvas | null>(null);
        const historyRef = useRef(createHistoryManager());
        const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
        // An edit made after the document loaded and not saved yet. The events of a load (the first one, or an undo or redo reloading
        // the canvas) do not count, and the canvas is not exported while one is under way: it would write a half-loaded canvas over the document.
        const loadedRef = useRef(false);
        const unsavedEditRef = useRef(false);
        // The canvas as it was when an undo or redo began reloading it with an edit pending, for an unmount that comes mid-reload.
        const reloadSnapshotRef = useRef<ReturnType<typeof snapshotCanvas>>(null);
        const [activeTool, setActiveTool] = useState<DesignTool>("select");
        const [canUndo, setCanUndo] = useState(false);
        const [canRedo, setCanRedo] = useState(false);
        const [zoom, setZoom] = useState(1);
        // How finely the canvas is drawn at its present size.
        const pixelRatioRef = useRef(1);
        const [showPalette, setShowPalette] = useState(true);
        const [showProperties, setShowProperties] = useState(true);
        // On a phone the panels lie under the canvas, one at a time, and the canvas has the room to itself at first.
        const isPhone = useMediaMatch(MOBILE_BREAKPOINT_QUERY);
        const [phonePanel, setPhonePanel] = useState<"palette" | "properties" | undefined>(undefined);
        const [areMoreShown, setAreMoreShown] = useState(false);
        const containerRef = useRef<HTMLDivElement>(null);
        // The point of the design in the middle of the view, as a part of its size. Kept while the zoom or the room changes.
        const centreRef = useRef({ x: 0.5, y: 0.5 });
        // A phone shows the whole design, whatever room there is, until the person zooms.
        const fitRef = useRef<"fitted" | "off" | "on">("on");
        // Force re-render of panels when canvas initializes
        const [canvasReady, setCanvasReady] = useState(false);
        // The canvas for the side panels, as state: `fabricRef` is for handlers,
        // and a ref may not be read during render.
        const [panelCanvas, setPanelCanvas] = useState<TouchCanvas | null>(null);
        // The latest callbacks, for the listeners the mount effect registers once.
        const onSaveRef = useRef(onSave);
        const onDirtyRef = useRef(onDirty);

        useEffect(() => {
            onSaveRef.current = onSave;
            onDirtyRef.current = onDirty;
        }, [onDirty, onSave]);

        // ---- Auto-save (debounced) ----
        // Declared before the mount effect that registers it, and stable: it reads
        // the latest `onSave` when the timer fires, not the one from mount.
        const scheduleSave = useCallback(() => {
            if (saveTimerRef.current) {
                clearTimeout(saveTimerRef.current);
            }

            saveTimerRef.current = setTimeout(() => {
                const canvas = fabricRef.current;
                const save = onSaveRef.current;

                // A reload under way schedules its own save once it is done. The events of the load itself start this timer too, and a
                // design that was only opened is not saved as a new version. A canvas that cannot be read keeps its edit pending, for the
                // save on unmount to try again.
                if (!canvas || !save || !loadedRef.current || !unsavedEditRef.current) {
                    return;
                }

                const snapshot = snapshotCanvas(canvas);

                if (!snapshot) {
                    return;
                }

                unsavedEditRef.current = false;
                save(snapshot.json, snapshot.preview);
            }, 1500);
        }, []);

        // ---- Initialize Fabric.js canvas ----
        useEffect(() => {
            let mounted = true;

            // Kicks off `loadFromJSON` synchronously so the `object:added` events it
            // emits still reach the listeners registered below, exactly as the
            // previous `.then()` nesting did.
            const loadInitialJson = async (canvas: Canvas, json: NonNullable<FabricCanvasEditorProps["canvasJson"]>) => {
                await canvas.loadFromJSON(json);
                canvas.renderAll();
                historyRef.current.setIgnore(false);
                // Save initial state for undo baseline
                historyRef.current.push(JSON.stringify(canvas.toJSON()));
                loadedRef.current = true;
                setCanvasReady(true);
            };

            // Dynamic import to ensure tree-shaking for SSR
            const initCanvas = async () => {
                const { default: TouchCanvas } = await import("./touch-canvas");

                if (!mounted || !canvasElementRef.current) {
                    return;
                }

                const canvas = new TouchCanvas(canvasElementRef.current, {
                    backgroundColor,
                    height,
                    preserveObjectStacking: true,
                    selection: !readOnly,
                    width,
                });

                // Fabric asks this wherever it goes between the screen and the pixels. Off while it draws a picture to save, which has its own size.
                canvas.getRetinaScaling = () => (canvas.enableRetinaScaling ? pixelRatioRef.current : 1);
                pixelRatioRef.current = pixelRatioFor({ height, width }, screenRatio());
                canvas.setDimensions({ height, width });

                fabricRef.current = canvas;
                setPanelCanvas(canvas);

                // Load initial JSON if provided
                if (canvasJson) {
                    historyRef.current.setIgnore(true);
                    loadInitialJson(canvas, canvasJson);
                } else {
                    // Save initial blank state
                    historyRef.current.push(JSON.stringify(canvas.toJSON()));
                    loadedRef.current = true;
                    setCanvasReady(true);
                }

                // Track changes for undo/redo + dirty state
                const trackChange = () => {
                    if (readOnly) {
                        return;
                    }

                    const json = JSON.stringify(canvas.toJSON());

                    historyRef.current.push(json);
                    setCanUndo(historyRef.current.canUndo);
                    setCanRedo(historyRef.current.canRedo);
                    onDirtyRef.current?.();

                    if (loadedRef.current) {
                        unsavedEditRef.current = true;
                    }

                    scheduleSave();
                };

                const sizeTouchCorners = () => {
                    const active = canvas.getActiveObject();

                    if (!active) {
                        return;
                    }

                    const side = Math.min(active.getScaledWidth(), active.getScaledHeight()) * canvas.getZoom();

                    active.set({ touchCornerSize: touchCornerSize(side) });
                    active.setCoords();
                };

                canvas.on("selection:created", sizeTouchCorners);
                canvas.on("selection:updated", sizeTouchCorners);
                canvas.on("object:modified" as keyof CanvasEvents, trackChange);
                canvas.on("object:added" as keyof CanvasEvents, trackChange);
                canvas.on("object:removed" as keyof CanvasEvents, trackChange);
            };

            initCanvas();

            return () => {
                mounted = false;

                if (saveTimerRef.current) {
                    clearTimeout(saveTimerRef.current);
                }

                // An edit still waiting for the debounce is saved now, not dropped: the canvas is going away (another document
                // opened, say). `onSaveRef` still holds the save of this document, as the editor is replaced, not re-pointed.
                const canvas = fabricRef.current;
                const save = onSaveRef.current;

                // Mid-reload (an undo or redo) the canvas is half loaded, so the state from before the reload is the one to save.
                let snapshot: ReturnType<typeof snapshotCanvas> = null;

                if (unsavedEditRef.current) {
                    snapshot = loadedRef.current && canvas ? snapshotCanvas(canvas) : reloadSnapshotRef.current;
                }

                if (snapshot && save) {
                    save(snapshot.json, snapshot.preview);
                }

                unsavedEditRef.current = false;
                reloadSnapshotRef.current = null;
                fabricRef.current?.dispose();
                fabricRef.current = null;
            };
            // Only re-init on mount — JSON changes handled via loadFromJSON
        }, []);

        // ---- Tool actions ----
        const handleSelectTool = useCallback((tool: DesignTool) => {
            const canvas = fabricRef.current;

            if (!canvas) {
                return;
            }

            setActiveTool(tool);

            // Reset drawing mode
            canvas.isDrawingMode = false;
            canvas.selection = true;
            canvas.defaultCursor = "default";

            if (tool === "pencil") {
                canvas.isDrawingMode = true;
                canvas.freeDrawingBrush = new PencilBrush(canvas);
                canvas.freeDrawingBrush.width = 2;
                canvas.freeDrawingBrush.color = "#000000";
            }
        }, []);

        const handleAddShape = useCallback(
            (tool: DesignTool) => {
                const canvas = fabricRef.current;

                if (!canvas) {
                    return;
                }

                let obj: FabricObject | null = null;
                const center = canvas.getVpCenter();

                switch (tool) {
                    case "circle": {
                        obj = new Circle({
                            fill: "#D94A4A",
                            left: center.x - 40,
                            radius: 40,
                            stroke: "#8A2C2C",
                            strokeWidth: 1,
                            top: center.y - 40,
                        });
                        break;
                    }
                    case "line": {
                        obj = new Line([center.x - 60, center.y, center.x + 60, center.y], {
                            stroke: "#000000",
                            strokeWidth: 2,
                        });
                        break;
                    }
                    case "rect": {
                        obj = new Rect({
                            fill: "#4A90D9",
                            height: 100,
                            left: center.x - 50,
                            rx: 4,
                            ry: 4,
                            stroke: "#2C5F8A",
                            strokeWidth: 1,
                            top: center.y - 50,
                            width: 100,
                        });
                        break;
                    }
                    case "text": {
                        obj = new IText(t`Edit me`, {
                            fill: "#000000",
                            fontFamily: "Inter, sans-serif",
                            fontSize: 24,
                            left: center.x - 50,
                            top: center.y - 15,
                        });
                        break;
                    }
                    default: {
                        break;
                    }
                }

                if (obj) {
                    canvas.add(obj);
                    canvas.setActiveObject(obj);
                    canvas.renderAll();
                    // Switch back to select after adding
                    handleSelectTool("select");
                }
            },
            [handleSelectTool, t],
        );

        // ---- Undo / Redo ----

        /**
         * Puts a history entry back on the canvas. One reload runs at a time: a second request while it is under way is ignored, as the
         * flag and the fallback snapshot of the unmount save belong to the reload that set them. A reload that fails leaves the canvas as it
         * was (Fabric clears it only once every object is built), so the gate opens again and an edit still pending goes on to be saved.
         */
        const reloadFromHistory = useCallback(
            async (pick: (canvas: Canvas) => { json: string; rollback: () => void } | undefined) => {
                const canvas = fabricRef.current;

                if (!canvas || !loadedRef.current) {
                    return;
                }

                const entry = pick(canvas);

                if (!entry) {
                    return;
                }

                historyRef.current.setIgnore(true);
                reloadSnapshotRef.current = unsavedEditRef.current ? snapshotCanvas(canvas) : null;
                loadedRef.current = false;

                let failed = false;

                try {
                    await canvas.loadFromJSON(JSON.parse(entry.json) as TOptions<Canvas>);
                } catch {
                    failed = true;
                }

                // The editor was unmounted meanwhile: the canvas is gone, and the cleanup has saved what there was to save.
                if (fabricRef.current !== canvas) {
                    return;
                }

                loadedRef.current = true;
                reloadSnapshotRef.current = null;
                historyRef.current.setIgnore(false);

                if (failed) {
                    entry.rollback();
                } else {
                    canvas.renderAll();
                    unsavedEditRef.current = true;
                }

                setCanUndo(historyRef.current.canUndo);
                setCanRedo(historyRef.current.canRedo);

                if (unsavedEditRef.current) {
                    scheduleSave();
                }
            },
            [scheduleSave],
        );

        const handleUndo = useCallback(async () => {
            await reloadFromHistory((canvas) => {
                // Save current state to redo stack
                historyRef.current.pushToRedo(JSON.stringify(canvas.toJSON()));

                const json = historyRef.current.undo();

                return json ? { json, rollback: () => historyRef.current.restoreUndone(json) } : undefined;
            });
        }, [reloadFromHistory]);

        const handleRedo = useCallback(async () => {
            await reloadFromHistory((canvas) => {
                // Save current state to undo stack
                historyRef.current.push(JSON.stringify(canvas.toJSON()));

                const json = historyRef.current.redo();

                return json ? { json, rollback: () => historyRef.current.restoreRedone(json) } : undefined;
            });
        }, [reloadFromHistory]);

        // ---- Delete selected ----
        const handleDeleteSelected = useCallback(() => {
            const canvas = fabricRef.current;

            if (!canvas) {
                return;
            }

            const active = canvas.getActiveObjects();

            if (active.length === 0) {
                return;
            }

            for (const obj of active) {
                canvas.remove(obj);
            }

            canvas.discardActiveObject();
            canvas.renderAll();
        }, []);

        // ---- Layer controls ----
        const handleBringForward = useCallback(() => {
            const canvas = fabricRef.current;

            if (!canvas) {
                return;
            }

            const active = canvas.getActiveObject();

            if (active) {
                canvas.bringObjectForward(active);
                canvas.renderAll();
            }
        }, []);

        const handleSendBackward = useCallback(() => {
            const canvas = fabricRef.current;

            if (!canvas) {
                return;
            }

            const active = canvas.getActiveObject();

            if (active) {
                canvas.sendObjectBackwards(active);
                canvas.renderAll();
            }
        }, []);

        // ---- Zoom ----
        const showCentre = useCallback(() => {
            const container = containerRef.current;

            container?.scrollTo(
                centreRef.current.x * container.scrollWidth - container.clientWidth / 2,
                centreRef.current.y * container.scrollHeight - container.clientHeight / 2,
            );
        }, []);

        // Fabric draws at the zoom and the canvas takes its size, so the handles of a selection keep theirs on the screen.
        const applyZoom = useCallback(
            (canvas: Canvas, newZoom: number) => {
                const size = { height: height * newZoom, width: width * newZoom };

                setZoom(newZoom);
                pixelRatioRef.current = pixelRatioFor(size, screenRatio());
                canvas.setDimensions(size);
                canvas.setZoom(newZoom);
                canvas.renderAll();
                showCentre();
            },
            [height, showCentre, width],
        );

        useEffect(() => {
            const container = containerRef.current;

            if (!panelCanvas || !container) {
                return undefined;
            }

            // Turned or widened from a phone: back to the size a computer starts with.
            if (!isPhone && fitRef.current === "fitted") {
                fitRef.current = "on";
                applyZoom(panelCanvas, 1);
            }

            const observer = new ResizeObserver(() => {
                if (!isPhone) {
                    showCentre();

                    return;
                }

                const room = Math.min((container.clientWidth - FIT_GAP) / width, (container.clientHeight - FIT_GAP) / height);

                if (fitRef.current !== "off" && room > 0) {
                    fitRef.current = "fitted";
                    applyZoom(panelCanvas, Math.min(1, withinZoomLimits(room)));
                }
            });

            observer.observe(container);

            return () => observer.disconnect();
        }, [applyZoom, height, isPhone, panelCanvas, showCentre, width]);

        // Where the design fits, the browser puts the scroll position back to 0, and the point that was in the middle is kept.
        const keepCentre = useCallback(() => {
            const view = containerRef.current;

            if (view && view.scrollWidth > view.clientWidth) {
                centreRef.current.x = (view.scrollLeft + view.clientWidth / 2) / view.scrollWidth;
            }

            if (view && view.scrollHeight > view.clientHeight) {
                centreRef.current.y = (view.scrollTop + view.clientHeight / 2) / view.scrollHeight;
            }
        }, []);

        useEffect(() => {
            const view = containerRef.current;

            if (!panelCanvas || !view) {
                return undefined;
            }

            return followTwoFingers({
                canvas: panelCanvas,
                // At once, as a change of the room is answered before the scroll event comes.
                onMove: keepCentre,
                onZoom: (newZoom) => {
                    fitRef.current = "off";
                    applyZoom(panelCanvas, newZoom);
                },
                view,
            });
        }, [applyZoom, keepCentre, panelCanvas]);

        const handleZoom = useCallback(
            (delta: number) => {
                const canvas = fabricRef.current;

                if (!canvas) {
                    return;
                }

                fitRef.current = "off";
                applyZoom(canvas, withinZoomLimits(zoom + delta));
            },
            [applyZoom, zoom],
        );

        // ---- Keyboard shortcuts ----
        useEffect(() => {
            const handleKeyDown = (e: KeyboardEvent) => {
                // The listener is on the document: a Backspace in a box must not delete what is selected on the canvas.
                if (readOnly || isTypedInto(e.target)) {
                    return;
                }

                const canvas = fabricRef.current;

                if (!canvas) {
                    return;
                }

                // Don't capture shortcuts when editing text
                const active = canvas.getActiveObject();

                if (active instanceof IText && active.isEditing) {
                    return;
                }

                const isCtrl = e.ctrlKey || e.metaKey;

                if (e.key === "Delete" || e.key === "Backspace") {
                    e.preventDefault();
                    handleDeleteSelected();
                } else if (isCtrl && e.key === "z" && !e.shiftKey) {
                    e.preventDefault();
                    handleUndo();
                } else if (isCtrl && (e.key === "y" || (e.key === "z" && e.shiftKey))) {
                    e.preventDefault();
                    handleRedo();
                } else if (isCtrl && e.key === "a") {
                    e.preventDefault();
                    canvas.discardActiveObject();
                    const allObjects = canvas.getObjects();

                    if (allObjects.length > 0) {
                        const sel = new ActiveSelection(allObjects, { canvas });

                        canvas.setActiveObject(sel);
                        canvas.renderAll();
                    }
                }
            };

            document.addEventListener("keydown", handleKeyDown);

            return () => document.removeEventListener("keydown", handleKeyDown);
        }, [readOnly, handleDeleteSelected, handleUndo, handleRedo]);

        const isPaletteShown = isPhone ? phonePanel === "palette" : showPalette;
        const arePropertiesShown = isPhone ? phonePanel === "properties" : showProperties;
        const togglePhonePanel = (panel: "palette" | "properties") => setPhonePanel((shown) => (shown === panel ? undefined : panel));
        /** A tool that a phone keeps behind "More actions", in a row of its own. */
        const folded = cn("max-md:order-2", !areMoreShown && "max-md:hidden");
        const panelClass = isPhone ? PHONE_PANEL : undefined;
        const palette = !readOnly && isPaletteShown && canvasReady && <CanvasElementPalette canvas={panelCanvas} className={panelClass} darkMode={darkMode} />;
        const properties = !readOnly && arePropertiesShown && canvasReady && (
            <CanvasPropertyPanel canvas={panelCanvas} className={panelClass} darkMode={darkMode} />
        );

        return (
            <div className="flex h-full flex-col">
                {/* Toolbar */}
                {!readOnly && (
                    <div
                        className={cn(
                            "border-border bg-card text-card-foreground flex items-center gap-1 border-b px-3 py-1.5 max-md:flex-wrap max-md:gap-0 max-md:px-1.5",
                            darkMode && "dark",
                        )}
                    >
                        {/* Panel toggles */}
                        <div className={GROUP}>
                            <ToolButton
                                active={isPaletteShown}
                                label={t`Toggle element palette`}
                                onClick={() => (isPhone ? togglePhonePanel("palette") : setShowPalette((v) => !v))}
                            >
                                <SidebarSimpleIcon className="size-4" />
                            </ToolButton>
                            <ToolButton
                                active={arePropertiesShown}
                                label={t`Toggle property panel`}
                                onClick={() => (isPhone ? togglePhonePanel("properties") : setShowProperties((v) => !v))}
                            >
                                <SidebarSimpleIcon className="size-4 -scale-x-100" />
                            </ToolButton>
                        </div>

                        {/* Tool selection */}
                        <div className={GROUP}>
                            <ToolButton active={activeTool === "select"} label={t`Select`} onClick={() => handleSelectTool("select")}>
                                <CursorIcon className="size-4" />
                            </ToolButton>
                            <ToolButton className={folded} label={t`Add Text`} onClick={() => handleAddShape("text")}>
                                <TextTIcon className="size-4" />
                            </ToolButton>
                            <ToolButton className={folded} label={t`Add Rectangle`} onClick={() => handleAddShape("rect")}>
                                <SquareIcon className="size-4" />
                            </ToolButton>
                            <ToolButton className={folded} label={t`Add Circle`} onClick={() => handleAddShape("circle")}>
                                <CircleIcon className="size-4" />
                            </ToolButton>
                            <ToolButton active={activeTool === "pencil"} label={t`Freehand Draw`} onClick={() => handleSelectTool("pencil")}>
                                <PencilSimpleIcon className="size-4" />
                            </ToolButton>
                        </div>

                        {/* Undo / Redo */}
                        <div className={GROUP}>
                            <ToolButton disabled={!canUndo} label={t`Undo`} onClick={handleUndo}>
                                <ArrowUUpLeftIcon className="size-4" />
                            </ToolButton>
                            <ToolButton disabled={!canRedo} label={t`Redo`} onClick={handleRedo}>
                                <ArrowUUpRightIcon className="size-4" />
                            </ToolButton>
                        </div>

                        {/* Layer controls */}
                        <div className={GROUP}>
                            <ToolButton className={folded} label={t`Bring Forward`} onClick={handleBringForward}>
                                <ArrowRightIcon className="size-4" />
                            </ToolButton>
                            <ToolButton className={folded} label={t`Send Backward`} onClick={handleSendBackward}>
                                <ArrowLeftIcon className="size-4" />
                            </ToolButton>
                        </div>

                        {/* Delete */}
                        <div className={GROUP}>
                            <ToolButton className={folded} label={t`Delete Selected`} onClick={handleDeleteSelected}>
                                <TrashIcon className="size-4" />
                            </ToolButton>
                        </div>

                        <ToolButton
                            className="ms-auto md:hidden"
                            expanded={areMoreShown}
                            label={t`More actions`}
                            onClick={() => setAreMoreShown((isShown) => !isShown)}
                        >
                            <DotsThreeIcon aria-hidden="true" className="size-5" />
                        </ToolButton>
                        {areMoreShown && <span aria-hidden="true" className="order-1 h-0 basis-full md:hidden" />}

                        {/* Zoom */}
                        <div className={cn("flex items-center gap-0.5", folded)}>
                            <ToolButton label={t`Zoom Out`} onClick={() => handleZoom(-0.1)}>
                                <MinusIcon className="size-4" />
                            </ToolButton>
                            <span className="min-w-[3rem] text-center text-xs opacity-70">{Math.round(zoom * 100)}%</span>
                            <ToolButton label={t`Zoom In`} onClick={() => handleZoom(0.1)}>
                                <PlusIcon className="size-4" />
                            </ToolButton>
                        </div>
                    </div>
                )}

                {/* Main content area with optional sidebars */}
                <div className="flex flex-1 max-md:flex-col" style={{ minHeight: 0 }}>
                    {/* Element palette (left sidebar) */}
                    {!isPhone && palette}

                    {/* Canvas container */}
                    <div
                        aria-label={t`Design`}
                        className={cn(
                            "focus-visible:ring-ring bg-muted flex flex-1 touch-pan-x touch-pan-y items-center-safe justify-center-safe overflow-auto outline-none focus-visible:ring-2 focus-visible:ring-inset",
                            darkMode && "dark",
                        )}
                        // A design has no reading direction, and right to left its scroll position would count backwards.
                        dir="ltr"
                        onScroll={keepCentre}
                        ref={containerRef}
                        role="region"
                        style={{ minHeight: 0 }}
                        // A design larger than the editor scrolls, by the arrow keys too.
                        // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scroll area has to take the focus to be scrolled by keys
                        tabIndex={0}
                    >
                        <div className="shadow-lg">
                            <canvas ref={canvasElementRef} />
                        </div>
                    </div>

                    {/* Property panel (right sidebar) */}
                    {isPhone && palette}
                    {properties}
                </div>
            </div>
        );
    },
);

FabricCanvasEditor.displayName = "FabricCanvasEditor";

export { FabricCanvasEditor };
