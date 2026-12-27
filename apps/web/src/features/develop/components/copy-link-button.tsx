"use client";

import { useLingui } from "@lingui/react/macro";
import type { DiffSide } from "@neore/backend/source-control/types";
import type { DiffTarget } from "@neore/client-runtime";
import { Button } from "@neore/ui/components/button";
import { Check, Link as LinkIcon } from "lucide-react";
import type { FocusEvent, KeyboardEvent, MouseEvent, RefObject } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { diffLineUrl } from "../lib/deep-links";

type CopyOutcome = { status: "copied"; url: string } | { status: "failed" };

/** A copy result with the scope (the comparison a diff is at) it was made in: it is shown only while that scope is the current one. */
type ScopedOutcome = CopyOutcome & { scope: string };

/** What a caller of {@link writeLatest} learns when its write did not fail: it wrote, or a later copy was asked for before this one settled. */
type WriteResult = "superseded" | "written";

interface WriteJob {
    reject: (error: unknown) => void;
    resolve: (result: WriteResult) => void;
    ticket: number;
    url: string;
}

/**
 * Which clipboard write was asked for last, across all copy controls (`latest`), and whether one is under way (`busy`). Only the latest
 * reports: the clipboard ends up holding the latest address.
 */
const clipboardWrites: {
    busy: boolean;
    /** The newest write that has landed on the clipboard by `writeText` (its ticket and address), so an older write that lands after it can put it back. */
    landed: { ticket: number; url: string };
    latest: number;
    /** Deferred writes (started inside their click, their text decided once the write before them settled) that are still wanted. */
    pending: WriteJob[];
    /** Settles when the write under way has ended. */
    settled: Promise<void>;
} = { busy: false, landed: { ticket: 0, url: "" }, latest: 0, pending: [], settled: Promise.resolve() };

/** Whether a browser can start a write now and decide its text later (`ClipboardItem` takes a promise), which WebKit needs to write inside the click. */
const canDeferWrite = (): boolean => typeof ClipboardItem !== "undefined" && typeof navigator.clipboard.write === "function";

/**
 * Starts the write for a copy asked for while another write is under way, inside the click that asked for it. Its text is decided only when the
 * write before it has ended: its own link if its copy is still wanted then, and no write at all if its view is gone, so a write never carries
 * another copy's link. Writes end in order, so the newest link is last.
 */
const runDeferredWrite = (job: WriteJob): void => {
    const previous = clipboardWrites.settled;

    clipboardWrites.pending.push(job);

    const text = previous.then(() => {
        if (!clipboardWrites.pending.includes(job)) {
            // Dropped while it waited: failing the promised text writes nothing.
            throw new Error("The copy was dropped before it was written");
        }

        clipboardWrites.pending = clipboardWrites.pending.filter((other) => other !== job);

        return new Blob([job.url], { type: "text/plain" });
    });

    // A refused text rejects the write, which is handled below; the text promise itself must not also report as unhandled.
    text.catch(() => {});
    // Asked for here, inside the click: only the text it will carry is still to come.
    const write = navigator.clipboard.write([new ClipboardItem({ "text/plain": text })]);
    const settled = (async (): Promise<void> => {
        try {
            await write;
            job.resolve(job.ticket === clipboardWrites.latest ? "written" : "superseded");
        } catch (error) {
            clipboardWrites.pending = clipboardWrites.pending.filter((other) => other !== job);

            if (job.ticket === clipboardWrites.latest) {
                job.reject(error);
            } else {
                job.resolve("superseded");
            }
        }

        // A write that failed early must not release the queue while the write before it is still running: it could land after the next one.
        await previous;
    })();

    clipboardWrites.settled = settled;
    clipboardWrites.busy = true;
    void settled.finally(() => {
        if (clipboardWrites.settled === settled) {
            clipboardWrites.busy = false;
        }
    });
};

