"use client";

import { useLingui } from "@lingui/react/macro";
import type { ReturnOf } from "@lunora/react";
import type { api } from "@neore/backend/api";
import type { FC } from "react";

/** One shape for the run of a task and the delivery of a webhook. */
export type ComputerRun = NonNullable<ReturnOf<typeof api.tasks.functions.getTaskBoard>["tasks"][number]["computerRun"]>;

/** Where the run under way stands on its computer. */
const ComputerRunState: FC<{ deviceName: string; run: ComputerRun }> = ({ deviceName, run }) => {
    const { i18n, t } = useLingui();

    if (run.state === "running") {
        return t`At work on ${deviceName}`;
    }

    const until = i18n.date(new Date(run.until), { timeStyle: "short" });

    if (run.state === "waiting_for_person") {
        return (
            <span className="text-warning-foreground font-medium">
                {run.answerIn === "chat"
                    ? t`Has a question for you. Answer it in its chat or in the Neore window on ${deviceName}, until ${until}`
                    : t`Waits for your answer in the Neore window on ${deviceName}, until ${until}`}
            </span>
        );
    }

    return run.reason === "computer_offline"
        ? t`Waits until ${until} for ${deviceName} to come online`
        : t`Waits until ${until} for the other runs on ${deviceName}`;
};

export default ComputerRunState;
