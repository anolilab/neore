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
import ComposerOptionsOverflow from "./composer-options-overflow";
import useResponseLanguage from "./use-response-language";

const NO_ROWS: ReactNode[] = [];

/**
 * Where the meter stands in the tray. It asks the row for the ring alone, so it pushes no control onto a second line, and grows
 * into room the row has left over; the numbers show once it has grown wide enough. `data-tray-meter` also lets the model's name
 * be cut shorter before anything wraps (`ComposerModelSelector`).
 */
const TRAY_METER_SLOT = "@container/meter flex max-w-32 min-w-8 grow-[99] basis-8 justify-end";

/**
 * The meter in the tray: a control like the ones beside it. A narrow tray also hides its numbers by the meter's own rule. On a
 * phone the ring keeps its own 32px width instead of the tray's 44px: it only shows a figure, and the row has little to spare.
 */
const TRAY_METER =
    "hover:bg-surface-row-hover focus-visible:ring-ring h-7 shrink-0 justify-center rounded-full px-2 font-medium focus-visible:ring-2 focus-visible:outline-hidden max-sm:min-w-8! [&>span]:@max-[7.5rem]/meter:hidden";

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

/** Whether the chat has a meter (a known context window), and whether it is filling up: the meter's own first threshold, 70%. */
const useContextState = (): { hasMeter: boolean; isFilling: boolean } => {
    const { threadId } = useChatThread();
    const usage = useThreadUsage(threadId);
    const { contextWindow } = useModelInfo(threadId);
    const share = contextWindow ? (usage?.totalTokens ?? 0) / contextWindow : 0;

    return { hasMeter: Boolean(contextWindow), isFilling: share >= 0.7 };
};

/**
 * The end of the composer's settings row: one button that holds everything used now and then. The context meter is in it, and
 * once the context is filling up it stands beside the button as well.
 */
const ComposerTrailingControls: FC<ComposerTrailingControlsProps> = ({ disabled, extra = NO_ROWS, isAnonymous, minimal, note, textMode, threadId }) => {
    const { i18n, t } = useLingui();
    const [open, setOpen] = useState(false);
    const { isLocal } = useGoalModelTarget();
    const { hasMeter, isFilling } = useContextState();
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
                : (createLanguageList(i18n).find((item) => item.value === language)?.label ?? language),
        [defaultLanguage, i18n, language],
    );

    return (
        <>
            {textMode && isFilling && (
                <div className={TRAY_METER_SLOT} data-tray-meter>
                    <ComposerContextCount className={TRAY_METER} />
                </div>
            )}
            <ComposerOptionsOverflow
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
