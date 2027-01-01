"use client";

import { useLingui } from "@lingui/react/macro";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@neore/ui/components/collapsible";
import { CaretRightIcon } from "@phosphor-icons/react";
import type { FC } from "react";

import { formatLimitTime } from "@/features/settings/lib/limit-time";
import type { NativeAgentWindowUse } from "@/lib/native/agent-usage-window";

import { useAmount } from "../hooks/use-amount";
import { agentModelInfo } from "../lib/agent-usage";
import { formatMoney, formatMoneyRoughly, formatTokensShort } from "../lib/format";

interface AgentWindowUseProps {
    /** It stands under the limit whose window it is, so the line need not say which one. */
    isUnderLimit: boolean;
    now: number;
    use: NativeAgentWindowUse;
}

const ModelUse: FC<{ agent: NativeAgentWindowUse["agent"]; used: NativeAgentWindowUse["models"][number] }> = ({ agent, used }) => {
    const { t } = useLingui();
    const amountOf = useAmount();
    const tokens = amountOf(used.tokens, "tokens");

    return (
        <li className="col-span-full grid grid-cols-subgrid">
            <span className="wrap-anywhere">{agentModelInfo(`${agent} ${used.model}`, { other: t`Other models`, unknown: t`Unknown model` }).name}</span>
            <span className="text-end">{t`${tokens} tokens`}</span>
            <span className="text-end">{amountOf(used.costMicrodollars ?? 0, "cost", used.costMicrodollars === undefined)}</span>
        </li>
    );
};

/** What an agent used on this computer in the five hours that go on, in one quiet line that opens to the models. */
const AgentWindowUse: FC<AgentWindowUseProps> = ({ isUnderLimit, now, use }) => {
    const { i18n, t } = useLingui();
    const locale = i18n.locale || "en";
    const { models } = use;
    const costs = models.map((model) => model.costMicrodollars).filter((cost) => cost !== undefined);
    const total = costs.reduce((sum, cost) => sum + cost, 0);
    const tokens = formatTokensShort(
        models.reduce((sum, model) => sum + model.tokens, 0),
        locale,
    );
    const from = formatLimitTime(use.from, now, locale);
    const to = formatLimitTime(use.to, now, locale);

    const line = (): string => {
        if (total === 0 && costs.length < models.length) {
            return isUnderLimit
                ? t`On this computer, in this window: ${tokens} tokens, price unknown`
                : t`On this computer, since about ${from}, until about ${to}: ${tokens} tokens, price unknown`;
        }

        if (costs.length < models.length) {
            const floor = formatMoney(total, locale);

            return isUnderLimit
                ? t`On this computer, in this window: ${tokens} tokens, at least ${floor} at list prices`
                : t`On this computer, since about ${from}, until about ${to}: ${tokens} tokens, at least ${floor} at list prices`;
        }

        const cost = formatMoneyRoughly(total, locale);

        return isUnderLimit
            ? t`On this computer, in this window: ${tokens} tokens, about ${cost} at list prices`
            : t`On this computer, since about ${from}, until about ${to}: ${tokens} tokens, about ${cost} at list prices`;
    };

    return (
        <Collapsible className="text-muted-foreground text-xs tabular-nums">
            <CollapsibleTrigger className="hover:text-foreground focus-visible:ring-ring group flex items-start gap-1 rounded-sm py-1 text-start transition-colors outline-none focus-visible:ring-2">
                <CaretRightIcon
                    aria-hidden="true"
                    className="mt-0.5 size-3 shrink-0 transition-transform group-data-[panel-open]:rotate-90 motion-reduce:transition-none rtl:not-group-data-[panel-open]:rotate-180"
                />
                {line()}
            </CollapsibleTrigger>
            <CollapsibleContent>
                <ul className="grid max-w-md grid-cols-[minmax(0,1fr)_auto_auto] gap-x-3 gap-y-1 ps-4 pt-1">
                    {models.map((used) => (
                        <ModelUse agent={use.agent} key={used.model} used={used} />
                    ))}
                </ul>
            </CollapsibleContent>
            {use.isPartial && <p className="ps-4">{t`Some of the logs could not be read, so it may be more.`}</p>}
        </Collapsible>
    );
};

export default AgentWindowUse;
