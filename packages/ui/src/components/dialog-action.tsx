"use client";

import type { ButtonProps } from "@ui/components/button";
import { Button } from "@ui/components/button";
import { Kbd } from "@ui/components/kbd";
import { useComposedRefs } from "@ui/lib/compose-refs";
import { getPlatformModifierDisplay } from "@ui/utils/keyboard-shortcuts";
import * as React from "react";

/**
 * The key that runs a dialog's primary action.
 *
 * - `enter`: Enter, unless the focused control uses Enter itself (another button, a multi-line field).
 * - `mod-enter`: only Cmd+Enter or Ctrl+Enter. For an action that destroys something, so that a stray Enter cannot run it,
 *   and for a dialog whose main field is multi-line, where Enter adds a line.
 * - `none`: no key, for the second of two actions in one dialog.
 *
 * Cmd+Enter or Ctrl+Enter runs an `enter` action too, from any field.
 */
export type DialogActionShortcut = "enter" | "mod-enter" | "none";

const DIALOG = "[role=dialog], [role=alertdialog]";

/** Controls that use Enter themselves. A scroll area is focusable only so that the keyboard can scroll it. */
const USES_ENTER =
    'a[href], button, select, summary, textarea, input, [contenteditable]:not([contenteditable="false"]), [tabindex="0"]:not([data-slot^="scroll-area"])';

/** Input types that are typed into, where Enter means "done". */
const TEXT_INPUT_TYPES: ReadonlySet<string> = new Set(["email", "number", "password", "search", "tel", "text", "url"]);

const leavesEnterToDialog = (target: Element): boolean => {
    const control = target.closest(USES_ENTER);

    if (!control || control.matches(DIALOG)) {
        return true;
    }

    // Inside a form the browser submits on Enter by itself; a combobox picks its option with it.
    return control instanceof HTMLInputElement && TEXT_INPUT_TYPES.has(control.type) && !control.form && control.getAttribute("role") !== "combobox";
};

/** Whether a key press inside the action's dialog runs the action. */
const runsAction = (event: KeyboardEvent, shortcut: DialogActionShortcut): boolean => {
    if (event.defaultPrevented || event.isComposing || event.repeat || event.altKey || event.shiftKey || !(event.target instanceof Element)) {
        return false;
    }

    return event.metaKey || event.ctrlKey || (shortcut === "enter" && leavesEnterToDialog(event.target));
};

export type DialogActionProps = Omit<ButtonProps, "ref"> & { ref?: React.Ref<HTMLElement>; shortcut?: DialogActionShortcut };

/**
 * The primary button of a dialog, with its key shown on it. Use one per dialog. The hint is hidden where there is no hardware
 * keyboard to press it on: a touch screen, and the bottom sheet a dialog becomes on a narrow window.
 */
export const DialogAction = ({ children, ref, shortcut, variant, ...props }: DialogActionProps) => {
    const actionRef = React.useRef<HTMLElement>(null);
    const composedRef = useComposedRefs(actionRef, ref);
    const key = shortcut ?? (variant === "destructive" ? "mod-enter" : "enter");

    React.useEffect(() => {
        if (key === "none") {
            return undefined;
        }

        // On the window, after every handler inside the dialog: a field that handled the key has prevented its default by then.
        const onKeyDown = (event: KeyboardEvent) => {
            const action = actionRef.current;

            if (event.key !== "Enter" || !action || !(event.target instanceof Element)) {
                return;
            }

            // The innermost dialog only: a key pressed in a dialog opened from this one is not for this one.
            if (event.target.closest(DIALOG) !== action.closest(DIALOG)) {
                return;
            }

            if (event.repeat && action.contains(event.target)) {
                // Focus can move to the action while the key that opened the dialog is still held down.
                event.preventDefault();
            } else if (runsAction(event, key)) {
                event.preventDefault();
                // A disabled button ignores it.
                action.click();
            }
        };

        globalThis.addEventListener("keydown", onKeyDown);

        return () => globalThis.removeEventListener("keydown", onKeyDown);
    }, [key]);

    return (
        <Button
            aria-keyshortcuts={key === "none" ? undefined : { enter: "Enter", "mod-enter": "Meta+Enter Control+Enter" }[key]}
            data-dialog-action={key}
            data-slot="dialog-action"
            ref={composedRef}
            variant={variant}
            {...props}
        >
            {children}
            {key !== "none" && (
                <Kbd
                    aria-hidden="true"
                    className="ms-0.5 h-4 min-w-4 border border-current/40 bg-transparent text-current max-md:hidden pointer-coarse:hidden"
                    dir="ltr"
                >
                    {key === "mod-enter" && <span>{getPlatformModifierDisplay()}</span>}
                    <span>↵</span>
                </Kbd>
            )}
        </Button>
    );
};
