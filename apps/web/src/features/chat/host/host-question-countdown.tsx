"use client";

/** How long a coding agent's form question still waits. */

import { useLingui } from "@lingui/react/macro";
import { waitOf } from "@neore/backend/acp/question-limits";
import cn from "@neore/ui/utils/cn";
import type { FC } from "react";
import { useEffect, useState } from "react";

/** `until` is on this device's clock. The time is for the eye; a screen reader is told only when a step is crossed. */
const HostQuestionCountdown: FC<{ until: number }> = ({ until }) => {
    const { t } = useLingui();
    const [now, setNow] = useState(() => Date.now());

    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 1000);

        return () => clearInterval(timer);
    }, []);

    const { step, time } = waitOf(until - now);
    const spoken = {
        last_minute: t`Less than a minute left to answer.`,
        over: t`The time to answer is up. You can still send, but the agent may have moved on.`,
        plenty: t`More than 5 minutes left to answer.`,
        soon: t`Less than 5 minutes left to answer.`,
    }[step];

    if (step === "over") {
        return (
            <p className="mt-1 text-xs font-medium text-amber-700 dark:text-amber-300" role="status">
                {spoken}
            </p>
        );
    }

    return (
        <>
            <p
                aria-hidden="true"
                className={cn("mt-1 text-xs tabular-nums", step === "plenty" ? "text-muted-foreground" : "text-amber-700 dark:text-amber-300 font-medium")}
            >
                {step === "plenty" ? t`Expires in ${time}` : t`Answer soon: expires in ${time}`}
            </p>
            <p className="sr-only" role="status">
                {spoken}
            </p>
        </>
    );
};

export default HostQuestionCountdown;
