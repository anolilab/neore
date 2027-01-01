"use client";

import { useLingui } from "@lingui/react/macro";
import type { ReturnOf } from "@lunora/react";
import type { api } from "@neore/backend/api";
import { Button } from "@neore/ui/components/button";
import { Checkbox } from "@neore/ui/components/checkbox";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@neore/ui/components/collapsible";
import { CaretDownIcon } from "@phosphor-icons/react";
import type { FC } from "react";
import { useId } from "react";

import type { FanOutModel } from "./fan-out-store";

type AgentModels = ReturnOf<typeof api.acp.fan_out.listAgentModels>[number];

interface FanOutModelsProps {
    agentLabel: string;
    /** The ids of the models chosen for this agent. */
    chosen: ReadonlyArray<string>;
    /** No further agent or model can be chosen. */
    isFull: boolean;
    list: AgentModels;
    onToggle: (model: FanOutModel, isChosen: boolean) => void;
}

/** The models one agent can be started on, by the list it gave itself on that computer; without one, why there is none. */
const FanOutModels: FC<FanOutModelsProps> = ({ agentLabel, chosen, isFull, list: { models, optionId, reason, reportedAt }, onToggle }) => {
    const { i18n, t } = useLingui();
    const id = useId();

    if (optionId === undefined || reportedAt === undefined || models.length === 0) {
        const reasons = {
            never_ran: t`No models to choose from yet: ${agentLabel} has not run on that computer. Start it there once.`,
            no_choice: t`${agentLabel} offers no models to choose from.`,
            outdated: t`To choose a model for ${agentLabel}, update the Neore app on that computer.`,
        };

        return <p className="text-muted-foreground ps-6 text-xs">{reasons[reason ?? "no_choice"]}</p>;
    }

    const date = i18n.date(new Date(reportedAt), { dateStyle: "medium" });

    return (
        <Collapsible className="ps-6" defaultOpen={chosen.length > 0}>
            <CollapsibleTrigger render={<Button className="group -ms-2 pointer-coarse:min-h-11" size="sm" variant="ghost" />}>
                {t`Choose models of ${agentLabel}`}
                <CaretDownIcon aria-hidden="true" className="size-3 group-data-[panel-open]:rotate-180" />
            </CollapsibleTrigger>
            <CollapsibleContent>
                <p className="text-muted-foreground text-xs">
                    {t`As ${agentLabel} reported them on ${date}. The list may be old: on a model that is gone it does not start, and its chat says so.`}
                </p>
                <div aria-label={t`Models of ${agentLabel}`} className="-ms-1 mt-1 max-h-48 overflow-y-auto ps-1" role="group">
                    {models.map(({ name, value }, index) => {
                        const isChosen = chosen.includes(value);

                        return (
                            <label className="flex min-h-9 items-center gap-2 pointer-coarse:min-h-11" htmlFor={`${id}-${String(index)}`} key={value}>
                                <Checkbox
                                    checked={isChosen}
                                    disabled={!isChosen && isFull}
                                    id={`${id}-${String(index)}`}
                                    onCheckedChange={(checked) => onToggle({ name, optionId, valueId: value }, checked)}
                                />
                                <span className="min-w-0 break-words">{name}</span>
                            </label>
                        );
                    })}
                </div>
            </CollapsibleContent>
        </Collapsible>
    );
};

export default FanOutModels;
