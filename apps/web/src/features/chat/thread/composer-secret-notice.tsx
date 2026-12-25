import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import type { ReactNode } from "react";

import { useOpenSettings } from "@/components/settings/settings-link";

interface ComposerSecretNoticeProps {
    /** Where the text is, when it is not on screen (`flagged-prompt-note.tsx`). */
    children?: ReactNode;
    /** Removes the flagged text from the draft. */
    onRemove: () => void;
    /** Opens the attach dialog; without it, "Save it" opens the key settings. */
    onSave?: () => void;
    /** Sends the draft as it is. */
    onSendAnyway: () => void;
}

/**
 * Says the draft holds what looks like a secret and offers a way out, before the message leaves the device. It names no value and
 * no kind: the detector answers yes or no, and the text a screen reader hears must not carry the secret either.
 */
export const ComposerSecretNotice = ({ children, onRemove, onSave, onSendAnyway }: ComposerSecretNoticeProps) => {
    const { t } = useLingui();
    const openSettings = useOpenSettings();

    return (
        <div className="flex flex-wrap items-center gap-2 px-3 pb-2 text-sm text-amber-700 dark:text-amber-400">
            <span role="alert">{t`This looks like a secret. Save it, remove it, or send it anyway.`}</span>
            {children}
            <Button onClick={onSave ?? (() => openSettings("chat-api-keys"))} size="sm" type="button" variant="outline">
                {t`Save it`}
            </Button>
            <Button onClick={onRemove} size="sm" type="button" variant="outline">
                {t`Remove it`}
            </Button>
            <Button onClick={onSendAnyway} size="sm" type="button" variant="outline">
                {t`Send anyway`}
            </Button>
        </div>
    );
};
