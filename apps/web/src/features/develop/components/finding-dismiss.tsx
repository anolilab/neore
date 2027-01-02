"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Input } from "@neore/ui/components/input";
import { RadioGroup, RadioGroupItem } from "@neore/ui/components/radio-group";
import { useEffect, useId, useRef, useState } from "react";

import type { DismissReason } from "../lib/findings";
import { TOUCH } from "../lib/touch";

/** The three reasons, in words for the form and for the shelf, and the reply that is posted on a thread. */
export const useDismissWords = () => {
    const { t } = useLingui();
    const reasons: Record<DismissReason, string> = {
        accepted: t`Known, and we accept it`,
        later: t`Later, in another change`,
        not_a_problem: t`It is not a problem here`,
    };
    const replies: Record<DismissReason, string> = {
        accepted: t`This is known, and we accept it.`,
        later: t`This will be done later, in another change.`,
        not_a_problem: t`This is not a problem here.`,
    };

    return {
        reasons,
        /** What is posted on the host: the reason in plain words, and the person's note under it. */
        replyFor: (reason: DismissReason, note: string): string => (note.trim() === "" ? replies[reason] : `${replies[reason]}\n\n${note.trim()}`),
    };
};

const REASONS: ReadonlyArray<DismissReason> = ["not_a_problem", "accepted", "later"];

/**
 * Asks why a finding is not to be fixed here. For a thread on the host it shows the reply that will be posted before anything is sent; for a
 * finding of Neore's it says that only the person sees the dismissal.
 */
const DismissForm = ({
    hostLabel,
    isInReview,
    kind,
    onCancel,
    onSubmit,
    pending,
}: {
    hostLabel: string;
    /** The finding sits in the person's review draft: dismissing it takes it out. */
    isInReview: boolean;
    kind: "finding" | "thread";
    onCancel: () => void;
    onSubmit: (reason: DismissReason, note: string) => void;
    pending: boolean;
}) => {
    const { t } = useLingui();
    const words = useDismissWords();
    const noteId = useId();
    const legendId = useId();
    const form = useRef<HTMLFieldSetElement>(null);
    const [reason, setReason] = useState<DismissReason>("not_a_problem");
    const [note, setNote] = useState("");

    // The button that opened this form is gone: the first reason takes the focus.
    useEffect(() => {
        form.current?.querySelector<HTMLElement>('[role="radio"]')?.focus();
    }, []);

    return (
        <fieldset className="surface-raised space-y-3 rounded-xl p-4" data-dismiss-form="" ref={form}>
            <legend className="text-sm font-medium" id={legendId}>
                {t`Why is this not to be fixed here?`}
            </legend>
            <RadioGroup aria-labelledby={legendId} onValueChange={(value) => setReason(value as DismissReason)} value={reason}>
                {REASONS.map((candidate) => (
                    // eslint-disable-next-line jsx-a11y/label-has-associated-control -- the radio is a Base UI control inside its label
                    <label className={`flex items-center gap-2 text-sm ${TOUCH}`} key={candidate}>
                        <RadioGroupItem value={candidate} />
                        {words.reasons[candidate]}
                    </label>
                ))}
            </RadioGroup>
            <div className="space-y-1">
                <label className="text-sm" htmlFor={noteId}>
                    {kind === "thread" ? t`Note for the others (optional)` : t`Note for yourself (optional)`}
                </label>
                <Input className={TOUCH} id={noteId} maxLength={500} onChange={(event) => setNote(event.target.value)} value={note} />
            </div>
            {kind === "thread" ? (
                <div className="space-y-1 text-sm">
                    <p className="text-muted-foreground">{t`Your reason is posted as a reply and the thread is closed.`}</p>
                    <p className="text-muted-foreground text-xs">{t`This reply will be posted on ${hostLabel}:`}</p>
                    <blockquote className="border-border/60 border-s-2 ps-3 text-sm whitespace-pre-wrap">{words.replyFor(reason, note)}</blockquote>
                </div>
            ) : (
                <p className="text-muted-foreground text-sm">
                    {isInReview ? t`Only you see this. Its comment is taken out of your review.` : t`Only you see this.`}
                </p>
            )}
            <div className="flex flex-wrap gap-2">
                <Button className={TOUCH} disabled={pending} focusableWhenDisabled onClick={() => onSubmit(reason, note)} type="button">
                    {t`Dismiss it`}
                </Button>
                <Button className={TOUCH} onClick={onCancel} type="button" variant="ghost">
                    {t`Keep it open`}
                </Button>
            </div>
        </fieldset>
    );
};

export default DismissForm;
