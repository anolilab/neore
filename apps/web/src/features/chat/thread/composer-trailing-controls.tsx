"use client";

import { useLingui } from "@lingui/react/macro";
import type { FC } from "react";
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
import type { ContextLevel } from "./composer-options-overflow";
import ComposerOptionsOverflow from "./composer-options-overflow";
import useResponseLanguage from "./use-response-language";

interface ComposerTrailingControlsProps {
    /** A reply is streaming: the pinned goal cannot change meanwhile. */
    disabled: boolean;
    isAnonymous: boolean;
    /** A phone folds the context meter into the menu too, where the row has room for the model, the mode and the goal at touch size. */
    isPhone: boolean;
    minimal: boolean;
    /** The text mode: a goal and a side question apply to text messages only. */
    textMode: boolean;
    /** The chat's id. Unset for a chat not yet created, which has no pin and no side question. */
    threadId: string | undefined;
}

/** How full the chat's context window is, read as the meter reads it. */
const useContextLevel = (): ContextLevel => {
    const { threadId } = useChatThread();
    const usage = useThreadUsage(threadId);
    const { contextWindow } = useModelInfo(threadId);
    const share = contextWindow ? (usage?.totalTokens ?? 0) / contextWindow : 0;

    if (share >= 1) {
        return "full";
    }

    if (share >= 0.9) {
        return "critical";
    }

    return share >= 0.7 ? "high" : "none";
};

/**
 * The end of the composer's settings row: the context meter, and one options button holding the pinned goal, a side question and
 * the response language. On a phone the meter sits in the menu as well, and the button carries its warning.
 */
const ComposerTrailingControls: FC<ComposerTrailingControlsProps> = ({ disabled, isAnonymous, isPhone, minimal, textMode, threadId }) => {
    const { i18n, t } = useLingui();
    const [open, setOpen] = useState(false);
    const { isLocal } = useGoalModelTarget();
    const contextLevel = useContextLevel();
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
            {!isPhone && <ComposerContextCount className="px-2" />}
            <ComposerOptionsOverflow
                contextLevel={isPhone ? contextLevel : "none"}
                items={[
                    pinThreadId !== undefined && <PinnedGoal disabled={disabled} key="pin" threadId={pinThreadId} />,
                    showAside && (
                        <ComposerAskAside
                            key="aside"
                            onOpened={() => {
                                setOpen(false);
                            }}
                        />
                    ),
                    isPhone && <ComposerContextCount className="px-2" key="meter" />,
                    <ComposerLanguageSelector key="language" />,
                ]}
                languageName={languageName}
                onOpenChange={setOpen}
                open={open}
                pinnedGoal={pinThreadId !== undefined && pinned}
            />
        </>
    );
};

export default ComposerTrailingControls;
