"use client";

import { useLingui } from "@lingui/react/macro";
import { MAX_OTHERS_RUNS_A_DAY, RUN_WAIT_MINUTES } from "@neore/backend/acp/run-facts";
import type { FC } from "react";

import ComputerPlaceFields from "@/features/devices/components/computer-place-fields";
import type { ComputerPlaces } from "@/features/devices/hooks/use-computer-places";
import type { ComputerChoice } from "@/features/devices/lib/computer-places";

/** Which agent on the person's computer works on each delivery of a webhook, and what to know before one is chosen. */
const TriggerComputerFields: FC<{ listed: ComputerPlaces; onChange: (choice: ComputerChoice) => void; value: ComputerChoice | undefined }> = ({
    listed,
    onChange,
    value,
}) => {
    const { t } = useLingui();

    return (
        <div className="border-border/50 space-y-3 py-3 not-first:border-t">
            <ComputerPlaceFields isInSettings listed={listed} onChange={onChange} value={value} />
            <ul className="text-muted-foreground list-disc space-y-1 pl-4 text-xs">
                <li>
                    {t`Whoever can send to this webhook writes part of what the agent reads, and can try to make it do something else. So no rule you ticked answers in such a run: what it asks for waits for you in the Neore window on that computer.`}
                </li>
                <li>{t`Some commands run without a question. Claude Code runs some that only read. Codex runs any that changes nothing and needs no network, which can read whatever your account can read, and it works without web search in such a run. A Codex “allow” rule runs its command with no sandbox at all.`}</li>
                <li>{t`What the agent's own settings on that computer allow, it does without asking, and Neore cannot see those rules.`}</li>
                <li>
                    {t`Each delivery starts a new chat in its own copy of the project (a git worktree), one at a time and at most ${MAX_OTHERS_RUNS_A_DAY} within 24 hours. While the computer is off or busy, a delivery waits ${RUN_WAIT_MINUTES} minutes and is skipped then.`}
                </li>
                <li>
                    {t`Only you can set up, change or switch on such a trigger, signed in to the Neore app. Switching it off or replacing its secret ends what waits.`}
                </li>
            </ul>
        </div>
    );
};

export default TriggerComputerFields;