const runWrite = async (job: WriteJob): Promise<void> => {
    clipboardWrites.busy = true;

    let finish: () => void = () => {};

    // eslint-disable-next-line unicorn/prefer-promise-with-resolvers
    const own = new Promise<void>((resolve) => {
        finish = resolve;
    });

    clipboardWrites.settled = own;

    try {
        // Asked for before the first await, so an idle clipboard is written inside the click that asked for it.
        await navigator.clipboard.writeText(job.url);

        if (job.ticket > clipboardWrites.landed.ticket) {
            clipboardWrites.landed = { ticket: job.ticket, url: job.url };
        } else {
            // Writes started side by side can land in either order, and this older one landed after a newer one: the clipboard now holds
            // the older address. The newest address is written again, so the newest copy is the last one written. A still newer copy can
            // land while that correction is under way (a plain write is not held behind it): the correction is then repeated with it, so a
            // correction never ends last with an address that is no longer the newest.
            for (let target = clipboardWrites.landed; ; target = clipboardWrites.landed) {
                await navigator.clipboard.writeText(target.url).catch(() => {});

                if (clipboardWrites.landed.ticket === target.ticket) {
                    break;
                }
            }
        }

        job.resolve(job.ticket === clipboardWrites.latest ? "written" : "superseded");
    } catch (error) {
        if (job.ticket === clipboardWrites.latest) {
            job.reject(error);
        } else {
            job.resolve("superseded");
        }
    } finally {
        finish();

        // A deferred write started meanwhile (it waits on this one) keeps the clipboard busy until it has ended.
        if (clipboardWrites.settled === own) {
            clipboardWrites.busy = false;
        }
    }
};

/**
 * Writes an address to the clipboard. An idle clipboard is written at once, inside the click that asked for it (a browser only allows a
 * write while that click is active). While a write is under way, a later copy is started inside its own click too: where the browser takes a
 * promised text (`ClipboardItem`) its text is decided once the write before it has ended, elsewhere it is written at once (a write queued behind a
 * slow one could run after the click's permission has lapsed and be refused). Only the latest copy is reported: an older one is answered as
 * superseded (it neither copied nor failed, as far as its caller can tell). `ticket` names the copy, for {@link isLatestWrite}.
 */
const writeLatest = (url: string): { result: Promise<WriteResult>; ticket: number } => {
    clipboardWrites.latest += 1;

    const ticket = clipboardWrites.latest;
    const result = new Promise<WriteResult>((resolve, reject) => {
        const job = { reject, resolve, ticket, url };

        if (clipboardWrites.busy && canDeferWrite()) {
            runDeferredWrite(job);
        } else {
            void runWrite(job);
        }
    });

    return { result, ticket };
};

/** Drops the copy `ticket` names if its deferred write still waits for the text, answering it as superseded: its view is gone, so it must not write. */
const dropQueuedWrite = (ticket: number): void => {
    const deferred = clipboardWrites.pending.find((job) => job.ticket === ticket);

    if (deferred !== undefined) {
        // Its write is already under way and cannot be cancelled: its text is refused when it comes, so nothing is written.
        clipboardWrites.pending = clipboardWrites.pending.filter((job) => job !== deferred);
        deferred.resolve("superseded");
    }
};

/** Whether no copy anywhere has been asked for since the one `ticket` names. */
const isLatestWrite = (ticket: number): boolean => ticket === clipboardWrites.latest;

/**
 * Runs `callback` in the second animation frame from now, and returns a function that cancels it. The first frame renders
 * whatever the page holds now; the callback runs in the one after it, so a change made before this call has been drawn.
 */
const afterTwoFrames = (callback: () => void): (() => void) => {
    let handle = 0;

    handle = requestAnimationFrame(() => {
        handle = requestAnimationFrame(callback);
    });

    return () => {
        cancelAnimationFrame(handle);
    };
};

