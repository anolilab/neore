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

/** What a caller of {@link writeLatest} learns when its write did not fail: it wrote, or a later copy took its place before it ran. */
type WriteResult = "superseded" | "written";

/** The one write waiting for the write in flight: the latest address asked for, and how to answer the caller that asked for it. */
interface QueuedWrite {
    /** The copy control that asked: a write it left behind when it went is not made. */
    owner: object;
    reject: (reason: unknown) => void;
    resolve: (result: WriteResult) => void;
    url: string;
}

/**
 * The clipboard write in flight (`undefined` once it has settled; the promise never rejects), and the one write waiting for
 * it. Shared by all copy controls.
 */
const clipboardWrites: { inFlight: Promise<void> | undefined; queued: QueuedWrite | undefined } = {
    inFlight: undefined,
    queued: undefined,
};

/** Starts the write now, in the caller's turn, and tracks it as the one in flight until it settles. */
const startWrite = (url: string): Promise<void> => {
    let write: Promise<void>;

    try {
        write = navigator.clipboard.writeText(url);
    } catch (error) {
        write = Promise.reject(error);
    }

    const settled = write.catch(() => {});

    clipboardWrites.inFlight = settled;
    void settled.finally(() => {
        if (clipboardWrites.inFlight === settled) {
            clipboardWrites.inFlight = undefined;
        }
    });

    return write;
};

/** The copy controls that are mounted: a write queued by one that is gone is not made, whatever the order the cleanups ran in. */
const liveOwners = new Set<object>();

/** Writes the address waiting behind the write that has just settled, and answers the caller that asked for it. */
const writeQueued = async (): Promise<void> => {
    const next = clipboardWrites.queued;

    clipboardWrites.queued = undefined;

    if (next !== undefined && !liveOwners.has(next.owner)) {
        next.resolve("superseded");

        return;
    }

    if (next !== undefined) {
        try {
            await startWrite(next.url);
            next.resolve("written");
        } catch (error) {
            next.reject(error);
        }
    }
};

/**
 * Writes an address to the clipboard. With no write in flight it writes at once, inside the click, because a browser only
 * allows a clipboard write while the click that asked for it is still active. While a write is in flight, only the latest
 * address is kept and written once, when that write has settled. A copy replaced while it waits is answered as superseded: it
 * wrote nothing, so its caller reports neither a copy nor a failure. The caller that does write learns the write's own result.
 */
const writeLatest = (url: string, owner: object): Promise<WriteResult> => {
    const { inFlight, queued } = clipboardWrites;

    if (inFlight === undefined) {
        return startWrite(url).then((): WriteResult => "written");
    }

    return new Promise<WriteResult>((resolve, reject) => {
        queued?.resolve("superseded");
        clipboardWrites.queued = { owner, reject, resolve, url };

        if (queued === undefined) {
            void inFlight.then(writeQueued);
        }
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
    cancelQueued: () => void;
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
    const owner = useRef({});
    const latestAttempt = useRef(0);
    // Cancels the result of the last copy while it waits for its frames; `undefined` when nothing waits.
    const cancelPending = useRef<(() => void) | undefined>(undefined);

    /** Drops a write this view left waiting behind another one: its link stopped being right (the comparison moved on, or the view went). */
    const cancelQueued = useCallback(() => {
        const { queued } = clipboardWrites;

        if (queued?.owner === owner.current) {
            queued.resolve("superseded");
            clipboardWrites.queued = undefined;
        }
    }, []);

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

    // A layout effect: its cleanup runs in the commit that removes the view, before a write that was waiting can start.
    useLayoutEffect(() => {
        const mine = owner.current;

        liveOwners.add(mine);

        return () => {
            liveOwners.delete(mine);
            // A copy still writing when the view goes is not the latest any more, so its result is never scheduled.
            latestAttempt.current += 1;
            cancelPending.current?.();
            cancelQueued();
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps -- `cancelQueued` reads the owner ref and the shared queue only
    }, []);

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
            if ((await writeLatest(url, owner.current)) === "written") {
                settle({ status: "copied", url });
            }
        } catch {
            settle({ status: "failed" });
        }
    }, []);

    return { cancelQueued, copiedUrl: outcome?.status === "copied" ? outcome.url : undefined, copy, outcome };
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
 * live region. The address is already known when it is clicked, so the write starts inside the click (unless an earlier write is still pending).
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
