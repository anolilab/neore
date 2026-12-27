"use client";

/**
 * ComposerDrawPanel - a drawing canvas with pen, arrow, text, eraser, colour, stroke width, undo and clear.
 *
 * Without a `background` it draws a new picture on white, inline in the composer. With one it draws on that image, at the
 * image's size (a large one scaled down, see `fitAnnotatedSize`). Either way the result is handed back as a PNG File.
 */

import type { MessageDescriptor } from "@lingui/core";
import { msg } from "@lingui/core/macro";
import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { ColorPicker } from "@neore/ui/components/color-picker";
import { Tooltip, TooltipContent, TooltipTrigger } from "@neore/ui/components/tooltip";
import { ArrowCounterClockwiseIcon, ArrowUpRightIcon, EraserIcon, PencilSimpleIcon, TextTIcon, TrashIcon } from "@phosphor-icons/react";
import { clsx } from "clsx";
import type { FC, KeyboardEvent, PointerEvent } from "react";
import { useCallback, useEffect, useRef, useState } from "react";

import isImeKey from "@/lib/is-ime-key";

import type { DrawOp, Point } from "./composer-draw-ops";
import { fitAnnotatedSize, paintOps } from "./composer-draw-ops";

const DATA_URL_MIME_RE = /^[^:]*:([^;]*);/;
const EXTENSION_RE = /\.[^.]*$/;

const BLANK_SIZE = { height: 600, width: 800 };

const COLOR_SWATCHES = ["#000000", "#ffffff", "#ef4444", "#f97316", "#eab308", "#22c55e", "#3b82f6", "#8b5cf6", "#ec4899", "#6b7280", "#92400e", "#0ea5e9"];

const STROKE_SIZES: { label: string; tooltip: MessageDescriptor; value: number }[] = [
    { label: "S", tooltip: msg`Thin`, value: 2 },
    { label: "M", tooltip: msg`Medium`, value: 6 },
    { label: "L", tooltip: msg`Thick`, value: 14 },
];

type Tool = "arrow" | "eraser" | "pen" | "text";

const TOOLS: { icon: typeof PencilSimpleIcon; label: MessageDescriptor; value: Tool }[] = [
    { icon: PencilSimpleIcon, label: msg`Pen`, value: "pen" },
    { icon: ArrowUpRightIcon, label: msg`Arrow`, value: "arrow" },
    { icon: TextTIcon, label: msg`Text`, value: "text" },
    { icon: EraserIcon, label: msg`Eraser`, value: "eraser" },
];

/** Text is this many times the stroke width tall. */
const TEXT_SIZE_FACTOR = 5;

interface ComposerDrawPanelProps {
    /** The image to draw on. Without one the panel draws on a white sheet. */
    background?: File;
    onClose: () => void;
    onDraw: (file: File) => void;
}

const toPngFile = (canvas: HTMLCanvasElement, name: string): File => {
    // toDataURL is synchronous — no timing issues with canvas being unmounted
    const [header, b64] = canvas.toDataURL("image/png").split(",") as [string, string];
    const type = (header.match(DATA_URL_MIME_RE) ?? [])[1] ?? "image/png";
    const bytes = Uint8Array.from(atob(b64), (character) => character.codePointAt(0) ?? 0);

    return new File([bytes], name, { type });
};