/**
 * The result of the last copy, for as long as it is shown (2 seconds). One owner holds it, so a list of many buttons
 * shares one live region; a copy that fails replaces an earlier "copied". Each copy clears the result when it starts and
 * sets it again two frames after it ends, so the live region is drawn empty in between: a repeated copy changes its text
 * again and is announced again, even when the write settles within the frame of the click. A newer copy cancels a result
 * that is still waiting to be set. The result belongs to the `scope` it was made in (a diff passes its comparison): when the scope
 * changes the result is dropped, so a line at the same path, side and number in another comparison is not shown as copied.
 */
export const useCopyLink = (
    scope = "",
    /** Whether the lines can be copied now; a copy still waiting for the clipboard is dropped when it is not (the line's button is gone). */
    available = true,
): {
    copiedUrl: string | undefined;
    copy: (url: string) => Promise<void>;
    outcome: CopyOutcome | undefined;
} => {
    const [scoped, setOutcome] = useState<ScopedOutcome | undefined>();
    const outcome = scoped?.scope === scope ? scoped : undefined;
    const scopeNow = useRef(scope);

    useEffect(() => {
        if (scoped === undefined) {
            return () => {};
        }

        const timer = setTimeout(setOutcome, 2000, undefined);

        return () => clearTimeout(timer);
    }, [scoped]);

    // Only the most recent copy writes the outcome: an older write that settles later must not move the mark to its line.
    const latestAttempt = useRef(0);
    // The clipboard tickets of this hook's copies that have not ended, so every copy still waiting for the clipboard can be dropped when the view goes.
    const tickets = useRef(new Set<number>());
    const dropAll = () => {
        for (const ticket of tickets.current) {
            dropQueuedWrite(ticket);
        }

        tickets.current.clear();
    };
    // Cancels the result of the last copy while it waits for its frames; `undefined` when nothing waits.
    const cancelPending = useRef<(() => void) | undefined>(undefined);

    // Another comparison is not the one the copy was made in: a result still waiting for its frames is dropped with the shown one.
    const lastScope = useRef(scope);

    useLayoutEffect(() => {
        scopeNow.current = scope;

        if (lastScope.current !== scope) {
            lastScope.current = scope;
            latestAttempt.current += 1;
            cancelPending.current?.();
            cancelPending.current = undefined;
            dropAll();
            setOutcome(undefined);
        }
    }, [scope]);

    // A refresh that leaves the retained patch stale takes the line buttons away: a copy of one still waiting for the clipboard must not write.
    useLayoutEffect(() => {
        if (available) {
            return;
        }

        latestAttempt.current += 1;
        cancelPending.current?.();
        cancelPending.current = undefined;
        dropAll();
    }, [available]);

    // A layout effect: its cleanup runs in the commit that removes the view.
    useLayoutEffect(
        () => () => {
            // A copy still writing when the view goes is not the latest any more, so its result is never scheduled.
            latestAttempt.current += 1;
            cancelPending.current?.();
            dropAll();
        },
        [],
    );

    // Stable between renders, so a memoized diff line is not drawn again for a copy it has no part in.
    const copy = useCallback(async (url: string) => {
        const attempt = latestAttempt.current + 1;

        latestAttempt.current = attempt;
        cancelPending.current?.();
        cancelPending.current = undefined;
        setOutcome(undefined);

        const made = scopeNow.current;
        const { result, ticket } = writeLatest(url);

        tickets.current.add(ticket);
        void result.then(() => tickets.current.delete(ticket)).catch(() => tickets.current.delete(ticket));
        const settle = (next: CopyOutcome) => {
            if (attempt === latestAttempt.current) {
                cancelPending.current = afterTwoFrames(() => {
                    // Another control's copy may have been asked for in these frames: only the latest copy anywhere is shown or announced.
                    if (isLatestWrite(ticket)) {
                        setOutcome({ ...next, scope: made });
                    }
                });
            }
        };

        try {
            if ((await result) === "written") {
                settle({ status: "copied", url });
            }
        } catch {
            settle({ status: "failed" });
        }
    }, []);

    return { copiedUrl: outcome?.status === "copied" ? outcome.url : undefined, copy, outcome };
};

