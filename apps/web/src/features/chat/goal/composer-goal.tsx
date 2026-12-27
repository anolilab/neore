"use client";

import { useLingui } from "@lingui/react/macro";
import { isCustomModelId } from "@neore/ai/models";
import { Button } from "@neore/ui/components/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@neore/ui/components/tooltip";
import { RepeatIcon } from "@phosphor-icons/react";
import { skipToken, useQuery } from "@tanstack/react-query";
import { clsx } from "clsx";
import type { FC } from "react";
import { useEffect } from "react";

import useCurrentModel from "@/features/chat/core/hooks/use-current-model";
import { COMPOSER_MENU_VALUE, ComposerMenuRow } from "@/features/chat/thread/composer-menu";
import { COMPOSER_STRIP_ON } from "@/features/chat/thread/composer-strip-select";
import { findLocalModelTarget } from "@/features/settings/lib/custom-models";
import { useCRPC } from "@/lib/lunora/crpc";

import { GOAL_ROUND_CHOICES, useGoalComposer } from "./goal-store";

interface ComposerGoalProps {
    disabled?: boolean;
}

/**
 * Whether the model runs in the browser: a local model never reaches the goal loop, so neither the goal control nor the pin is offered
 * there. A custom model counts as hosted until its provider list says otherwise, so the pin's read (which also feeds the goal
 * indicator) is not held back by that list. The composer's options menu reads it to leave the pin control out.
 */
export const useGoalModelTarget = (): { isLocal: boolean } => {
    const crpc = useCRPC();
    const currentModel: string = useCurrentModel();
    const { data: providers } = useQuery(crpc.chat.custom_providers.listCustomProviders.queryOptions(isCustomModelId(currentModel) ? {} : skipToken));

    return { isLocal: findLocalModelTarget(providers, currentModel) !== undefined };
};

/**
 * Makes the next message a goal. The agent keeps working, and after each turn a short review decides whether the goal is met;
 * if not, the review's reason is the next instruction. It stops when the goal is met or after the chosen number of review rounds.
 * The chat's pinned goal is a separate control, in the composer's options menu.
 */
const ComposerGoal: FC<ComposerGoalProps> = ({ disabled }) => {
    const { t } = useLingui();
    const { isLocal: isLocalModel } = useGoalModelTarget();
    const enabled = useGoalComposer((state) => state.enabled);
    const setEnabled = useGoalComposer((state) => state.setEnabled);

    // A goal armed before switching to a local model must not wait for the next gateway send.
    useEffect(() => {
        if (isLocalModel) {
            setEnabled(false);
        }
    }, [isLocalModel, setEnabled]);

    if (isLocalModel) {
        return null;
    }

    return (
        <Tooltip>
            <TooltipTrigger
                render={
                    <Button
                        aria-pressed={enabled}
                        className={clsx(
                            "bg-transparent hover:bg-surface-row-hover dark:hover:bg-surface-row-hover rounded-lg text-muted-foreground hover:text-foreground h-7 gap-1 px-2",
                            enabled && COMPOSER_STRIP_ON,
                        )}
                        disabled={disabled}
                        onClick={() => setEnabled(!enabled)}
                        variant="ghost"
                    >
                        <RepeatIcon aria-hidden="true" className="size-3 shrink-0" />
                        <span className={clsx(!enabled && "@max-[40rem]/strip:sr-only")}>{t`Until done`}</span>
                    </Button>
                }
            />
            <TooltipContent side="top" sideOffset={8}>
                <p>{t`Run until done`}</p>
                <p className="text-muted-foreground text-xs">{t`Your next message is a goal. The agent keeps working until a review confirms it is met.`}</p>
            </TooltipContent>
        </Tooltip>
    );
};

/** How often a goal is reviewed at most: a row of the More menu, while a goal is on. */
export const ComposerGoalRounds: FC<ComposerGoalProps> = ({ disabled }) => {
    const { t } = useLingui();
    const enabled = useGoalComposer((state) => state.enabled);
    const maxRounds = useGoalComposer((state) => state.maxRounds);
    const setMaxRounds = useGoalComposer((state) => state.setMaxRounds);

    if (!enabled) {
        return null;
    }

    const cycleRounds = () => {
        const index = GOAL_ROUND_CHOICES.indexOf(maxRounds as (typeof GOAL_ROUND_CHOICES)[number]);

        setMaxRounds(GOAL_ROUND_CHOICES[(index + 1) % GOAL_ROUND_CHOICES.length]!);
    };

    return (
        <ComposerMenuRow label={t`Until done, at most`}>
            <button
                aria-label={t`Until done, at most ${maxRounds} rounds`}
                className={COMPOSER_MENU_VALUE}
                disabled={disabled}
                onClick={cycleRounds}
                type="button"
            >
                {t`${maxRounds} rounds`}
            </button>
        </ComposerMenuRow>
    );
};

export default ComposerGoal;
