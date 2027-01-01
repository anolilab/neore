"use client";

import { Plural, useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Kbd } from "@neore/ui/components/kbd";
import { CaretLeftIcon, ClockClockwiseIcon } from "@phosphor-icons/react";

import type { VisitPlace } from "../lib/visit";

export const QUEUE_END_TITLE_ID = "queue-end-title";

/**
 * The bar at the bottom of the page while a pull request is open: back to the list, the place in the queue, put it back, and the next one.
 * It sits in the page's flow, stuck to the bottom of its scroll area, so it covers nothing.
 */
export const QueueBar = ({
    onBack,
    onNext,
    onSkip,
    place,
}: {
    onBack: () => void;
    /** Goes on to the next, or ends the queue when there is none. */
    onNext: () => void;
    onSkip: () => void;
    place: VisitPlace;
}) => {
    const { t } = useLingui();
    const { next, position } = place;
    const nextTitle = next?.title ?? "";

    return (
        <nav
            aria-label={t`Queue`}
            className="bg-surface-main border-border sticky bottom-0 z-10 -mx-4 mt-auto -mb-4 flex items-center gap-3 border-t px-4 py-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] md:-mx-6 md:-mb-6 md:px-6"
        >
            <Button aria-label={t`Back to the list`} className="-ms-2 max-md:h-11" onClick={onBack} type="button" variant="ghost">
                <CaretLeftIcon aria-hidden />
                {t`List`}
            </Button>
            {position !== null && <span className="text-muted-foreground shrink-0 text-xs">{t`${position.at} of ${position.of}`}</span>}
            <Button aria-label={t`Skip until tomorrow`} className="ms-auto max-md:size-11" onClick={onSkip} type="button" variant="ghost">
                <ClockClockwiseIcon aria-hidden className="md:hidden" />
                <span className="max-md:sr-only">{t`Skip until tomorrow`}</span>
            </Button>
            {(next !== undefined || position !== null) && (
                <Button aria-keyshortcuts="N" className="ph-no-capture min-w-0 max-md:h-11" onClick={onNext} type="button" variant="outline">
                    {next === undefined ? (
                        t`Finish`
                    ) : (
                        <>
                            {/* A phone has no room for the title; it is read out all the same. */}
                            <span aria-hidden className="md:hidden">{t`Next one`}</span>
                            <span className="truncate max-md:sr-only">{t`Next: ${nextTitle}`}</span>
                        </>
                    )}
                    <Kbd aria-hidden className="max-md:hidden">
                        N
                    </Kbd>
                </Button>
            )}
        </nav>
    );
};

/** What stands in place of the list after the last one. */
export const QueueEnd = ({ onBack, skipped, waiting }: { onBack: () => void; skipped: number; waiting: number }) => {
    const { t } = useLingui();

    return (
        <section aria-labelledby={QUEUE_END_TITLE_ID} className="surface-raised space-y-2 rounded-xl p-5">
            <h2 className="text-base font-semibold outline-none" id={QUEUE_END_TITLE_ID} tabIndex={-1}>
                {t`That was the last one.`}
            </h2>
            {(waiting > 0 || skipped > 0) && (
                <p className="text-muted-foreground text-sm">
                    {waiting > 0 && <Plural one="# waits for others." other="# wait for others." value={waiting} />}{" "}
                    {skipped > 0 && t`Skipped ones come back tomorrow.`}
                </p>
            )}
            <Button className="max-md:h-11" onClick={onBack} size="lg" type="button">
                {t`Back to the list`}
            </Button>
        </section>
    );
};