/**
 * Calls `onFocusLost` when the button that holds keyboard focus goes: a layout-effect cleanup of a component that is being removed
 * runs before its DOM node is, so focus can still be handed on before the browser drops it to the page.
 */
const useFocusLost = (button: RefObject<HTMLButtonElement | null>, onFocusLost: (() => void) | undefined): void => {
    const latest = useRef(onFocusLost);

    useLayoutEffect(() => {
        latest.current = onFocusLost;
    });

    useLayoutEffect(
        () => () => {
            if (button.current !== null && document.activeElement === button.current) {
                latest.current?.();
            }
        },
        [button],
    );
};

/** The live region that announces the outcome of a copy; empty while there is nothing to say. */
export const CopyLinkStatus = ({ outcome }: { outcome: CopyOutcome | undefined }) => {
    const { t } = useLingui();
    let message = "";

    if (outcome?.status === "copied") {
        message = t`Link copied`;
    } else if (outcome?.status === "failed") {
        message = t`Could not copy the link`;
    }

    return (
        <span className="sr-only" role="status">
            {message}
        </span>
    );
};

/**
 * An icon button that copies the host's own address for one item (a check run, a commit) and announces the outcome in its own
 * live region. The address is already known when it is clicked, so the write starts inside the click.
 */
const CopyLinkButton = ({ label, onFocusLost, url }: { label: string; onFocusLost?: () => void; url: string }) => {
    const { copiedUrl, copy, outcome } = useCopyLink();
    const button = useRef<HTMLButtonElement>(null);

    useFocusLost(button, onFocusLost);

    return (
        <>
            <Button
                aria-label={label}
                className="size-6 shrink-0 any-pointer-coarse:size-11"
                onClick={() => copy(url)}
                ref={button}
                size="icon"
                title={label}
                type="button"
                variant="ghost"
            >
                {copiedUrl === url ? <Check aria-hidden className="size-3.5" /> : <LinkIcon aria-hidden className="size-3.5" />}
            </Button>
            <CopyLinkStatus outcome={outcome} />
        </>
    );
};

/** Whether any pointer cannot hover (a touch screen): nothing would reveal a line's control there, so every line shows it. */
export const useCoarsePointer = (): boolean => {
    const [coarse] = useState(() => typeof matchMedia === "function" && matchMedia("(any-pointer: coarse)").matches);

    return coarse;
};

/** What makes a diff row the control that copies its line's link, for a row with no other tab stop (no comment button). */
interface RowAction {
    /** What the row is called to assistive technology: it is a button that copies the link. */
    label: string;
    onActivate: () => void;
    /** Called when the row goes while it holds keyboard focus (a refresh replaced it), before the browser drops focus to the page. */
    onFocusLost?: () => void;
    /** Called when the row takes focus, so the diff knows which row is its one tab stop. */
    onStop: () => void;
    /** Whether this row is the one tab stop of its diff; the others are reached with the arrow keys. */
    tabStop: boolean;
}

/**
 * Whether one row shows its copy control: while the pointer is on it, focus is inside it, or `keep` holds (its link was just copied). Every other row
 * mounts none, so a long patch is not a button and an effect per line. The returned handlers go on the row.
 *
 * `action` is for a row with no other tab stop (no comment button): the row is then a button named for what it does, and one row of the diff
 * is the tab stop (a long patch is one stop, not one per line); Up and Down move to the other rows, Enter or Space copies the line's link.
 *
 * `onFocusLost` is for a row without an action that can hold focus all the same (the first line of a change).
 */
