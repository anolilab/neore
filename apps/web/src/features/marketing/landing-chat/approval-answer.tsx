import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import type { FC } from "react";
import { useState } from "react";

import type { ToolApprovalDecision } from "@/features/chat/thread/tool-approval-view";
import { ToolApprovalView } from "@/features/chat/thread/tool-approval-view";

import Answer from "./answer";
import focusSection from "./focus-section";

/** The names a mail server gives itself and its tool. */
const server = "Mail";
const tool = "send_email";

const ApprovalAnswer: FC = () => {
    const { t } = useLingui();
    const input = JSON.stringify(
        {
            to: "customers@harbour-bakery.example",
            subject: t`Our second bakery opens on 1 March`,
            body: t`Bring this email on the first day and get a free loaf.`,
        },
        null,
        2,
    );
    const [decision, setDecision] = useState<Exclude<ToolApprovalDecision, "always"> | null>(null);

    const consequence: Record<Exclude<ToolApprovalDecision, "always">, string> = {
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
                // As in the app: a tool that sends or pays is never allowed for good.
                canAlwaysAllow={false}
                // Open, where the app folds it: the reply promises that you see what it sends.
                details={<pre className="surface-well mt-4 rounded-lg p-4 font-mono text-sm wrap-anywhere whitespace-pre-wrap">{input}</pre>}
                disabled={decision !== null}
                heading={t`Allow "${tool}" from ${server}?`}
                input={input}
                isOwner
                onRespond={(answer) => {
                    if (answer !== "always") {
                        setDecision(answer);
                    }
                }}
                size="large"
                submitted={decision}
                tool={tool}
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
