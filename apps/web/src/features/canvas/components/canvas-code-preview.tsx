/**
 * Live preview for HTML/SVG/React code artifacts: the sandboxed preview shell in an
 * iframe, plus a collapsible panel for errors the in-frame console bridge
 * reports. See `lib/preview-shell.ts` for the isolation model and
 * `lib/preview-srcdoc.ts` for the CSP.
 */

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import cn from "@neore/ui/utils/cn";
import { ArrowClockwiseIcon, ArrowSquareOutIcon, PlayIcon, StopCircleIcon } from "@phosphor-icons/react";
import type { ChangeEvent, FC } from "react";
import { memo, useCallback, useEffect, useRef, useState } from "react";

import TooltipIconButton from "@/features/chat/components/tooltip-icon-button";
import { prefillComposer } from "@/features/chat/thread/composer-prefill";
import { showInfo } from "@/lib/toast";

import { createFloodGate, createReloadGate } from "../lib/preview-flood";
import {
    acceptPreviewReply,
    createReplyGate,
    FRAME_POLICY,
    guardHeldEnter,
    hasRecentUserAction,
    isFrameFocused,
    parsePreviewReply,
    watchAppTyping,
} from "../lib/preview-reply";
import type { PreviewSelection } from "../lib/preview-selection";
import { acceptPreviewSelection } from "../lib/preview-selection";
import type { PreviewShellRenderMessage } from "../lib/preview-shell";
import { ARTIFACT_PREVIEW_PATH, encodePreviewFragment, isPreviewShellReadyMessage, isPreviewShellRenderedMessage } from "../lib/preview-shell";
import type { PreviewLanguage, PreviewMessage } from "../lib/preview-srcdoc";
import { buildPreviewSrcdoc, isPreviewMessage, PREVIEW_MESSAGE_MAX_LENGTH, PREVIEW_MESSAGE_SOURCE, withPreviewTheme } from "../lib/preview-srcdoc";
import type { PreviewThemeMessage } from "../lib/preview-theme";
import { onPreviewThemeChange, previewThemeCss, readPreviewTheme } from "../lib/preview-theme";
import { createViolationDeduper } from "../lib/preview-violation-dedupe";
import type { PreviewWidth } from "../lib/preview-width";
import { isPreviewWidth, PREVIEW_WIDTHS, readPreviewWidth, writePreviewWidth } from "../lib/preview-width";
import { usePreviewWatch } from "../lib/use-preview-watch";
import PreviewQuoteBar from "./preview-quote-bar";

/** Re-render cadence while the artifact streams in, so the frame is not rebuilt per token. */
const STREAMING_DEBOUNCE_MS = 600;
/** Cadence for settled content (edits, version switches). */
const IDLE_DEBOUNCE_MS = 150;
/** The frame can log in a loop; keep only the most recent entries. */
const MAX_MESSAGES = 50;
/** Swap a pending frame in even if it never reports `rendered` (e.g. the artifact clobbered `parent`). */
const SWAP_FALLBACK_MS = 2000;

/** A frame on screen whose shell never loads is given up after this long: its process may be stuck. A slow connection gets this much time. */
const LOAD_LIMIT_MS = 30_000;

type ConsoleEntry = PreviewMessage & { id: number };

/** One shell load. The shell renders once, so every new document is a new slot. */
interface FrameSlot {
    html: string;
    key: number;
    /** The thread this frame answers into, fixed when it is made: moving the canvas to another pane does not redirect it. */
    threadId?: string;
}

/** A page the person stopped, or that stopped answering: no frame is mounted for `html` until they run it again. */
interface StoppedPreview {
    html: string;
    reason: "flood" | "person" | "stuck";
}

/** What the person selected in the page of the frame `key`. */
interface FrameSelection {
    key: number;
    selection: PreviewSelection;
}

/** The app's colours now, as the rule a frame holds. */
const currentThemeCss = (): string => previewThemeCss(readPreviewTheme());

interface CanvasCodePreviewProps {
    content: string;
    isStreaming?: boolean;
    language: PreviewLanguage;
    /** The thread whose composer takes a reply the page sends; without one, replies are ignored. */
    threadId?: string;
    title: string;
}

