import { useLingui } from "@lingui/react/macro";
import type { Id } from "@neore/backend/dataModel";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@neore/ui/components/collapsible";
import { formatDateTime, formatNumber } from "@neore/ui/utils/locale-format";
import { CaretDownIcon } from "@phosphor-icons/react";
import { skipToken, useQuery } from "@tanstack/react-query";
import type { FC } from "react";
import { useState } from "react";

import { useCRPC } from "@/lib/lunora/crpc";

/**
 * What this chat's coding agent is told of the person's account beside their messages: rule files, skills and their team notes, by name
 * and size, with what was left out and whether the agent has it. Read only when opened (the server reads the skills whole for it), and
 * again on every opening, so it is never a stale list.
 */
const HostGuidance: FC<{ threadId: string }> = ({ threadId }) => {
    const { i18n, t } = useLingui();
    const crpc = useCRPC();
    const [open, setOpen] = useState(false);
    const { data, isError, isFetching } = useQuery({
        ...crpc.acp.host_context.previewHostContext.queryOptions(open ? { threadId: threadId as Id<"threads"> } : skipToken, { live: false }),
        refetchOnMount: "always",
        staleTime: 0,
    });
    const kinds = { rule_file: t`Rule file`, rule_list: t`Rule file, name only`, skill: t`Skill`, team_note: t`Team note` } as const;
    const reasons = { pattern: t`left out: its file pattern looks like a secret`, size: t`left out: too large to send` } as const;
    const size = (bytes: number) => t`${formatNumber(Math.max(1, Math.round(bytes / 1024)), i18n.locale)} KB`;
    const deliveredAt =
        data?.deliveredAt === undefined ? undefined : formatDateTime(data.deliveredAt, i18n.locale, { dateStyle: "medium", timeStyle: "short" });

    const statement = (): string => {
        switch (data?.state) {
            case "current": {
                return deliveredAt === undefined ? t`The agent has this.` : t`The agent has this. Last sent ${deliveredAt}.`;
            }
            case "empty": {
                return t`Nothing to send: you have no enabled skills of your own, and no rule files or team notes of yours apply to this chat.`;
            }
            case "off": {
                return t`This computer does not share your skills and rule files with its agents. To change that, open the Neore app there, go to This computer, and turn on “Let Neore send my skills and project rules to coding agents on this computer”.`;
            }
            case "other_projects": {
                return t`This computer may only work on other projects, so its agent is told nothing here.`;
            }
            case "pending": {
                return deliveredAt === undefined
                    ? t`Goes to the agent with your next message.`
                    : t`Changed since it was last sent (${deliveredAt}). The agent gets the new version with your next message.`;
            }
            case "too_large": {
                return t`Your enabled skills are too large to send. Turn some off, and the rest go with your next message.`;
            }
            case "withdrawn": {
                return t`The agent was told that earlier skills and rules no longer apply. They are withdrawn, not removed from its memory, until its session ends.`;
            }
            default: {
                return "";
            }
        }
    };

    return (
        <Collapsible onOpenChange={setOpen} open={open}>
            <CollapsibleTrigger className="flex w-full items-center gap-1 text-start text-sm">
                {t`Skills, rules and notes`}
                <CaretDownIcon aria-hidden="true" className={open ? "size-3.5 shrink-0 rotate-180" : "size-3.5 shrink-0"} />
            </CollapsibleTrigger>
            <CollapsibleContent>
                <div aria-busy={isFetching} className="text-muted-foreground mt-1 space-y-1.5 text-xs">
                    <p role="status">
                        {isError && t`Could not load what the agent was told.`}
                        {!isError && data === undefined && t`Loading…`}
                        {!isError && data === null && t`Not available for this chat.`}
                        {!isError && statement()}
                    </p>
                    {!isError && data && data.entries.length + data.omitted.length > 0 && (
                        <ul className="space-y-1">
                            {data.entries.map((entry, index) => (
                                // Two entries may share a name; the list is redrawn whole, never reordered.

                                <li className="flex flex-wrap gap-x-1.5" key={`${entry.kind}:${entry.name}:${index}`}>
                                    <span className="text-foreground min-w-0 break-words">{entry.name}</span>
                                    <span>
                                        {kinds[entry.kind]} · {size(entry.bytes)}
                                    </span>
                                </li>
                            ))}
                            {data.omitted.map((entry, index) => (
                                <li className="flex flex-wrap gap-x-1.5" key={`omitted:${entry.kind}:${entry.name}:${index}`}>
                                    <span className="min-w-0 break-words line-through">{entry.name}</span>
                                    <span>
                                        {kinds[entry.kind]} · {size(entry.bytes)} · {reasons[entry.reason]}
                                    </span>
                                </li>
                            ))}
                        </ul>
                    )}
                </div>
            </CollapsibleContent>
        </Collapsible>
    );
};

export default HostGuidance;
