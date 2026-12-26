"use client";

/**
 * What the approval card of a `createAgent` call shows: everything that will be stored, from the saved call's own input, which the
 * backend stores byte for byte (`skills/agent-creation-input.ts`).
 */

import { useLingui } from "@lingui/react/macro";
import type { AgentInput } from "@neore/backend/agent-creation-input";
import { Button } from "@neore/ui/components/button";
import type { FC } from "react";

import { UNSEEN_BLOCK, UnseenText } from "../host/unseen-text";

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : []);

/** The saved call's input as an agent, or `null` when it is not one (a card never guesses). */
export const readCreateAgentInput = (input: unknown): AgentInput | null => {
    const value = (input ?? {}) as Partial<AgentInput>;

    if (typeof value.name !== "string" || typeof value.slug !== "string" || typeof value.description !== "string" || typeof value.instructions !== "string") {
        return null;
    }

    return {
        additionalTools: strings(value.additionalTools),
        ...(typeof value.category === "string" && { category: value.category }),
        description: value.description,
        instructions: value.instructions,
        name: value.name,
        slug: value.slug,
        tags: strings(value.tags),
    };
};

/** An extra tool as the card names it. `mayRunUnasked`: the person's setting, its default or a timed allow lets it run unasked. */
interface AgentTool {
    label: string;
    mayRunUnasked: boolean;
    name: string;
}

interface CreateAgentDetailsProps {
    agent: AgentInput;
    isOwner: boolean;
    /** Set when the extra tools' details failed to load: asks again. */
    onRetry: (() => void) | undefined;
    tools: AgentTool[];
}

const CreateAgentDetails: FC<CreateAgentDetailsProps> = ({ agent, isOwner, onRetry, tools }) => {
    const { t } = useLingui();

    if (!isOwner) {
        return <p className="text-muted-foreground mt-2 text-sm">{t`A new agent is waiting for the chat owner to approve.`}</p>;
    }

    const tags = agent.tags?.join(", ");

    return (
        <div className="mt-2 space-y-2 text-sm">
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
                <dt className="text-muted-foreground">{t`Name`}</dt>
                <dd className="break-words">
                    <UnseenText kind="prose" text={agent.name} />
                </dd>
                <dt className="text-muted-foreground">{t`Slash command`}</dt>
                <dd className="font-mono break-all">
                    <UnseenText text={`/${agent.slug}`} />
                </dd>
                <dt className="text-muted-foreground">{t`Description`}</dt>
                <dd className="break-words">
                    <UnseenText kind="prose" text={agent.description} />
                </dd>
                {agent.category && (
                    <>
                        <dt className="text-muted-foreground">{t`Category`}</dt>
                        <dd className="break-words">
                            <UnseenText kind="prose" text={agent.category} />
                        </dd>
                    </>
                )}
                {tags && (
                    <>
                        <dt className="text-muted-foreground">{t`Tags`}</dt>
                        <dd className="break-words">
                            <UnseenText kind="prose" text={tags} />
                        </dd>
                    </>
                )}
                {tools.length > 0 && (
                    <>
                        <dt className="text-muted-foreground">{t`Extra tools`}</dt>
                        <dd>
                            <ul className="space-y-1">
                                {tools.map((tool) => (
                                    <li className="break-words" key={tool.name}>
                                        <UnseenText kind="prose" text={tool.label} />
                                        {tool.mayRunUnasked && <span className="text-attention block text-xs font-medium">{t`May run without asking`}</span>}
                                    </li>
                                ))}
                            </ul>
                        </dd>
                    </>
                )}
            </dl>
            {onRetry && (
                <div className="flex flex-wrap items-center gap-2" role="alert">
                    <span className="text-destructive">{t`The details of the extra tools could not be loaded.`}</span>
                    <Button onClick={onRetry} size="sm" type="button" variant="outline">
                        {t`Try again`}
                    </Button>
                </div>
            )}
            {tools.length > 0 && (
                <p className="text-muted-foreground text-xs">{t`Whether a tool asks first also depends on your settings and the chat's mode when the agent runs.`}</p>
            )}
            <p className="text-muted-foreground">{t`Instructions`}</p>
            {/* Focusable so a keyboard user can scroll the whole text before approving it. */}
            <pre
                aria-label={t`Instructions`}
                className={`surface-well max-h-64 overflow-auto rounded-lg p-2 font-mono text-xs whitespace-pre-wrap ${UNSEEN_BLOCK.className}`}
                dir={UNSEEN_BLOCK.dir}
                role="region"
                // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrollable region needs keyboard focus
                tabIndex={0}
            >
                <UnseenText kind="prose" text={agent.instructions} />
            </pre>
            <p className="text-muted-foreground text-xs">{t`The agent is private to you and starts switched off. Turn it on under Skills to use it; you can edit or delete it there too.`}</p>
        </div>
    );
};

export default CreateAgentDetails;
