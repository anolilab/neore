"use client";

import { useLingui } from "@lingui/react/macro";
import type { DiffSide } from "@neore/backend/source-control/types";
import { Button } from "@neore/ui/components/button";
import { Check, Link as LinkIcon } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import { diffLineUrl } from "../lib/deep-links";

type CopyOutcome = { status: "copied"; url: string } | { status: "failed" };

/** A copy result with the scope (the comparison a diff is at) it was made in: it is shown only while that scope is the current one. */
type ScopedOutcome = CopyOutcome & { scope: string };

/** What a caller of {@link writeLatest} learns when its write did not fail: it wrote, or a later copy was asked for before this one settled. */
type WriteResult = "superseded" | "written";

/** Which clipboard write was asked for last, across all copy controls: only that one reports, and an older one that settles after it is superseded. */
const clipboardWrites = { latest: 0 };

/**
 * Writes an address to the clipboard, at once, inside the click that asked for it: a browser only allows a clipboard write while that click is
 * still active, so a write is never put off behind an earlier one. When copies overlap, only the latest is reported: an older one that settles
 * later is answered as superseded (it neither copied nor failed, as far as its caller can tell). The latest learns the write's own result.
 */
const writeLatest = (url: string): Promise<WriteResult> => {
    clipboardWrites.latest += 1;

    const mine = clipboardWrites.latest;
    let write: Promise<void>;

    try {
        write = navigator.clipboard.writeText(url);
    } catch (error) {
        write = Promise.reject(error);
    }

    return write
        .then((): WriteResult => (mine === clipboardWrites.latest ? "written" : "superseded"))
        .catch((error: unknown): WriteResult => {
            if (mine === clipboardWrites.latest) {
                throw error;
            }

            return "superseded";
        });
};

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
            setOutcome(undefined);
        }
    }, [scope]);

    // A layout effect: its cleanup runs in the commit that removes the view.
    useLayoutEffect(
        () => () => {
            // A copy still writing when the view goes is not the latest any more, so its result is never scheduled.
            latestAttempt.current += 1;
            cancelPending.current?.();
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
        const settle = (next: CopyOutcome) => {
            if (attempt === latestAttempt.current) {
                cancelPending.current = afterTwoFrames(() => {
                    setOutcome({ ...next, scope: made });
                });
            }
        };

        try {
            if ((await writeLatest(url)) === "written") {
                settle({ status: "copied", url });
            }
        } catch {
            settle({ status: "failed" });
        }
    }, []);

    return { copiedUrl: outcome?.status === "copied" ? outcome.url : undefined, copy, outcome };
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
const CopyLinkButton = ({ label, url }: { label: string; url: string }) => {
    const { copiedUrl, copy, outcome } = useCopyLink();

    return (
        <>
            <Button
                aria-label={label}
                className="size-6 shrink-0 any-pointer-coarse:size-11"
                onClick={() => copy(url)}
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

const GUTTER = "flex w-6 shrink-0 items-center justify-center any-pointer-coarse:w-11";

/**
 * The button of one line. When it goes while it holds keyboard focus, `onFocusLost` runs before the browser drops focus to the page:
 * a layout-effect cleanup of a component that is being removed runs before its DOM node is.
 */
const LineCopyButton = ({ copied, label, onCopy, onFocusLost }: { copied: boolean; label: string; onCopy: () => void; onFocusLost?: () => void }) => {
    const button = useRef<HTMLButtonElement>(null);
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
        [],
    );

    return (
        <Button
            aria-label={label}
            className="size-5 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 any-pointer-coarse:size-11 any-pointer-coarse:opacity-100"
            onClick={onCopy}
            ref={button}
            size="icon"
            title={label}
            type="button"
            variant="ghost"
        >
            {copied ? <Check aria-hidden className="size-3.5" /> : <LinkIcon aria-hidden className="size-3.5" />}
        </Button>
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
    target,
}: {
    /** The address copied last, so its line can show a check. */
    copiedUrl: string | undefined;
    /** What every line of this file's link shares; `undefined` while it is not known, or where no link can be built. */
    fileLink: string | undefined;
    onCopy: (url: string) => void;
    /** Called when the link goes (the file's link became unavailable) while this line's button held keyboard focus. */
    onFocusLost?: () => void;
    /** The line and side this row stands for; `null` for a row that is not a line of either file. */
    target: { line: number; side: DiffSide } | null;
}) => {
    const { t } = useLingui();

    if (target === null || fileLink === undefined) {
        return <span aria-hidden className={GUTTER} />;
    }

    const url = diffLineUrl(fileLink, target.side, target.line);
    const { line } = target;
    const label = target.side === "old" ? t`Copy link to the old file, line ${line}` : t`Copy link to the new file, line ${line}`;

    return (
        <span className={GUTTER}>
            <LineCopyButton copied={copiedUrl === url} label={label} onCopy={() => onCopy(url)} onFocusLost={onFocusLost} />
        </span>
    );
};

export default CopyLinkButton;
