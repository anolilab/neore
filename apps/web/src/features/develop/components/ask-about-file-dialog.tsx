"use client";

import { useLingui } from "@lingui/react/macro";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogPanel, DialogTitle } from "@neore/ui/components/dialog";
import type { ComponentProps } from "react";

import { AskAboutLinesContext } from "@/features/chat/thread/ask-about-lines";
import HostDiffViewer from "@/features/chat/thread/host-diff-viewer";

// Nothing is commented here, so these name no message and no chat.
const NO_COMMENTS = { messageId: "", threadId: "" };

// A line break in a name would end the line that names the file. What is no hunk is left out: some hosts send a file's own header.
// eslint-disable-next-line no-control-regex -- exactly those
const CONTROL_CHARACTERS = /[\u{0}-\u{1F}\u{7F}\u{2028}\u{2029}]/gu;

const FIRST_HUNK = /^@@ /mu;

const wholePatch = (path: string, patch: string): string => {
    const name = path.replaceAll(CONTROL_CHARACTERS, " ");

    return `--- a/${name}\n+++ b/${name}\n${patch.slice(Math.max(0, patch.search(FIRST_HUNK)))}`;
};

/** Choosing the lines of one file to ask about, and the chat to ask in. */
const AskAboutFileDialog = ({
    asking,
    error,
    isOpening,
    onOpenChange,
    open,
    patch,
    path,
}: {
    asking: NonNullable<ComponentProps<typeof AskAboutLinesContext>["value"]>;
    /** Why no chat could be opened. */
    error: string | null;
    isOpening: boolean;
    onOpenChange: (open: boolean) => void;
    open: boolean;
    patch: string;
    path: string;
}) => {
    const { t } = useLingui();

    return (
        <Dialog onOpenChange={onOpenChange} open={open}>
            <DialogContent className="ph-no-capture max-w-3xl">
                <DialogHeader>
                    <DialogTitle>{t`Ask about lines`}</DialogTitle>
                    <DialogDescription>
                        {t`Press the first line and then the last one, and choose the chat to ask in. The lines go into its message box, and nothing is sent yet.`}
                    </DialogDescription>
                </DialogHeader>
                <DialogPanel>
                    <AskAboutLinesContext value={asking}>
                        <HostDiffViewer comment={NO_COMMENTS} isPart isSelectOnly patch={wholePatch(path, patch)} />
                    </AskAboutLinesContext>
                    <p className="text-muted-foreground text-sm" role="status">
                        {isOpening && t`Opening a chat…`}
                    </p>
                    {error !== null && (
                        <p className="text-destructive text-sm" role="alert">
                            {error}
                        </p>
                    )}
                </DialogPanel>
            </DialogContent>
        </Dialog>
    );
};

export default AskAboutFileDialog;
