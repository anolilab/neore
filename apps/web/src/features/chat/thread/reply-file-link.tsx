"use client";

import { useLingui } from "@lingui/react/macro";
import { Popover, PopoverContent, PopoverHeader, PopoverTitle } from "@neore/ui/components/popover";
import cn from "@neore/ui/utils/cn";
import type { FileReference } from "@neore/ui/utils/file-reference";
import { filesMeant, isInFolder, isWholePath, plainPath } from "@neore/ui/utils/file-reference";
import type { FC, ReactNode } from "react";
import { useRef, useState } from "react";

import { isDocumentOpen, useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";
import { attempt, useFilesClient } from "@/features/chat/files/files-client";
import { baseName } from "@/features/chat/files/files-model";
import { BLOCKED_PDF_NOTICE_ID } from "@/features/chat/use-blocked-pdf-notice";
import { showInfo, showWarning } from "@/lib/toast";

import { turnDiffChannel } from "./turn-diff-request";

/** More files of one name than this say nothing to choose by: the person is asked to look in the Files tab. */
const MAX_CHOICES = 12;

interface ReplyFileLinkProps {
    /** Files this reply's turn changed, whose diff the message holds. */
    changed: ReadonlyArray<string>;
    children: ReactNode;
    /** The name of the agent's folder, to tell a whole path in it from one elsewhere on the computer. */
    folderName?: string;
    messageId: string;
    reference: FileReference;
    /** The chat whose folder the file is in, when this page can read that folder (the desktop app, for the chat's owner). */
    threadId?: string;
}

/**
 * A file name in a coding agent's reply. A press opens what is most to the point: the lines it names, in the side panel; without lines,
 * what this reply changed in the file, when it did; else the file. Where the folder cannot be read (the browser, a phone, a chat somebody
 * shared) the diff is what there is, and it is offered for changed files only (`reply-files.tsx`).
 */
const ReplyFileLink: FC<ReplyFileLinkProps> = ({ changed, children, folderName, messageId, reference, threadId }) => {
    const { t } = useLingui();
    const client = useFilesClient(threadId ?? "");
    const button = useRef<HTMLButtonElement>(null);
    const [choices, setChoices] = useState<string[] | undefined>(undefined);
    const [busy, setBusy] = useState(false);
    const { endLine, line } = reference;
    const path = plainPath(reference.path);
    const own = filesMeant(path, changed);
    /** Whether `rel` is the file named for sure; if not, the person is asked, even about one. */
    const isSure = (rel: string): boolean => !isWholePath(path) || isInFolder(path, rel, folderName);
    const place = line === undefined ? path : `${path}:${String(line)}`;

    const openFile = (rel: string) => {
        const state = useChatUIStore.getState();

        setChoices(undefined);

        // Its editor may hold edits that are not saved yet, and nothing reports them: the panel does not replace it.
        if (isDocumentOpen(state)) {
            showWarning(t`Close the open document to view this file in the panel.`, { duration: Infinity, id: BLOCKED_PDF_NOTICE_ID });

            return;
        }

        if (threadId !== undefined) {
            state.openPreviewFile({
                opener: button.current ?? undefined,
                rel,
                threadId,
                ...(line !== undefined && { lines: { from: line, to: endLine ?? line } }),
            });
        }
    };

    const open = async () => {
        const [first] = own;

        if (first !== undefined) {
            // Changed by this turn: the agent means one of these, whatever else has the name.
            if (own.length > 1 || !isSure(first)) {
                setChoices(own);
            } else if (line === undefined || threadId === undefined) {
                turnDiffChannel.request({ messageId, path: first });
            } else {
                openFile(first);
            }

            return;
        }

        setBusy(true);

        const found = await attempt(async () => await client.search(baseName(path)));

        setBusy(false);

        const meant = found.block === undefined ? filesMeant(path, found.value.paths ?? []) : [];
        const [only] = meant;
        // The computer lists so many matches and no more: another file of the name may be among the rest.
        const isCut = found.block === undefined && found.value.truncated === true;

        if (meant.length > MAX_CHOICES) {
            showInfo(t`Many files are named ${baseName(path)}. Search for it in the Files tab.`);
        } else if (only !== undefined && (meant.length > 1 || !isSure(only) || (isCut && only !== path))) {
            setChoices(meant);
        } else {
            // Not found by name (a file the repository ignores, a folder that cannot be read now): the panel says what is the matter.
            openFile(only ?? path);
        }
    };

    const choose = (rel: string) => {
        if ((threadId === undefined || line === undefined) && changed.includes(rel)) {
            setChoices(undefined);
            turnDiffChannel.request({ messageId, path: rel });

            return;
        }

        openFile(rel);
    };

    return (
        <>
            <button
                aria-busy={busy}
                aria-label={t`Open ${place}`}
                className={cn(
                    "decoration-muted-foreground/50 hover:decoration-foreground focus-visible:ring-ring cursor-pointer rounded-sm text-start underline decoration-dotted underline-offset-4 outline-none focus-visible:ring-2",
                    busy && "opacity-60",
                )}
                onClick={() => {
                    // A second press of a double-click, which selects the name, starts no second search.
                    if (!busy) {
                        void open();
                    }
                }}
                ref={button}
                title={place}
                type="button"
            >
                {children}
            </button>
            {choices !== undefined && (
                <Popover onOpenChange={(isOpen) => !isOpen && setChoices(undefined)} open>
                    <PopoverContent align="start" anchor={button} className="w-auto max-w-sm gap-2">
                        <PopoverHeader>
                            <PopoverTitle>{t`Which file?`}</PopoverTitle>
                        </PopoverHeader>
                        <ul>
                            {choices.map((rel) => (
                                <li key={rel}>
                                    <button
                                        className="hover:bg-accent focus-visible:ring-ring w-full rounded-md px-2 py-1 text-start font-mono text-xs break-all outline-none focus-visible:ring-2 pointer-coarse:min-h-11"
                                        onClick={() => choose(rel)}
                                        type="button"
                                    >
                                        {rel}
                                    </button>
                                </li>
                            ))}
                        </ul>
                    </PopoverContent>
                </Popover>
            )}
        </>
    );
};

export default ReplyFileLink;