const CanvasCodePreview: FC<CanvasCodePreviewProps> = memo(({ content, isStreaming, language, threadId, title }) => {
    const { t } = useLingui();
    // Double-buffered: `active` stays visible while `pending` loads hidden
    // behind it, and is replaced only once the pending shell has rendered.
    const [active, setActive] = useState<FrameSlot>(() => {
        return { html: buildPreviewSrcdoc(content, language), key: 0, threadId };
    });
    const [pending, setPending] = useState<FrameSlot | undefined>(undefined);
    const [messages, setMessages] = useState<ConsoleEntry[]>([]);
    const [width, setWidth] = useState<PreviewWidth>(readPreviewWidth);
    const [stopped, setStopped] = useState<StoppedPreview | undefined>(undefined);
    const [selected, setSelected] = useState<FrameSelection | undefined>(undefined);
    /** The newest frame whose shell has loaded: from then on its page has to answer. */
    const [loadedKey, setLoadedKey] = useState<number | undefined>(undefined);
    /** The document the person ran again after it had stopped answering: it is not stopped for them a second time. */
    const keepRunningRef = useRef<string | undefined>(undefined);
    const nextKeyRef = useRef(1);
    const nextMessageIdRef = useRef(0);
    const framesRef = useRef(new Map<number, HTMLIFrameElement>());
    // One blocked request is reported once per policy (shell + artifact); keep one.
    const isDuplicateViolationRef = useRef(createViolationDeduper());
    const slotsRef = useRef({ active, pending });
    const stoppedRef = useRef(stopped);
    const floodGateRef = useRef(createFloodGate());
    /** When each frame may have its document. */
    const rendersRef = useRef(new Map<number, (now: number) => boolean>());
    // Replies one frame queued: a few at most, so a page cannot flood the composer.
    const replyGateRef = useRef(createReplyGate());
    const threadIdRef = useRef(threadId);

    useEffect(() => {
        slotsRef.current = { active, pending };
        stoppedRef.current = stopped;
    }, [active, pending, stopped]);

    useEffect(() => {
        threadIdRef.current = threadId;
    }, [threadId]);

    const promotePending = useCallback((key: number) => {
        const current = slotsRef.current.pending;

        if (current?.key === key) {
            setActive(current);
            setPending(undefined);
        }
    }, []);

    /** What the watch says, for `queueRender`, which is made before it. */
    const isLateRef = useRef<() => boolean>(() => false);

    /** Puts a document in place of the one on screen at once. */
    const replaceActive = useCallback((html: string, slotThreadId: string | undefined) => {
        const key = nextKeyRef.current;

        nextKeyRef.current += 1;
        setActive({ html, key, threadId: slotThreadId });
        setPending(undefined);
    }, []);

    const queueRender = useCallback(
        (html: string, slotThreadId: string | undefined = threadIdRef.current) => {
            // A fresh document means the old errors no longer describe anything on screen.
            setMessages([]);
            isDuplicateViolationRef.current = createViolationDeduper();

            // A stopped page has no frame to keep up meanwhile, and one that owes an answer may never give way to the next.
            if (stoppedRef.current || isLateRef.current()) {
                replaceActive(html, slotThreadId);

                return;
            }

            const key = nextKeyRef.current;

            nextKeyRef.current += 1;
            setPending({ html, key, threadId: slotThreadId });
        },
        [replaceActive],
    );

    const stop = useCallback(
        (reason: StoppedPreview["reason"]) => {
            const newest = slotsRef.current.pending ?? slotsRef.current.active;

            setStopped({ html: newest.html, reason });
            setSelected(undefined);
            setLoadedKey(undefined);
            // One document, the newest: Run again starts that and nothing older.
            replaceActive(newest.html, newest.threadId);
        },
        [replaceActive],
    );

    const stopStuck = useCallback(() => {
        if (keepRunningRef.current !== slotsRef.current.active.html) {
            stop("stuck");
        }
    }, [stop]);

    const isLoaded = loadedKey === active.key;
    const { isLate, isSlow, onAnswer } = usePreviewWatch({ frameKey: isLoaded && !stopped ? active.key : undefined, framesRef, onStuck: stopStuck });

    useEffect(() => {
        isLateRef.current = isLate;
    }, [isLate]);

    useEffect(() => {
        if (isLoaded || stopped) {
            return undefined;
        }

        const timer = setTimeout(stopStuck, LOAD_LIMIT_MS);

        return () => clearTimeout(timer);
    }, [active.key, isLoaded, stopStuck, stopped]);

    // A string, not `t`, whose identity changes with each render: the listener is not set up again for it.
    const waitText = t`Press that in the page once more in a few seconds. Right after you type, answers from a page are held back.`;

    // A half-streamed component does not compile, so a React preview holds its
    // last render until the stream ends instead of flashing transpile errors.
    const holdWhileStreaming = Boolean(isStreaming) && language === "react";

    useEffect(() => {
        if (holdWhileStreaming) {
            return undefined;
        }

        const timer = setTimeout(
            () => {
                const html = buildPreviewSrcdoc(content, language);
                const newest = slotsRef.current.pending ?? slotsRef.current.active;

                if (html !== newest.html) {
                    queueRender(html);
                }

                // Another document, or a new version of this one, is not the page that was stopped. While it still streams in it is.
                if (!isStreaming && stoppedRef.current && stoppedRef.current.html !== html) {
                    setStopped(undefined);
                }
            },
            isStreaming ? STREAMING_DEBOUNCE_MS : IDLE_DEBOUNCE_MS,
        );

        return () => {
            clearTimeout(timer);
        };
    }, [content, holdWhileStreaming, isStreaming, language, queueRender]);

    useEffect(() => {
        if (!pending) {
            return undefined;
        }

        const timer = setTimeout(promotePending, SWAP_FALLBACK_MS, pending.key);

        return () => {
            clearTimeout(timer);
        };
    }, [pending, promotePending]);

    useEffect(() => {
        const typing = watchAppTyping();
        const handleMessage = (event: MessageEvent) => {
            // Only our own preview frames are trusted; their origin is opaque
            // ("null"), so the source window is the only thing to check.
            let sourceKey: number | undefined;

            for (const [key, frame] of framesRef.current) {
                if (frame.contentWindow && event.source === frame.contentWindow) {
                    sourceKey = key;
                }
            }

            if (sourceKey === undefined) {
                return;
            }

            const { active: currentActive, pending: currentPending } = slotsRef.current;
            const slot = [currentPending, currentActive].find((candidate) => candidate?.key === sourceKey);

            if (!slot) {
                return;
            }

            const flow = floodGateRef.current(sourceKey, performance.now());

            if (flow === "flood") {
                stop("flood");

                return;
            }

            if (onAnswer(sourceKey, event.data) || flow === "drop") {
                return;
            }

            if (isPreviewShellReadyMessage(event.data)) {
                const mayRender = rendersRef.current.get(sourceKey) ?? createReloadGate();

                rendersRef.current.set(sourceKey, mayRender);

                // Each answer posts the whole document, so a page cannot ask for it without end.
                if (!mayRender(performance.now())) {
                    return;
                }

                setLoadedKey((previous) => Math.max(previous ?? 0, slot.key));

                const render: PreviewShellRenderMessage = {
                    html: withPreviewTheme(slot.html, currentThemeCss()),
                    source: PREVIEW_MESSAGE_SOURCE,
                    type: "render",
                };

                // "*" because an opaque origin cannot be named as a target.
                // The payload is the artifact itself, nothing the frame lacks.
                (event.source as Window).postMessage(render, "*");

                return;
            }

            if (isPreviewShellRenderedMessage(event.data)) {
                promotePending(sourceKey);

                return;
            }

            const selection = acceptPreviewSelection({
                data: event.data,
                frameKey: sourceKey,
                isFocused: isFrameFocused(framesRef.current.get(sourceKey)),
                visibleKey: currentActive.key,
            });

            if (selection !== undefined) {
                setSelected((previous) => {
                    if (selection === null) {
                        return undefined;
                    }

                    const isSame =
                        previous?.key === sourceKey && previous.selection.text === selection.text && previous.selection.isTooLong === selection.isTooLong;

                    return isSame ? previous : { key: sourceKey, selection };
                });

                return;
            }

            // The thread the visible frame was made for; one made before the thread was known takes the current one.
            const replyThreadId = currentActive.threadId ?? threadIdRef.current;
            const wasTyping = typing.isTyping();
            const reply =
                replyThreadId === undefined
                    ? undefined
                    : acceptPreviewReply({
                          data: event.data,
                          frameKey: sourceKey,
                          gate: replyGateRef.current,
                          // A click or key press in the app somewhere, the focus in THIS frame, and no typing in the app: the person used this page.
                          hasRecentUserAction: hasRecentUserAction() && isFrameFocused(framesRef.current.get(sourceKey)) && !wasTyping,
                          visibleKey: currentActive.key,
                      });

            // Perhaps the person did press it, right after typing in the app: an answer that goes nowhere looks broken.
            if (wasTyping && sourceKey === currentActive.key && parsePreviewReply(event.data) !== undefined) {
                showInfo(waitText, { id: "preview-reply-wait" });

                return;
            }

            if (reply !== undefined && replyThreadId !== undefined) {
                // Into the composer after what is typed, never sent: the person reads it first.
                prefillComposer(replyThreadId, reply);
                guardHeldEnter();

                return;
            }

            // Errors only from the newest document; the outgoing one's are stale.
            if (!isPreviewMessage(event.data) || sourceKey !== (currentPending ?? currentActive).key) {
                return;
            }

            // The bridge cuts it too, but the page can post for itself.
            const message = event.data.message.slice(0, PREVIEW_MESSAGE_MAX_LENGTH);

            if (isDuplicateViolationRef.current(message)) {
                return;
            }

            nextMessageIdRef.current += 1;

            const entry: ConsoleEntry = { id: nextMessageIdRef.current, level: event.data.level, message, source: PREVIEW_MESSAGE_SOURCE };

            setMessages((previous) => [...previous, entry].slice(-MAX_MESSAGES));
        };

        globalThis.addEventListener("message", handleMessage);

        return () => {
            globalThis.removeEventListener("message", handleMessage);
            typing.stop();
        };
    }, [onAnswer, promotePending, stop, waitText]);

    // A theme change recolours the open page in place: nothing the person did in it is lost.
    useEffect(() => {
        let sent = currentThemeCss();

        return onPreviewThemeChange(() => {
            const css = currentThemeCss();

            if (css === sent) {
                return;
            }

            sent = css;

            const message: PreviewThemeMessage = { css, source: PREVIEW_MESSAGE_SOURCE, type: "theme" };

            // "*" because an opaque origin cannot be named as a target; the payload is the app's colours.
            for (const frame of framesRef.current.values()) {
                frame.contentWindow?.postMessage(message, "*");
            }
        });
    }, []);

    const handleReload = useCallback(() => {
        const newest = slotsRef.current.pending ?? slotsRef.current.active;

        queueRender(newest.html, newest.threadId);
    }, [queueRender]);

    const handleRunAgain = useCallback(() => {
        keepRunningRef.current = stopped?.reason === "stuck" ? stopped.html : undefined;
        setStopped(undefined);
    }, [stopped]);

    const handleOpenInNewTab = useCallback(() => {
        // Top-level, the shell is still opaque-origin: its response CSP carries
        // `sandbox allow-scripts`. The fragment never reaches the server.
        const { html } = slotsRef.current.pending ?? slotsRef.current.active;

        const themed = withPreviewTheme(html, currentThemeCss());

        globalThis.open(`${ARTIFACT_PREVIEW_PATH}#${encodePreviewFragment(themed)}`, "_blank", "noopener,noreferrer");
    }, []);

    const handleWidthChange = useCallback((event: ChangeEvent<HTMLSelectElement>) => {
        const { value } = event.target;

        if (isPreviewWidth(value)) {
            setWidth(value);
            writePreviewWidth(value);
        }
    }, []);

    const errorCount = messages.filter((message) => message.level === "error").length;
    const warningCount = messages.length - errorCount;
    const renderedSlots = pending ? [active, pending] : [active];
    const slots = stopped ? [] : renderedSlots;
    // A selection belongs to the page it was made in, and goes with it.
    const selection = selected?.key === active.key && !stopped ? selected.selection : undefined;

    const stoppedText: Record<StoppedPreview["reason"], string> = {
        flood: t`This page kept sending messages to the app, so its preview was stopped.`,
        person: t`You stopped this preview.`,
        stuck: t`This page stopped responding, so its preview was stopped.`,
    };
    let statusText = t`Live preview`;

    if (stopped) {
        statusText = t`Preview stopped`;
    } else if (isSlow) {
        statusText = t`This page is slow to respond. Stop it if it holds up your computer.`;
    } else if (holdWhileStreaming) {
        statusText = t`Live preview — renders when the component finishes streaming`;
    } else if (isStreaming) {
        statusText = t`Live preview — updating as the artifact streams`;
    }

    return (
        <div className="flex h-full flex-col">
            <div className="flex items-center justify-between gap-2 border-b px-3 py-1">
                <span aria-live="polite" className="text-muted-foreground text-xs" role="status">
                    {statusText}
                </span>
                <div className="flex items-center gap-1">
                    <select
                        aria-label={t`Preview width`}
                        className="border-border bg-background text-foreground focus-visible:ring-ring h-7 rounded-md border px-1 text-xs focus-visible:ring-2 focus-visible:outline-none"
                        onChange={handleWidthChange}
                        value={width}
                    >
                        <option value="fit">{t`Fit panel`}</option>
                        <option value="desktop">{t`Desktop (1280 px)`}</option>
                        <option value="tablet">{t`Tablet (768 px)`}</option>
                        <option value="phone">{t`Phone (390 px)`}</option>
                    </select>
                    {!stopped && (
                        <>
                            <TooltipIconButton onClick={() => stop("person")} tooltip={t`Stop preview`} variant={isSlow ? "destructive" : "ghost"}>
                                <StopCircleIcon aria-hidden="true" className="size-4" />
                            </TooltipIconButton>
                            <TooltipIconButton onClick={handleReload} tooltip={t`Reload preview`}>
                                <ArrowClockwiseIcon aria-hidden="true" className="size-4" />
                            </TooltipIconButton>
                        </>
                    )}
                    <TooltipIconButton onClick={handleOpenInNewTab} tooltip={t`Open preview in new tab`}>
                        <ArrowSquareOutIcon aria-hidden="true" className="size-4" />
                    </TooltipIconButton>
                </div>
            </div>
            <div className="bg-muted/40 min-h-0 flex-1 overflow-x-auto overflow-y-hidden">
                {/* Only the style changes with the width, so the loaded page is resized, not reloaded. */}
                <div className="relative mx-auto h-full" style={{ width: PREVIEW_WIDTHS[width] }}>
                    {stopped && (
                        <div className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center text-sm">
                            <p className="text-muted-foreground max-w-sm">{stoppedText[stopped.reason]}</p>
                            <Button className="gap-1.5" onClick={handleRunAgain} size="sm" type="button" variant="outline">
                                <PlayIcon aria-hidden="true" className="size-3.5" />
                                {t`Run again`}
                            </Button>
                        </div>
                    )}
                    {/* Keyed list: when `pending` is promoted it keeps its key, so React
                        moves nothing and the loaded frame is not reloaded. */}
                    {slots.map((slot) => {
                        const isVisible = slot.key === active.key;

                        return (
                            <iframe
                                allow={FRAME_POLICY}
                                aria-hidden={isVisible ? undefined : true}
                                className={cn(
                                    "absolute inset-0 size-full border-0",
                                    language === "svg" ? "bg-background" : "bg-white",
                                    !isVisible && "invisible",
                                )}
                                key={slot.key}
                                ref={(element) => {
                                    if (element) {
                                        framesRef.current.set(slot.key, element);
                                    } else {
                                        framesRef.current.delete(slot.key);
                                    }
                                }}
                                // allow-scripts WITHOUT allow-same-origin: the frame gets an opaque
                                // origin. Combining the two would let the artifact remove its own sandbox.
                                sandbox="allow-scripts"
                                src={ARTIFACT_PREVIEW_PATH}
                                tabIndex={isVisible ? undefined : -1}
                                title={t`Preview of ${title}`}
                            />
                        );
                    })}
                </div>
            </div>
            {selection && <PreviewQuoteBar onQuoted={() => setSelected(undefined)} selection={selection} threadId={active.threadId ?? threadId} />}
            {messages.length > 0 && (
                <details className="max-h-48 shrink-0 overflow-auto border-t text-xs">
                    <summary className="text-destructive cursor-pointer px-3 py-1.5 font-medium">
                        <span aria-live="polite" role="status">
                            {t`Console: ${errorCount} errors, ${warningCount} warnings`}
                        </span>
                    </summary>
                    <ul className="divide-y font-mono">
                        {messages.map((message) => (
                            <li
                                className={cn(
                                    "px-3 py-1 break-words whitespace-pre-wrap",
                                    message.level === "error" ? "text-destructive" : "text-amber-600 dark:text-amber-400",
                                )}
                                key={message.id}
                            >
                                {message.message}
                            </li>
                        ))}
                    </ul>
                </details>
            )}
        </div>
    );
});

CanvasCodePreview.displayName = "CanvasCodePreview";

export default CanvasCodePreview;
