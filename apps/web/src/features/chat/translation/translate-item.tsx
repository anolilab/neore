"use client";

import { useLingui } from "@lingui/react/macro";
import type { FC } from "react";
import { useCallback } from "react";

import useIsAnonymous from "@/features/auth/hooks/use-is-anonymous";
import { MessageEntry } from "@/features/chat/thread/message-entry";

import { defaultTranslationLanguage, useTranslationStore } from "./translation-store";

/**
 * The entry of a reply's menu that shows or hides its translation (rendered by
 * `MessageTranslation`). Not offered to guests: the server refuses them
 * (translating spends the daily text quota of an account).
 */
const TranslateItem: FC<{ messageId: string }> = ({ messageId }) => {
    const { i18n, t } = useLingui();
    const { isAnonymous } = useIsAnonymous();
    const isOpen = useTranslationStore((state) => Object.hasOwn(state.entries, messageId));
    const open = useTranslationStore((state) => state.open);
    const close = useTranslationStore((state) => state.close);

    const handleClick = useCallback(() => {
        if (isOpen) {
            close(messageId);
        } else {
            open(messageId, defaultTranslationLanguage(i18n.locale));
        }
    }, [close, i18n.locale, isOpen, messageId, open]);

    if (isAnonymous) {
        return null;
    }

    return <MessageEntry id="translate" label={isOpen ? t`Hide translation` : undefined} onClick={handleClick} />;
};

export default TranslateItem;
