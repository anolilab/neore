import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import type { FC } from "react";
import { useState } from "react";

import type { ToolApprovalDecision } from "@/features/chat/thread/tool-approval-view";
import { ToolApprovalView } from "@/features/chat/thread/tool-approval-view";

import Answer from "./answer";
import { focusSection } from "./use-jump";

const TOOL = "searchDocs";
const INPUT = JSON.stringify({ query: "billing webhook retries" }, null, 2);

const ApprovalAnswer: FC = () => {
    const { t } = useLingui();
    const [decision, setDecision] = useState<ToolApprovalDecision | null>(null);

    const consequence: Record<ToolApprovalDecision, string> = {
        always: t`It will not ask about this tool again. You can change that in the settings.`,
        approve: t`It runs this once. Next time, it asks again.`,
        deny: t`The tool does not run. The agent is told, and goes on without it.`,
        hour: t`It may use this tool for an hour. Then it asks again.`,
        today: t`It may use this tool until the end of the day. Then it asks again.`,
    };

    return (
        <Answer
            id="approval"
            question={t`Will it do things without asking me?`}
            reply={<p>{t`Set a tool to Ask, and the agent stops there. You see exactly what it will send, then you decide. Try it.`}</p>}
            split
        >
            <ToolApprovalView
                canAllowForAPeriod
                // Open, where the app folds it: the reply promises that you see what it sends.
                details={<pre className="surface-well mt-3 rounded-lg p-3 font-mono text-xs whitespace-pre-wrap">{INPUT}</pre>}
                disabled={decision !== null}
                heading={t`Allow "${TOOL}"?`}
                input={INPUT}
                isOwner
                onRespond={setDecision}
                submitted={decision}
                tool={TOOL}
            />
            {decision !== null && (
                <div className="flex flex-wrap items-center justify-between gap-4">
                    <p className="max-w-[44ch]">{consequence[decision]}</p>
                    <Button
                        autoFocus
                        onClick={() => {
                            setDecision(null);
                            // This button goes away with the click.
                            focusSection("approval");
                        }}
                        size="xl"
                        variant="outline"
                    >
                        {t`Ask me again`}
                    </Button>
                </div>
            )}
        </Answer>
    );
};

export default ApprovalAnswer;
