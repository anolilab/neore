"use client";

import * as React from "react";

/** Set by a modal element for the popups that open from inside it (`components/popup-container.tsx`). */
export const PopupContainerContext = React.createContext<HTMLElement | null>(null);

/**
 * Where a popup is drawn: the `container` of its `Portal`. Every popup of this package takes it. A modal drawer keeps the focus and the pointer to what is inside it, so a
 * popup drawn in the body closes at once, or cannot be used. `undefined` outside a drawer: the body.
 */
export const usePopupContainer = (): HTMLElement | undefined => React.use(PopupContainerContext) ?? undefined;

/** Whether a popup is open in it: Escape is that popup's then, and not the drawer's. */
export const holdsOpenPopup = (container: HTMLElement | null): boolean => container?.querySelector("[data-open]") != null;
