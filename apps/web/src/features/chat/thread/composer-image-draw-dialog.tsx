"use client";

/** The draw panel in a dialog, for drawing on an image that is already attached. */

import { useLingui } from "@lingui/react/macro";
import { Dialog, DialogPopup, DialogTitle } from "@neore/ui/components/dialog";
import type { FC } from "react";

import ComposerDrawPanel from "./composer-draw-dialog";

interface ComposerImageDrawDialogProps {
    file: File;
    onClose: () => void;
    onDraw: (file: File) => void;
}

const ComposerImageDrawDialog: FC<ComposerImageDrawDialogProps> = ({ file, onClose, onDraw }) => {
    const { t } = useLingui();

    return (
        <Dialog
            onOpenChange={(open) => {
                if (!open) {
                    onClose();
                }
            }}
            open
        >
            <DialogPopup className="max-w-4xl" showCloseButton={false}>
                <DialogTitle className="sr-only">{t`Draw on image`}</DialogTitle>
                <ComposerDrawPanel background={file} onClose={onClose} onDraw={onDraw} />
            </DialogPopup>
        </Dialog>
    );
};

export default ComposerImageDrawDialog;
