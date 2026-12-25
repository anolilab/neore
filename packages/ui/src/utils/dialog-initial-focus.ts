/**
 * What a dialog focuses when it opens. With nothing to fill in, an `enter` action takes the focus, so that Enter runs it: the
 * first control would be Cancel. A dialog with a field, a destructive action or a touch press keeps the default.
 */
const dialogInitialFocus = (popup: HTMLElement | null, openType: string): HTMLElement | true => {
    if (!popup || openType === "touch" || popup.querySelector('input:not([type="hidden"]), select, textarea, [contenteditable="true"], [role=combobox]')) {
        return true;
    }

    // Taller than its room: the action may be out of view, and focusing it would open the dialog at its end. The dialog itself passes Enter on.
    if (popup.scrollHeight > popup.clientHeight + 1) {
        return popup;
    }

    return popup.querySelector<HTMLElement>('[data-dialog-action="enter"]:not(:disabled):not([aria-disabled="true"])') ?? true;
};

export default dialogInitialFocus;
