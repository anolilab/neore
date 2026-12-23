import { containsSecret } from "@neore/ai/utils";
import { useCallback, useState } from "react";

import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { useFeatureFlagEnabled } from "@/lib/analytics/posthog-client";

import { withSecretChip } from "./attach-secret";

export const SECRET_ATTACH_FLAG = "composer-secret-attach";

interface ComposerSecretAttachOptions {
    /** The flagged text of the draft as it is now: what "Save it" starts the dialog with. */
    flaggedText: () => string;
    /** Replaces the draft. */
    setText: (text: string) => void;
}

/**
 * The state behind "Attach a secret": the dialog's open state and what became of the draft. Off unless the `composer-secret-attach`
 * flag is on. The value the dialog starts with is held only while it is open; once the secret is saved, every copy of it in the draft
 * is replaced by the plain line the dialog hands back, so nothing sent after it holds the value.
 */
export const useComposerSecretAttach = ({ flaggedText, setText }: ComposerSecretAttachOptions) => {
    const isEnabled = useFeatureFlagEnabled(SECRET_ATTACH_FLAG) === true;
    const [open, setOpen] = useState<{ secret: string } | null>(null);

    const openFromDraft = useCallback((): void => setOpen({ secret: flaggedText() }), [flaggedText]);
    const openEmpty = useCallback((): void => setOpen({ secret: "" }), []);
    const close = useCallback((): void => setOpen(null), []);

    // The draft is read when the save lands, not when the dialog opened: the person may have kept typing. Both the text the dialog
    // started with and the value that was saved leave it (they differ when the person edited the field or pasted it again).
    const saved = useCallback(
        (chip: string, value: string): void => {
            // A typed value leaves the draft only when the shared detector reads it as a secret: a short header value such as `42` would
            // otherwise take every `42` of the message with it.
            const secrets = [open?.secret ?? "", ...(containsSecret(value) ? [value] : [])];

            setText(withSecretChip(useChatUIStore.getState().composerText, secrets, chip));
            setOpen(null);
        },
        [open, setText],
    );

    return { close, isEnabled, openEmpty, openFromDraft, open, saved };
};
