"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { QuotesIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { useState } from "react";

import { requestComposerRestore } from "@/features/chat/core/utils/composer-restore";

/** Quotes a whole plan in the message box, for one that is not (or not yet) part of a message the selection menu could link to. */
const QuotePlanButton: FC<{ plan: string }> = ({ plan }) => {
    const { t } = useLingui();
    // The plan the composer took last: a plan that changed since is not quoted yet.
    const [quoted, setQuoted] = useState<string | undefined>(undefined);

    const quote = () => {
        // Cleared first, so an attempt that is refused does not keep saying an earlier one was taken.
        setQuoted(undefined);
        requestComposerRestore({
            append: true,
            files: [],
            onQuoted: (added) => {
                if (added) {
                    setQuoted(plan);
                }
            },
            quote: { messageId: "", text: plan },
            text: "",
        });
    };

    return (
        <span className="ms-auto flex shrink-0 items-center gap-2 select-none">
            <span className="text-muted-foreground text-xs" role="status">
                {quoted === plan ? t`Quoted in composer` : ""}
            </span>
            <Button className="gap-1.5 pointer-coarse:min-h-11" onClick={quote} size="sm" type="button" variant="ghost">
                <QuotesIcon aria-hidden="true" className="size-3" />
                {t`Quote plan`}
            </Button>
        </span>
    );
};

export default QuotePlanButton;
