"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { CircleNotchIcon } from "@phosphor-icons/react";
import type { FC } from "react";

/**
 * The button that asks the person's local model for a text, with what went wrong under it. Focusable while it works: a disabled button would drop the focus it
 * was pressed with. `problem` is empty when there is none.
 */
const LocalModelButton: FC<{ idleLabel: string; isDisabled: boolean; isPending: boolean; onAsk: () => void; problem: string }> = ({
    idleLabel,
    isDisabled,
    isPending,
    onAsk,
    problem,
}) => {
    const { t } = useLingui();

    return (
        <>
            <Button
                aria-disabled={isPending}
                disabled={isDisabled}
                onClick={() => {
                    if (!isPending) {
                        onAsk();
                    }
                }}
                size="sm"
                variant="outline"
            >
                {isPending && <CircleNotchIcon aria-hidden className="size-4 animate-spin" />}
                {isPending ? t`Your local model is writing…` : idleLabel}
            </Button>
            <p className="text-destructive w-full text-sm empty:hidden" role="alert">
                {problem}
            </p>
        </>
    );
};

export default LocalModelButton;
