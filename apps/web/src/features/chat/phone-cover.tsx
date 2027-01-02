import useFocusTrap from "@neore/ui/hooks/use-focus-trap";
import useKeyboardInset from "@neore/ui/hooks/use-keyboard-inset";
import MOBILE_BREAKPOINT_QUERY from "@neore/ui/utils/breakpoints";
import cn from "@neore/ui/utils/cn";
import type { FC, ReactNode } from "react";
import { useRef } from "react";
import { useMediaMatch } from "rooks";

import { useCanvasState } from "@/features/chat/core/stores/chat-ui-store";

interface PhoneCoverProps {
    children: ReactNode;
    /** What the cover is called, as a dialog. */
    label: string;
}

/**
 * What opens beside a chat covers the page on a phone, where half of it is too narrow to read. A dialog there: Tab stays in it and Escape
 * closes it. The content brings the button that closes it, and gives the focus back to what opened it. `CanvasPanel` does the same for a document.
 */
const PhoneCover: FC<PhoneCoverProps> = ({ children, label }) => {
    const { closeCanvas } = useCanvasState();
    const coverRef = useRef<HTMLDivElement>(null);
    const isPhone = useMediaMatch(MOBILE_BREAKPOINT_QUERY);
    const keyboardInset = useKeyboardInset(isPhone);

    useFocusTrap(coverRef, { active: isPhone, onEscape: closeCanvas });

    return (
        <div
            aria-label={isPhone ? label : undefined}
            aria-modal={isPhone ? "true" : undefined}
            className={cn("h-full", isPhone && "bg-surface-main fixed inset-0 z-50 h-auto outline-none")}
            ref={coverRef}
            role={isPhone ? "dialog" : undefined}
            style={keyboardInset}
            tabIndex={isPhone ? -1 : undefined}
        >
            {children}
        </div>
    );
};

export default PhoneCover;
