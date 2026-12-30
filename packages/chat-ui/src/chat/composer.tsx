import { useLingui } from "@lingui/react/macro";
import { buttonVariants } from "@neore/ui/components/button";
import { ArrowUpIcon } from "@phosphor-icons/react";
import type { KeyboardEvent, ReactNode } from "react";
import { memo, useCallback, useEffect, useRef, useState } from "react";

import cn from "../utils/cn";
import { restoreDraft } from "../utils/draft";

/** The tray every message box lies on: what matters now on its top edge, how the message is answered on its bottom edge. */
const COMPOSER_TRAY = "surface-well rounded-[26px] p-[5px]";

/** The card on the tray: what the person says. Its corners are the tray's, less the gap between them. */
const COMPOSER_CARD = cn(
    "surface-raised rounded-[21px]",
    // Where the caret is: the card's own edge, in ink. The field itself has no edge.
    "outline-ring -outline-offset-1 has-[textarea:focus]:outline-2",
);

/** The tray's bottom edge. */
const COMPOSER_STRIP = "flex flex-row flex-wrap items-center gap-0.5 px-1 pt-1.5 pb-0.5 [&_button]:rounded-full";

interface ComposerProps {
    /** Inside the card, above the text: the page on offer, or what is attached. */
    cardSlot?: ReactNode;
    className?: string;
    disabled?: boolean;

    /**
     * Text to load into the composer from outside (a quick prompt, a restored
     * draft). Applied whenever `id` changes, so the same text can be loaded
     * twice; the textarea is focused afterwards. With `keepTyped` the text goes
     * in front of what the field holds now (a failed send's text, which must
     * not overwrite what was typed since).
     */
    draft?: { id: number; keepTyped?: boolean; text: string };
    /** Changes whenever the field should take focus (after Stop, after the page card is removed). */
    focusRequest?: number;
    /** What the field holds at the start: an unsent draft kept elsewhere. */
    initialText?: string;
    /** Sending waits (a page is being read), with no sign of a reply: nothing is cleared and no Enter is lost. */
    isSendBlocked?: boolean;
    /** A Stop is out: the control waits for its answer. */
    isStopping?: boolean;
    /** A reply runs: the field stays usable for writing, sending waits. */
    isStreaming?: boolean;
    onSend: (text: string) => void;
    /** Shown as Stop on the tray's top edge while a reply runs. */
    onStop?: () => void;
    /** Told what the field holds after every change. */
    onTextChange?: (text: string) => void;
    placeholder?: string;
    /** The tray's bottom edge: the model and what else is set per message. */
    strip?: ReactNode;
}

const Composer = memo(
    ({
        cardSlot,
        className,
        disabled = false,
        draft,
        focusRequest,
        initialText = "",
        isSendBlocked = false,
        isStopping = false,
        isStreaming = false,
        onSend,
        onStop,
        onTextChange,
        placeholder,
        strip,
    }: ComposerProps) => {
        const { t } = useLingui();
        const [text, setText] = useState(initialText);
        const textareaRef = useRef<HTMLTextAreaElement>(null);

        const canSend = text.trim().length > 0 && !disabled && !isStreaming && !isSendBlocked;

        // Auto-resize textarea
        const adjustHeight = useCallback(() => {
            const element = textareaRef.current;

            if (!element) {
                return;
            }

            element.style.height = "auto";

            const maxHeight = 200;
            const newHeight = Math.min(element.scrollHeight, maxHeight);

            element.style.height = `${newHeight}px`;
        }, []);

        useEffect(() => {
            adjustHeight();
        }, [text, adjustHeight]);

        useEffect(() => {
            onTextChange?.(text);
        }, [onTextChange, text]);

        // Load a new `draft` during render (React's "adjust state on prop change"
        // pattern) rather than in an effect, so the text never renders stale.
        const [appliedDraftId, setAppliedDraftId] = useState<number | undefined>(undefined);

        if (draft && draft.id !== appliedDraftId) {
            setAppliedDraftId(draft.id);
            setText((typed) => (draft.keepTyped ? restoreDraft(draft.text, typed) : draft.text));
        }

        const draftId = draft?.id;

        useEffect(() => {
            if (draftId !== undefined || focusRequest !== undefined) {
                textareaRef.current?.focus();
            }
        }, [draftId, focusRequest]);

        const handleSend = () => {
            const trimmed = text.trim();

            if (!trimmed || disabled || isStreaming || isSendBlocked) {
                return;
            }

            onSend(trimmed);
            setText("");

            // Reset height after clearing
            requestAnimationFrame(() => {
                if (textareaRef.current) {
                    textareaRef.current.style.height = "auto";
                }
            });
        };

        const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
            if (event.nativeEvent.isComposing) {
                return;
            }

            if (event.key !== "Enter" || event.shiftKey) {
                return;
            }

            event.preventDefault();
            handleSend();
        };

        return (
            <div className={cn("w-full px-3 pb-3", className)}>
                <div className={COMPOSER_TRAY}>
                    {isStreaming && (
                        <div className="flex items-center gap-2.5 ps-3 pe-2 pt-0.5 pb-2">
                            <span aria-hidden="true" className="bg-foreground size-2 shrink-0 rounded-full" />
                            <span className="min-w-0 flex-1 truncate text-sm font-medium">{t`Replying`}</span>
                            {onStop && (
                                <button
                                    // Not `disabled`: that would drop focus from the control while it waits for its answer.
                                    aria-disabled={isStopping}
                                    className={cn(
                                        buttonVariants({ size: "sm", variant: "outline" }),
                                        "bg-surface-panel h-8 rounded-full px-3.5 aria-disabled:cursor-default aria-disabled:opacity-50",
                                    )}
                                    onClick={() => {
                                        if (!isStopping) {
                                            onStop();
                                        }
                                    }}
                                    type="button"
                                >
                                    {t`Stop`}
                                </button>
                            )}
                        </div>
                    )}

                    <div className={COMPOSER_CARD}>
                        {cardSlot}
                        <div className="flex items-end gap-2 px-3 pt-1 pb-2.5">
                            <textarea
                                aria-label={t`Message input`}
                                className={cn(
                                    // repo-rule-disable-next-line pixel-text-size -- the message field; no token or shared class has this size
                                    "text-foreground placeholder:text-muted-foreground flex-1 resize-none bg-transparent text-[15px] focus:outline-none",
                                    "max-h-[200px] min-h-[56px] px-1 py-2 leading-6",
                                    "disabled:cursor-not-allowed disabled:opacity-50",
                                )}
                                disabled={disabled}
                                onChange={(event) => setText(event.target.value)}
                                onKeyDown={handleKeyDown}
                                placeholder={placeholder ?? t`Message...`}
                                ref={textareaRef}
                                rows={1}
                                spellCheck
                                value={text}
                            />

                            <button
                                aria-label={t`Send message`}
                                className={cn(
                                    "bg-primary text-primary-label hover:bg-primary-hover flex size-9 shrink-0 items-center justify-center rounded-full transition-colors",
                                    "focus-visible:outline-ring focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-solid",
                                    "disabled:cursor-not-allowed disabled:opacity-30",
                                )}
                                disabled={!canSend}
                                onClick={handleSend}
                                type="button"
                            >
                                <ArrowUpIcon aria-hidden="true" className="size-4" />
                            </button>
                        </div>
                    </div>

                    {strip && <div className={COMPOSER_STRIP}>{strip}</div>}
                </div>
            </div>
        );
    },
);

export default Composer;
