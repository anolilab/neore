import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import type { Editor } from "@tiptap/core";
import { useEffect, useEffectEvent, useState } from "react";

import type { ChipPrompt } from "./composer-tiptap/extensions/prompt-chip";
import { openPromptChip, promptChipsOf } from "./composer-tiptap/extensions/prompt-chip";

/**
 * Beside a notice about the draft: says when what it is about is in a prompt that is on screen as a chip, by the chip's name, and opens it.
 * The person did not type that text and cannot see it, so the notice alone would point at nothing.
 */
const FlaggedPromptNote = ({
    draft,
    getEditor,
    isFlagged,
}: {
    /** The draft as rendered: it is looked at again when it changes. */
    draft: string;
    getEditor: () => Editor | null;
    isFlagged: (text: string) => boolean;
}) => {
    const { t } = useLingui();
    const [found, setFound] = useState<ChipPrompt | undefined>(undefined);
    // The chips are the editor's, not React's: they are read once the editor holds the draft.
    const look = useEffectEvent(() => {
        const editor = getEditor();

        setFound(editor === null ? undefined : promptChipsOf(editor).find((chip) => isFlagged(chip.text)));
    });

    useEffect(() => {
        look();
    }, [draft]);

    if (found === undefined) {
        return null;
    }

    const { label } = found;

    return (
        <span className="inline-flex flex-wrap items-center gap-2">
            <span role="status">{t`It is in the added prompt “${label}”.`}</span>
            <Button
                onClick={() => {
                    const editor = getEditor();

                    if (editor !== null) {
                        openPromptChip(editor, found.text);
                    }
                }}
                size="sm"
                type="button"
                variant="outline"
            >
                {t`Show the prompt`}
            </Button>
        </span>
    );
};

export default FlaggedPromptNote;
