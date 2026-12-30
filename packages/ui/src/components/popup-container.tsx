"use client";

import { PopupContainerContext } from "@ui/hooks/use-popup-container";
import * as React from "react";

/**
 * Shown as soon as it is there: in the browser's top layer the popups inside are placed and cut by the window, not by the drawer, which moves what it holds. A browser
 * without that layer places them in the drawer.
 */
const showOnTop = (container: HTMLElement | null): void => {
    if (container && "showPopover" in container && !container.matches(":popover-open")) {
        container.showPopover();
    }
};

/** Holds the popups of `children`, inside the modal element it is put in. */
const PopupContainer = ({ children, ref }: React.PropsWithChildren<{ ref: React.RefObject<HTMLElement | null> }>) => {
    const [container, setContainer] = React.useState<HTMLElement | null>(null);

    return (
        <>
            <PopupContainerContext value={container}>{children}</PopupContainerContext>
            <div
                className="pointer-events-none fixed inset-0 m-0 size-full max-h-none max-w-none overflow-visible border-0 bg-transparent p-0 text-inherit *:pointer-events-auto"
                data-slot="popup-container"
                data-vaul-no-drag=""
                popover="manual"
                ref={(element) => {
                    ref.current = element;
                    showOnTop(element);
                    setContainer(element);
                }}
            />
        </>
    );
};

export default PopupContainer;