const ComposerDrawPanel: FC<ComposerDrawPanelProps> = ({ background, onClose, onDraw }) => {
    const { i18n, t } = useLingui();

    const canvasRef = useRef<HTMLCanvasElement>(null);
    const imageRef = useRef<HTMLImageElement>(null);
    const opsRef = useRef<DrawOp[]>([]);
    /** The stroke or arrow the pointer is making. */
    const activeRef = useRef<DrawOp | null>(null);

    const [tool, setTool] = useState<Tool>(background ? "arrow" : "pen");
    const [color, setColor] = useState(background ? "#ef4444" : "#000000");
    const [strokeWidth, setStrokeWidth] = useState(6);
    const [opCount, setOpCount] = useState(0);
    const [size, setSize] = useState<{ height: number; width: number } | undefined>(background ? undefined : BLANK_SIZE);
    const [imageUrl, setImageUrl] = useState<string>();
    const [imageFailed, setImageFailed] = useState(false);
    /** The text being typed, at its place on the canvas. */
    const [textDraft, setTextDraft] = useState<{ at: Point; value: string }>();
    const textDraftRef = useRef(textDraft);

    useEffect(() => {
        if (!background) {
            return undefined;
        }

        const url = URL.createObjectURL(background);

        setImageUrl(url);

        return () => {
            URL.revokeObjectURL(url);
        };
    }, [background]);

    // Widths are chosen for the blank sheet; on a larger image they grow with it, so they look the same on screen.
    const scale = background && size ? Math.max(size.width, size.height) / BLANK_SIZE.width : 1;

    const paint = () => {
        const canvas = canvasRef.current;
        const context = canvas?.getContext("2d");

        if (canvas && context) {
            paintOps(context, activeRef.current ? [...opsRef.current, activeRef.current] : opsRef.current, canvas.width, canvas.height);
        }
    };

    const commit = (op: DrawOp) => {
        opsRef.current = [...opsRef.current, op];
        setOpCount(opsRef.current.length);
        paint();
    };

    const changeTextDraft = (draft: { at: Point; value: string } | undefined) => {
        textDraftRef.current = draft;
        setTextDraft(draft);
    };

    const commitText = () => {
        const draft = textDraftRef.current;

        if (!draft) {
            return;
        }

        changeTextDraft(undefined);

        if (draft.value.trim() !== "") {
            commit({ at: draft.at, color, size: strokeWidth * TEXT_SIZE_FACTOR * scale, text: draft.value, type: "text" });
        }
    };

    const focusOnMount = useCallback((node: HTMLInputElement | null) => {
        node?.focus();
    }, []);

    const getPos = (event: PointerEvent<HTMLCanvasElement>): Point => {
        const canvas = event.currentTarget;
        const rect = canvas.getBoundingClientRect();

        return {
            x: (event.clientX - rect.left) * (canvas.width / rect.width),
            y: (event.clientY - rect.top) * (canvas.height / rect.height),
        };
    };

    const handlePointerDown = (event: PointerEvent<HTMLCanvasElement>) => {
        const at = getPos(event);

        if (tool === "text") {
            // Without this the press moves the focus away from the input it is about to open.
            event.preventDefault();
            commitText();
            changeTextDraft({ at, value: "" });

            return;
        }

        event.currentTarget.setPointerCapture(event.pointerId);

        const width = strokeWidth * scale;

        activeRef.current = tool === "arrow" ? { color, from: at, to: at, type: "arrow", width } : { color, points: [at], type: tool, width };
        paint();
    };

    const handlePointerMove = (event: PointerEvent<HTMLCanvasElement>) => {
        const active = activeRef.current;

        if (!active) {
            return;
        }

        if (active.type === "arrow") {
            activeRef.current = { ...active, to: getPos(event) };
        } else if (active.type === "pen" || active.type === "eraser") {
            active.points.push(getPos(event));
        }

        paint();
    };

    const handlePointerUp = () => {
        const active = activeRef.current;

        if (!active) {
            return;
        }

        activeRef.current = null;

        // A click with the arrow tool points at nothing.
        if (active.type === "arrow" && active.from.x === active.to.x && active.from.y === active.to.y) {
            paint();

            return;
        }

        commit(active);
    };

    const handleTextKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
        if (event.key !== "Enter" && event.key !== "Escape") {
            return;
        }

        // While an input method composes, Escape and Enter belong to it: neither drops nor commits the text.
        if (isImeKey(event.nativeEvent)) {
            return;
        }

        // Escape drops the text only: a dialog around the panel stays open.
        event.preventDefault();
        event.stopPropagation();

        if (event.key === "Escape") {
            changeTextDraft(undefined);
        } else {
            commitText();
        }
    };

    const handleUndo = () => {
        opsRef.current = opsRef.current.slice(0, -1);
        setOpCount(opsRef.current.length);
        paint();
    };

    const handleUseDraw = () => {
        const layer = canvasRef.current;

        if (!layer || !size) {
            return;
        }

        commitText();

        const out = document.createElement("canvas");

        out.width = size.width;
        out.height = size.height;

        const context = out.getContext("2d");

        if (!context) {
            return;
        }

        if (background) {
            if (!imageRef.current) {
                return;
            }

            context.drawImage(imageRef.current, 0, 0, size.width, size.height);
        } else {
            context.fillStyle = "#ffffff";
            context.fillRect(0, 0, size.width, size.height);
        }

        context.drawImage(layer, 0, 0);

        const name = background ? `${background.name.replace(EXTENSION_RE, "")}.png` : `drawing-${Date.now()}.png`;

        onDraw(toPngFile(out, name));
        onClose();
    };

    // Shared button class for tool/size toggle buttons
    const toolButtonClass = (active: boolean) =>
        clsx(
            "flex h-8 w-8 items-center justify-center rounded-md border text-xs font-medium transition-colors",
            active ? "border-primary bg-primary text-primary-foreground" : "border-border bg-transparent hover:bg-muted",
        );

    return (
        <div className="border-border bg-background flex flex-col overflow-hidden rounded-lg border shadow-sm">
            {/* ── Toolbar ── */}
            <div className="border-border flex flex-wrap items-center gap-x-3 gap-y-2 border-b px-4 py-3">
                <span className="text-foreground mr-1 text-sm font-medium">{background ? t`Draw on image` : t`Draw an image`}</span>

                <div className="grow" />

                {/* Tool selector */}
                <div className="flex items-center gap-1">
                    {TOOLS.map(({ icon: Icon, label, value }) => (
                        <Tooltip key={value}>
                            <TooltipTrigger
                                render={
                                    <button
                                        aria-label={i18n._(label)}
                                        aria-pressed={tool === value}
                                        className={toolButtonClass(tool === value)}
                                        onClick={() => {
                                            commitText();
                                            setTool(value);
                                        }}
                                        type="button"
                                    >
                                        <Icon aria-hidden="true" className="size-4" />
                                    </button>
                                }
                            />
                            <TooltipContent side="bottom">{i18n._(label)}</TooltipContent>
                        </Tooltip>
                    ))}
                </div>

                <div className="bg-border h-6 w-px" />

                {/* Color picker */}
                <ColorPicker
                    hideContrastRatio
                    onValueChange={(value) => {
                        setColor(value.hex);

                        if (tool === "eraser") {
                            setTool("pen");
                        }
                    }}
                    swatches={COLOR_SWATCHES as `#${string}`[]}
                    type="hex"
                    value={color as `#${string}`}
                >
                    <button
                        aria-label={t`Pick color`}
                        className={clsx(
                            "size-7.5 rounded-md border transition-all hover:scale-105",
                            tool === "eraser" ? "border-border" : "border-border scale-105 shadow-sm",
                            color === "#ffffff" && "shadow-[inset_0_0_0_1px_hsl(var(--border))]",
                        )}
                        style={{ backgroundColor: color }}
                        title={t`Pick color`}
                        type="button"
                    />
                </ColorPicker>

                <div className="bg-border h-6 w-px" />

                {/* Stroke width */}
                <div className="flex items-center gap-1">
                    {STROKE_SIZES.map(({ label, tooltip, value }) => (
                        <Tooltip key={value}>
                            <TooltipTrigger
                                render={
                                    <button
                                        aria-label={i18n._(tooltip)}
                                        className={toolButtonClass(strokeWidth === value)}
                                        onClick={() => setStrokeWidth(value)}
                                        type="button"
                                    >
                                        {label}
                                    </button>
                                }
                            />
                            <TooltipContent side="bottom">{i18n._(tooltip)}</TooltipContent>
                        </Tooltip>
                    ))}
                </div>

                <div className="bg-border h-6 w-px" />

                {/* Undo & Clear */}
                <div className="flex items-center gap-1">
                    <Tooltip>
                        <TooltipTrigger
                            render={
                                <button
                                    aria-label={t`Undo`}
                                    className={clsx(toolButtonClass(false), "disabled:opacity-40")}
                                    disabled={opCount === 0}
                                    onClick={handleUndo}
                                    type="button"
                                >
                                    <ArrowCounterClockwiseIcon className="size-4" />
                                </button>
                            }
                        />
                        <TooltipContent side="bottom">{t`Undo`}</TooltipContent>
                    </Tooltip>

                    <Tooltip>
                        <TooltipTrigger
                            render={
                                <button
                                    aria-label={t`Clear canvas`}
                                    className={toolButtonClass(false)}
                                    onClick={() => {
                                        changeTextDraft(undefined);
                                        commit({ type: "clear" });
                                    }}
                                    type="button"
                                >
                                    <TrashIcon className="size-4" />
                                </button>
                            }
                        />
                        <TooltipContent side="bottom">{t`Clear canvas`}</TooltipContent>
                    </Tooltip>
                </div>
            </div>

            {/* ── Canvas ── */}
            <div className="bg-muted/40 flex min-h-0 flex-1 items-center justify-center overflow-auto p-4">
                {imageFailed && (
                    <p className="text-destructive text-sm" role="alert">
                        {t`This image could not be opened`}
                    </p>
                )}
                <div className={clsx("relative max-w-full", imageFailed && "hidden")}>
                    {imageUrl && (
                        <img
                            alt={background?.name}
                            className="absolute inset-0 size-full rounded"
                            onError={() => setImageFailed(true)}
                            onLoad={(event) => setSize(fitAnnotatedSize(event.currentTarget.naturalWidth, event.currentTarget.naturalHeight))}
                            ref={imageRef}
                            src={imageUrl}
                        />
                    )}
                    <canvas
                        aria-label={t`Drawing area`}
                        className={clsx(
                            "relative block h-auto max-h-[60vh] w-auto max-w-full touch-none rounded border shadow-sm",
                            tool === "text" ? "cursor-text" : "cursor-crosshair",
                            !background && "bg-white",
                        )}
                        height={size?.height ?? BLANK_SIZE.height}
                        onPointerCancel={handlePointerUp}
                        onPointerDown={handlePointerDown}
                        onPointerLeave={handlePointerUp}
                        onPointerMove={handlePointerMove}
                        onPointerUp={handlePointerUp}
                        ref={canvasRef}
                        width={size?.width ?? BLANK_SIZE.width}
                    />
                    {textDraft && size && (
                        <input
                            aria-label={t`Text to add, then press Enter`}
                            className="border-primary bg-background/90 text-foreground absolute w-40 -translate-y-1/2 rounded border px-1 text-sm"
                            onBlur={commitText}
                            onChange={(event) => changeTextDraft({ at: textDraft.at, value: event.target.value })}
                            onKeyDown={handleTextKeyDown}
                            ref={focusOnMount}
                            style={{ left: `${(textDraft.at.x / size.width) * 100}%`, top: `${(textDraft.at.y / size.height) * 100}%` }}
                            type="text"
                            value={textDraft.value}
                        />
                    )}
                </div>
            </div>

            {/* ── Bottom action bar ── */}
            <div className="border-border flex items-center justify-end gap-2 border-t px-4 py-3">
                <Button onClick={onClose} size="sm" variant="ghost">
                    {t`Cancel`}
                </Button>

                <Button disabled={!size || imageFailed} onClick={handleUseDraw} size="sm">
                    {t`Use Drawing`}
                </Button>
            </div>
        </div>
    );
};

ComposerDrawPanel.displayName = "ComposerDrawPanel";

export default ComposerDrawPanel;
