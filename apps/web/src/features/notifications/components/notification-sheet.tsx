"use client";

import { useLingui } from "@lingui/react/macro";
import { Button } from "@neore/ui/components/button";
import { Sheet, SheetClose, SheetContent, SheetTitle } from "@neore/ui/components/sheet";
import { XIcon } from "@phosphor-icons/react";
import type { FC } from "react";

import useNotificationSheetStore from "../stores/notification-sheet-store";
import NotificationPanel from "./notification-panel";

/** The row that opened the sheet went with the menu, so the focus goes back to the button that opens the menu, where there is one in view. */
const menuButton = (): HTMLElement | true =>
    [...document.querySelectorAll<HTMLElement>("[data-menu-button]")].find((button) => button.checkVisibility()) ?? true;

/** The notifications on a phone, where the rail with the bell is hidden: the bell's list, opened from the menu. */
const NotificationSheet: FC = () => {
    const { t } = useLingui();
    const { close, isOpen } = useNotificationSheetStore();

    return (
        <Sheet
            onOpenChange={(open) => {
                if (!open) {
                    close();
                }
            }}
            open={isOpen}
        >
            <SheetContent className="flex flex-col gap-0 p-0 data-[side=right]:w-full sm:max-w-md" finalFocus={menuButton} showCloseButton={false} side="right">
                <NotificationPanel
                    close={
                        <SheetClose render={<Button aria-label={t`Close`} className="size-11" size="icon" variant="ghost" />}>
                            <XIcon aria-hidden="true" />
                        </SheetClose>
                    }
                    listClassName="min-h-0 flex-1"
                    onDone={close}
                    title={<SheetTitle className="text-sm font-semibold">{t`Notifications`}</SheetTitle>}
                />
            </SheetContent>
        </Sheet>
    );
};

export default NotificationSheet;
