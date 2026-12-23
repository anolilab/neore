"use client";

/**
 * What the approval card of a `createAgent` call shows: everything that will be stored, from the saved call's own input, which the
 * backend stores byte for byte (`skills/agent-creation-input.ts`).
 */

import { useLingui } from "@lingui/react/macro";
import type { FC } from "react";

export interface CreateAgentInput {
    additionalTools?: string[];
    category?: string;
    description: string;
    instructions: string;
    name: string;
    slug: string;
    tags?: string[];
}

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === "string") : []);

/** The saved call's input as an agent, or `null` when it is not one (a card never guesses). */
export const readCreateAgentInput = (input: unknown): CreateAgentInput | null => {
    const value = (input ?? {}) as Partial<CreateAgentInput>;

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

const CreateAgentDetails: FC<{ agent: CreateAgentInput; isOwner: boolean }> = ({ agent, isOwner }) => {
    const { t } = useLingui();

    if (!isOwner) {
        return <p className="text-muted-foreground mt-2 text-sm">{t`A new agent is waiting for the chat owner to approve.`}</p>;
    }

    const tools = agent.additionalTools?.join(", ");
    const tags = agent.tags?.join(", ");

    return (
        <div className="mt-2 space-y-2 text-sm">
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
                <dt className="text-muted-foreground">{t`Name`}</dt>
                <dd className="break-words">{agent.name}</dd>
                <dt className="text-muted-foreground">{t`Slash command`}</dt>
                <dd className="font-mono break-all">/{agent.slug}</dd>
                <dt className="text-muted-foreground">{t`Description`}</dt>
                <dd className="break-words">{agent.description}</dd>
                {agent.category && (
                    <>
                        <dt className="text-muted-foreground">{t`Category`}</dt>
                        <dd className="break-words">{agent.category}</dd>
                    </>
                )}
                {tags && (
                    <>
                        <dt className="text-muted-foreground">{t`Tags`}</dt>
                        <dd className="break-words">{tags}</dd>
                    </>
                )}
                {tools && (
                    <>
                        <dt className="text-muted-foreground">{t`Extra tools`}</dt>
                        <dd className="break-words">{tools}</dd>
                    </>
                )}
            </dl>
            <p className="text-muted-foreground">{t`Instructions`}</p>
            {/* Focusable so a keyboard user can scroll the whole text before approving it. */}
            <pre
                aria-label={t`Instructions`}
                className="surface-well max-h-64 overflow-auto rounded-lg p-2 font-mono text-xs whitespace-pre-wrap"
                role="region"
                // eslint-disable-next-line jsx-a11y/no-noninteractive-tabindex -- a scrollable region needs keyboard focus
                tabIndex={0}
            >
                {agent.instructions}
            </pre>
            <p className="text-muted-foreground text-xs">{t`The agent is private to you and switched on. You can edit or delete it under Skills.`}</p>
        </div>
    );
};

export default CreateAgentDetails;