export const useRowReveal = (keep: boolean, action?: RowAction, onFocusLost?: () => void) => {
    const [hovered, setHovered] = useState(false);
    const [focused, setFocused] = useState(false);
    const row = useRef<HTMLElement | null>(null);
    const setRow = useCallback((node: HTMLElement | null) => {
        row.current = node;
    }, []);
    const latestFocusLost = useRef(action?.onFocusLost ?? onFocusLost);

    const hadAction = useRef(action !== undefined);

    // The last hand-off the row had: a row that lost its action has none now, but still owes one for the focus it held.
    useLayoutEffect(() => {
        if (action !== undefined) {
            latestFocusLost.current = action.onFocusLost;
        } else if (onFocusLost !== undefined) {
            latestFocusLost.current = onFocusLost;
        }
    });

    // A row that stays rendered but loses its copy action (a refresh took the link away) is no longer a button or a tab stop, so focus moves on
    // as it does when the row goes.
    const hasAction = action !== undefined;

    useLayoutEffect(() => {
        if (hadAction.current && !hasAction && row.current !== null && document.activeElement === row.current) {
            latestFocusLost.current?.();
        }

        hadAction.current = hasAction;
    }, [hasAction]);

    // The row is the control that holds focus here (the gutter button is out of the tab order), so its own removal hands focus on.
    useLayoutEffect(
        () => () => {
            if (row.current !== null && document.activeElement === row.current) {
                latestFocusLost.current?.();
            }
        },
        [],
    );

    return {
        handlers: {
            ref: setRow,
            "aria-label": action?.label,
            "data-copy-row": action === undefined ? undefined : "",
            onBlur: (event: FocusEvent<HTMLElement>) => {
                if (!event.currentTarget.contains(event.relatedTarget)) {
                    setFocused(false);
                }
            },
            // A click the row itself receives, from a pointer, a screen reader or voice control: the row is exposed as a button.
            // The Enter and Space keys are handled below (a non-native button gets no click from them), so one press copies once.
            onClick:
                action === undefined
                    ? undefined
                    : (event: MouseEvent<HTMLElement>) => {
                          if (event.target === event.currentTarget) {
                              action.onActivate();
                          }
                      },
            onFocus: () => {
                setFocused(true);
                action?.onStop();
            },
            onKeyDown:
                action === undefined
                    ? undefined
                    : (event: KeyboardEvent<HTMLElement>) => {
                          // Only the row's own key press: a key pressed on the control inside it is that control's.
                          if (event.target !== event.currentTarget) {
                              return;
                          }

                          if (event.key === "Enter" || event.key === " ") {
                              event.preventDefault();
                              action.onActivate();

                              return;
                          }

                          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                              const { parentElement } = event.currentTarget;
                              // The rows of a large diff stand in blocks (`diff-blocks.tsx`): the arrows go on from one to the next.
                              const list = parentElement?.matches(".diff-block") ? parentElement.parentElement : parentElement;
                              const rows = [...(list?.querySelectorAll<HTMLElement>("[data-copy-row]") ?? [])];
                              const next = rows[rows.indexOf(event.currentTarget) + (event.key === "ArrowDown" ? 1 : -1)];

                              if (next !== undefined) {
                                  event.preventDefault();
                                  next.focus();
                              }
                          }
                      },
            onMouseEnter: () => setHovered(true),
            onMouseLeave: () => setHovered(false),
            role: action === undefined ? undefined : "button",
            tabIndex: action?.tabStop === undefined ? undefined : Number(action.tabStop) - 1,
        },
        revealed: keep || hovered || focused,
    };
};

/** The label of the row that copies a line's link, the same words as the button it shows. */
export const useLineCopyLabel = (target: { line: number; side: DiffSide } | null): string | undefined => {
    const { t } = useLingui();

    if (target === null) {
        return undefined;
    }

    const { line } = target;

    return target.side === "old" ? t`Copy link to the old file, line ${line}` : t`Copy link to the new file, line ${line}`;
};

/**
 * The one tab stop of a diff's copy rows: the row that last held focus, else the first row that can be copied. `canCopy` says, per row index,
 * whether the row is a copy row.
 */
export const useRowStop = (count: number, canCopy: (index: number) => boolean) => {
    const [stop, setStop] = useState(-1);
    let first = -1;

    for (let index = 0; first === -1 && index < count; index += 1) {
        if (canCopy(index)) {
            first = index;
        }
    }

    return { setStop, stop: stop >= 0 && stop < count && canCopy(stop) ? stop : first };
};

