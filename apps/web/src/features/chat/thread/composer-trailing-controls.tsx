"use client";

import { useLingui } from "@lingui/react/macro";
import type { FC, ReactNode } from "react";
import { useMemo, useState } from "react";

import ComposerAskAside from "@/features/chat/aside/composer-ask-aside";
import { useChatThread } from "@/features/chat/core/context/chat-context";
import useModelInfo from "@/features/chat/core/hooks/use-model-info";
import useThreadUsage from "@/features/chat/core/hooks/use-thread-usage";
import { createLanguageList } from "@/features/chat/core/utils/language-utilities";
import { useGoalModelTarget } from "@/features/chat/goal/composer-goal";
import PinnedGoal from "@/features/chat/goal/pinned-goal";
import usePinnedGoalShown from "@/features/chat/goal/use-pinned-goal-shown";

import ComposerContextCount from "./composer-context-count";
import ComposerLanguageSelector from "./composer-language-selector";
import { ComposerMenuRow } from "./composer-menu";
import type { ContextLevel } from "./composer-options-overflow";
import ComposerOptionsOverflow from "./composer-options-overflow";
import useResponseLanguage from "./use-response-language";

const NO_ROWS: ReactNode[] = [];

interface ComposerTrailingControlsProps {
    /** A reply is streaming: the pinned goal cannot change meanwhile. */
    disabled: boolean;
    /** More rows for the menu, before its own: Auto, the finer settings of a media mode, what a new chat can do. */
    extra?: ReactNode[];
    isAnonymous: boolean;
    minimal: boolean;
    /** Says which of `extra` is not at its default, see `ComposerOptionsOverflow`. */
    note?: string;
    /** The text mode: a goal and a side question apply to text messages only. */
    textMode: boolean;
    /** The chat's id. Unset for a chat not yet created, which has no pin and no side question. */
    threadId: string | undefined;
}

/** How full the chat's context window is, read as the meter reads it. */
const useContextLevel = (): { hasMeter: boolean; level: ContextLevel } => {
    const { threadId } = useChatThread();
    const usage = useThreadUsage(threadId);
    const { contextWindow } = useModelInfo(threadId);
    const share = contextWindow ? (usage?.totalTokens ?? 0) / contextWindow : 0;

    const hasMeter = Boolean(contextWindow);

    if (share >= 1) {
        return { hasMeter, level: "full" };
    }

    if (share >= 0.9) {
        return { hasMeter, level: "critical" };
    }

    return { hasMeter, level: share >= 0.7 ? "high" : "none" };
};

/**
 * The end of the composer's settings row: one button that holds everything used now and then.
 */
const ComposerTrailingControls: FC<ComposerTrailingControlsProps> = ({ disabled, extra = NO_ROWS, isAnonymous, minimal, note, textMode, threadId }) => {
    const { i18n, t } = useLingui();
    const [open, setOpen] = useState(false);
    const { isLocal } = useGoalModelTarget();
    const { hasMeter, level: contextLevel } = useContextLevel();
    const pinned = usePinnedGoalShown();
    const { defaultLanguage, language } = useResponseLanguage();
    // A goal needs an account and a text message in a chat that exists, and never reaches a model that runs in the browser.
    const pinThreadId = textMode && !isAnonymous && !isLocal ? threadId : undefined;
    const showAside = textMode && threadId !== undefined && !minimal;
    // Every chat has a language: only one other than the person's own default is worth marking.
    const languageName = useMemo(
        () =>
            defaultLanguage === undefined || language === defaultLanguage
                ? undefined
                : (createLanguageList(i18n, t).find((item) => item.value === language)?.label ?? language),
        [defaultLanguage, i18n, language, t],
    );

    return (
        <>
            <ComposerOptionsOverflow
                contextLevel={textMode ? contextLevel : "none"}
                items={[
                    ...extra,
                    pinThreadId !== undefined && <PinnedGoal disabled={disabled} key="pin" threadId={pinThreadId} />,
                    showAside && (
                        <ComposerAskAside
                            key="aside"
                            onOpened={() => {
                                setOpen(false);
                            }}
                        />
                    ),
                    textMode && hasMeter && (
                        <ComposerMenuRow key="meter" label={t`Context`}>
                            <ComposerContextCount className="px-2" />
                        </ComposerMenuRow>
                    ),
                    <ComposerMenuRow key="language" label={t`Answers in`}>
                        <ComposerLanguageSelector />
                    </ComposerMenuRow>,
                ]}
                languageName={languageName}
                note={note}
                onOpenChange={setOpen}
                open={open}
                pinnedGoal={pinThreadId !== undefined && pinned}
            />
        </>
    );
};

export default ComposerTrailingControls;
