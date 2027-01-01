"use client";

import { Plural, useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import cn from "@neore/ui/utils/cn";
import { flushSync } from "react-dom";

import { TOUCH } from "../lib/touch";

const HUNK_LINES = /^@@ -\S+ \+(\d+)(?:,(\d+))? @@/u;

/** What is hidden in one file (in phrasing elements, as a diff can be a `pre`), said once over its diff, and the button that shows it or hides it again. */
export const WhitespaceNote = ({
    className,
    hidden,
    isAll,
    isShown,
    onToggle,
}: {
    className?: string;
    hidden: number;
    /** Nothing but whitespace has changed in the file. */
    isAll: boolean;
    /** The person asked to see what was hidden. */
    isShown: boolean;
    onToggle: () => void;
}) => {
    const { t } = useLingui();

    if (hidden === 0 && !isShown) {
        return null;
    }

    return (
        <span className={cn("text-muted-foreground flex flex-wrap items-center gap-x-2 px-3 py-1 font-sans text-xs whitespace-normal select-none", className)}>
            {hidden > 0 && (
                <span>
                    {isAll && <>{t`Only whitespace has changed in this file.`} </>}
                    <Plural one="# whitespace change is hidden." other="# whitespace changes are hidden." value={hidden} />
                </span>
            )}
            <Button className={TOUCH} onClick={onToggle} size="sm" type="button" variant="ghost">
                {hidden > 0 ? t`Show whitespace changes` : t`Hide whitespace changes`}
            </Button>
        </span>
    );
};

/** Says where the hunk is that is not drawn. */
export const useFoldedText = (): ((header: string) => string) => {
    const { t } = useLingui();

    return (header) => {
        const [, start = "1", count = "1"] = HUNK_LINES.exec(header) ?? [];
        const from = Number(start);
        const to = Math.max(from, from + Number(count) - 1);

        return t`Only whitespace has changed in lines ${from} to ${to}.`;
    };
};

/** Says where the hunk is that another step of the guide shows. */
const usePartFoldedText = (): ((header: string) => string) => {
    const { t } = useLingui();

    return (header) => {
        const [, start = "1", count = "1"] = HUNK_LINES.exec(header) ?? [];
        const from = Number(start);
        const to = Math.max(from, from + Number(count) - 1);

        return t`Lines ${from} to ${to} are not part of this step.`;
    };
};

/** In place of a hunk of which nothing is left. Once it is shown, the focus is on the hunk that stands there then. */
export const FoldedHunkRow = ({ header, onShow, text: own }: { header: string; onShow: () => void; text?: string }) => {
    const { t } = useLingui();
    const said = useFoldedText()(header);
    const text = own ?? said;

    return (
        <span
            aria-label={text}
            className="bg-muted/40 text-muted-foreground flex min-w-full flex-wrap items-center gap-x-2 px-3 py-0.5 font-sans text-xs whitespace-normal select-none"
            data-folded=""
            role="group"
        >
            <span>{text}</span>
            <Button
                className={TOUCH}
                onClick={(event) => {
                    const row = event.currentTarget.closest("[data-folded]");
                    const before = row?.previousElementSibling;
                    const parent = row?.parentElement;

                    flushSync(onShow);

                    const hunk = before == null ? parent?.firstElementChild : before.nextElementSibling;

                    (hunk as HTMLElement | null | undefined)?.focus({ preventScroll: true });
                }}
                size="sm"
                type="button"
                variant="ghost"
            >
                {t`Show`}
            </Button>
        </span>
    );
};

/** In place of a hunk that another part shows: leads there, or, when no part does, shows the hunk here. */
export const PartFoldedRow = ({
    header,
    leadsTo,
    onGoTo,
    onShow,
}: {
    header: string;
    /** The part that draws the hunk, when there is one. */
    leadsTo: number | undefined;
    onGoTo: ((part: number) => void) | undefined;
    onShow: () => void;
}) => {
    const { t } = useLingui();
    const text = usePartFoldedText()(header);

    if (leadsTo === undefined || onGoTo === undefined) {
        return <FoldedHunkRow header={header} onShow={onShow} text={text} />;
    }

    const [, start = "1", count = "1"] = HUNK_LINES.exec(header) ?? [];
    const from = Number(start);
    const to = Math.max(from, from + Number(count) - 1);
    const step = leadsTo + 1;
    const said = t`Lines ${from} to ${to} are shown in step ${step}.`;

    return (
        <span
            aria-label={said}
            className="bg-muted/40 text-muted-foreground flex min-w-full flex-wrap items-center gap-x-2 px-3 py-0.5 font-sans text-xs whitespace-normal select-none"
            data-folded=""
            role="group"
        >
            <span>{said}</span>
            <Button className={TOUCH} onClick={() => onGoTo(leadsTo)} size="sm" type="button" variant="ghost">
                {t`Go to step ${step}`}
            </Button>
        </span>
    );
};