const GUTTER = "flex w-6 shrink-0 items-center justify-center any-pointer-coarse:w-11";

/** The button of one line. When it goes while it holds keyboard focus, `onFocusLost` runs before the browser drops focus to the page. */
const LineCopyButton = ({
    copied,
    label,
    onCopy,
    onFocusLost,
    rowActs,
}: {
    copied: boolean;
    label: string;
    onCopy: () => void;
    onFocusLost?: () => void;
    rowActs: boolean;
}) => {
    const button = useRef<HTMLButtonElement>(null);

    useFocusLost(button, onFocusLost);

    return (
        <Button
            // The row is the button for a keyboard and a screen reader (same name, same action): this one is for a pointer.
            aria-hidden={rowActs || undefined}
            aria-label={label}
            className="size-5 any-pointer-coarse:size-11"
            onClick={onCopy}
            // The row is the control that takes focus: a press on this one (hidden from a screen reader) must not move focus onto it.
            onMouseDown={rowActs ? (event) => event.preventDefault() : undefined}
            ref={button}
            size="icon"
            tabIndex={rowActs ? -1 : undefined}
            title={label}
            type="button"
            variant="ghost"
        >
            {copied ? <Check aria-hidden className="size-3.5" /> : <LinkIcon aria-hidden className="size-3.5" />}
        </Button>
    );
};

/** The control of one revealed line: only a row that shows it pays for its translation and its button. */
const RevealedLineLink = ({
    copiedUrl,
    fileLink,
    onCopy,
    onFocusLost,
    rowActs,
    target,
}: {
    copiedUrl: string | undefined;
    fileLink: string;
    onCopy: (url: string) => void;
    onFocusLost?: () => void;
    rowActs: boolean;
    target: DiffTarget;
}) => {
    const { t } = useLingui();
    const url = diffLineUrl(fileLink, target);
    const { line } = target;
    const label = target.side === "old" ? t`Copy link to the old file, line ${line}` : t`Copy link to the new file, line ${line}`;

    return (
        <span className={GUTTER}>
            <LineCopyButton copied={copiedUrl === url} label={label} onCopy={() => onCopy(url)} onFocusLost={onFocusLost} rowActs={rowActs} />
        </span>
    );
};

/**
 * The copy action in the gutter of one diff line. The gutter cell is always there, before the text, so the text never moves or sits under the
 * button; the button is in it only when the line has a target and a link can be built (not before the file's anchor is
 * known). Sized to the line, so it does not change the row's height; a full touch target, and always visible, where any
 * pointer is coarse (the row grows there). The owner (the diff) holds the copied state and the live region.
 */
export const DiffLineLink = ({
    copiedUrl,
    fileLink,
    onCopy,
    onFocusLost,
    revealed,
    rowActs = false,
    target,
}: {
    /** The address copied last, so its line can show a check. */
    copiedUrl: string | undefined;
    /** What every line of this file's link shares; `undefined` while it is not known, or where no link can be built. */
    fileLink: string | undefined;
    onCopy: (url: string) => void;
    /** Called when the link goes (the file's link became unavailable) while this line's button held keyboard focus. */
    onFocusLost?: () => void;
    /** Whether the row shows its control now (see {@link useRowReveal}); the gutter cell is there either way. */
    revealed: boolean;
    /** The row itself is the keyboard and screen-reader control (see {@link useRowReveal}), so this button is for a pointer only. */
    rowActs?: boolean;
    /** The line and side this row stands for; `null` for a row that is not a line of either file. */
    target: DiffTarget | null;
}) => {
    if (target === null || fileLink === undefined || !revealed) {
        return <span aria-hidden className={GUTTER} />;
    }

    return <RevealedLineLink copiedUrl={copiedUrl} fileLink={fileLink} onCopy={onCopy} onFocusLost={onFocusLost} rowActs={rowActs} target={target} />;
};

export default CopyLinkButton;
