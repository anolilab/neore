import type { ReactNode } from "react";
import { useState } from "react";

import type { AttachControl } from "./attach-menu";
import { AttachButton, AttachMenu } from "./attach-menu";
import { attachmentText } from "./attachment-text";
import type { FileSource } from "./pick-files";

/** The message box's "+" and the choices it opens, which stand apart on the screen. Neither without `attach`. */
export const useAttachMenu = (attach: AttachControl | undefined, hint: string | undefined): { button: ReactNode; menu: ReactNode } => {
    const [isOpen, setIsOpen] = useState(false);

    if (attach === undefined) {
        return { button: undefined, menu: undefined };
    }

    const text = attachmentText();
    const isShown = isOpen && !attach.isDisabled;
    const pick = (source: FileSource): void => {
        setIsOpen(false);
        attach.onPick(source);
    };

    return {
        button: <AttachButton hint={hint} isDisabled={attach.isDisabled} isOpen={isShown} onPress={() => setIsOpen(!isShown)} text={text} />,
        menu: isShown ? <AttachMenu onPick={pick} text={text} /> : undefined,
    };
};
