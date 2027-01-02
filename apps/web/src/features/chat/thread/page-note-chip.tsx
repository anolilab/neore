"use client";

import { useLingui } from "@lingui/react/macro";
import type { FC, ReactNode } from "react";
import { useId, useState } from "react";

import type { PageNote } from "@/features/chat/core/utils/page-note";
import { pageNoteLabel, pageNoteWords } from "@/features/chat/core/utils/page-note";

/**
 * Under a note's picture: its number and what it points at, which opens the page's words that go with the picture. They are a stranger's
 * words, so they are shown as text, said to be the page's, and left out of analytics capture.
 */
const PageNoteChip: FC<{ children?: ReactNode; note: PageNote }> = ({ children, note }) => {
    const { t } = useLingui();
    const [isOpen, setIsOpen] = useState(false);
    const wordsId = useId();
    const { number } = note;
    const label = pageNoteLabel(note.spot);
    const { address } = note.page;

    return (
        <div className="ph-no-capture flex max-w-72 min-w-0 flex-col items-start gap-1">
            {children}
            <button
                aria-controls={wordsId}
                aria-expanded={isOpen}
                className="text-muted-foreground hover:text-foreground max-w-full truncate text-start text-xs underline-offset-2 hover:underline pointer-coarse:min-h-11"
                onClick={() => setIsOpen(!isOpen)}
                type="button"
            >
                {t`Note ${number}: ${label}`}
            </button>
            <div
                className="bg-muted text-muted-foreground max-h-40 w-full overflow-auto rounded-md border px-2 py-1 text-xs break-words"
                hidden={!isOpen}
                id={wordsId}
            >
                {isOpen && (
                    <>
                        <p className="font-medium">{t`From the page ${address}`}</p>
                        <p>{pageNoteWords(note)}</p>
                    </>
                )}
            </div>
        </div>
    );
};

export default PageNoteChip;
