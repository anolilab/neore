"use client";

import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { useLingui } from "@lingui/react/macro";
import { XIcon } from "@phosphor-icons/react";
import { Button } from "@ui/components/button";
import { ScrollArea } from "@ui/components/scroll-area";
import { usePopupContainer } from "@ui/hooks/use-popup-container";
import { useComposedRefs } from "@ui/lib/compose-refs";
import cn from "@ui/utils/cn";
import dialogInitialFocus from "@ui/utils/dialog-initial-focus";
import * as React from "react";

export interface DialogProps extends Omit<DialogPrimitive.Root.Props, "onOpenChange"> {
    /**
     * Simplified callback that fires when the dialog open state changes.
     * For the full event details, use onOpenChangeWithDetails instead.
     */
    onOpenChange?: (open: boolean) => void;

    /**
     * Full callback matching Base UI's signature with event details.
     */
    onOpenChangeWithDetails?: DialogPrimitive.Root.Props["onOpenChange"];
}

const DialogRoot = ({ onOpenChange, onOpenChangeWithDetails, open, ...props }: DialogProps) => {
    const handleOpenChange: DialogPrimitive.Root.Props["onOpenChange"] = (newOpen, eventDetails) => {
        onOpenChange?.(newOpen);
        onOpenChangeWithDetails?.(newOpen, eventDetails);
    };

    return <DialogPrimitive.Root onOpenChange={handleOpenChange} open={open} {...props} />;
};

const Dialog = DialogRoot;

const DialogPortal = (props: DialogPrimitive.Portal.Props) => <DialogPrimitive.Portal container={usePopupContainer()} {...props} />;

const DialogTrigger = (props: DialogPrimitive.Trigger.Props) => <DialogPrimitive.Trigger data-slot="dialog-trigger" {...props} />;

const DialogClose = (props: DialogPrimitive.Close.Props) => <DialogPrimitive.Close data-slot="dialog-close" {...props} />;

const DialogBackdrop = ({ className, ...props }: DialogPrimitive.Backdrop.Props) => (
    <DialogPrimitive.Backdrop
        className={cn(
            "fixed inset-0 z-50 bg-black/32 backdrop-blur-sm transition-all duration-200 data-ending-style:opacity-0 data-starting-style:opacity-0",
            className,
        )}
        data-slot="dialog-backdrop"
        {...props}
    />
);

const DialogViewport = ({ className, ...props }: DialogPrimitive.Viewport.Props) => (
    <DialogPrimitive.Viewport
        className={cn("fixed inset-0 z-50 grid grid-rows-[1fr_auto_3fr] justify-items-center p-4", className)}
        data-slot="dialog-viewport"
        {...props}
    />
);

export interface DialogPopupProps extends DialogPrimitive.Popup.Props {
    bottomStickOnMobile?: boolean;
    showCloseButton?: boolean;
}

const DialogPopup = ({ bottomStickOnMobile = true, children, className, initialFocus, ref, showCloseButton = true, ...props }: DialogPopupProps) => {
    const { t } = useLingui();
    const popupRef = React.useRef<HTMLDivElement>(null);
    const composedRef = useComposedRefs(popupRef, ref);

    return (
        <DialogPortal>
            <DialogBackdrop />
            <DialogViewport className={cn(bottomStickOnMobile && "max-sm:grid-rows-[1fr_auto] max-sm:pt-12")}>
                <DialogPrimitive.Popup
                    className={cn(
                        "bg-popover text-popover-foreground relative row-start-2 flex max-h-full min-h-0 w-full max-w-lg min-w-0 -translate-y-[calc(1.25rem*var(--nested-dialogs))] scale-[calc(1-0.1*var(--nested-dialogs))] flex-col rounded-2xl bg-clip-padding opacity-[calc(1-0.1*var(--nested-dialogs))] surface-edge transition-[scale,opacity,translate] duration-200 ease-in-out will-change-transform data-ending-style:scale-98 data-ending-style:opacity-0 data-nested:data-ending-style:translate-y-8 data-nested-dialog-open:origin-top data-starting-style:scale-98 data-starting-style:opacity-0 data-nested:data-starting-style:translate-y-8 dark:bg-clip-border",
                        bottomStickOnMobile &&
                            "max-sm:rounded-none max-sm:opacity-[calc(1-min(var(--nested-dialogs),1))] max-sm:data-ending-style:translate-y-4 max-sm:data-starting-style:translate-y-4",
                        className,
                    )}
                    data-slot="dialog-popup"
                    initialFocus={initialFocus ?? ((openType) => dialogInitialFocus(popupRef.current, openType))}
                    ref={composedRef}
                    {...props}
                >
                    {children}
                    {showCloseButton && (
                        <DialogPrimitive.Close aria-label={t`Close`} className="absolute end-2 top-2" render={<Button size="icon" variant="ghost" />}>
                            <XIcon aria-hidden="true" />
                        </DialogPrimitive.Close>
                    )}
                </DialogPrimitive.Popup>
            </DialogViewport>
        </DialogPortal>
    );
};

const DialogHeader = ({ className, ...props }: React.ComponentProps<"div">) => (
    <div
        className={cn("flex flex-col gap-2 p-6 in-[[data-slot=dialog-popup]:has([data-slot=dialog-panel])]:pb-3 max-sm:pb-4", className)}
        data-slot="dialog-header"
        {...props}
    />
);

const DialogFooter = ({
    className,
    variant = "default",
    ...props
}: React.ComponentProps<"div"> & {
    variant?: "default" | "bare";
}) => (
    <div
        className={cn(
            "flex flex-col-reverse gap-2 px-6 sm:flex-row sm:justify-end sm:rounded-b-md",
            variant === "default" && "bg-muted/50 border-t py-4",
            variant === "bare" && "pt-4 pb-6 in-[[data-slot=dialog-popup]:has([data-slot=dialog-panel])]:pt-3",
            className,
        )}
        data-slot="dialog-footer"
        {...props}
    />
);

const DialogTitle = ({ className, ...props }: DialogPrimitive.Title.Props) => (
    <DialogPrimitive.Title className={cn("font-heading text-xl leading-none", className)} data-slot="dialog-title" {...props} />
);

const DialogDescription = ({ className, ...props }: DialogPrimitive.Description.Props) => (
    <DialogPrimitive.Description className={cn("text-muted-foreground text-sm", className)} data-slot="dialog-description" {...props} />
);

const DialogPanel = ({ className, ...props }: React.ComponentProps<"div">) => (
    <ScrollArea>
        <div
            className={cn(
                "px-6 pb-6 in-[[data-slot=dialog-popup]:has([data-slot=dialog-header])]:pt-1 in-[[data-slot=dialog-popup]:not(:has([data-slot=dialog-footer]))]:pb-6! in-[[data-slot=dialog-popup]:not(:has([data-slot=dialog-footer].border-t))]:pb-1 in-[[data-slot=dialog-popup]:not(:has([data-slot=dialog-header]))]:pt-6",
                className,
            )}
            data-slot="dialog-panel"
            {...props}
        />
    </ScrollArea>
);

export {
    Dialog,
    DialogBackdrop,
    DialogClose,
    DialogPopup as DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogBackdrop as DialogOverlay,
    DialogPanel,
    DialogPopup,
    DialogPortal,
    DialogTitle,
    DialogTrigger,
    DialogViewport,
};
