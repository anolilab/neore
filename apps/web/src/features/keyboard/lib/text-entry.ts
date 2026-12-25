// Helper to check if user is typing in an input - prevents interference with single-letter shortcuts
export const isUserTypingInInput = (event: KeyboardEvent): boolean => {
    const target = event.target as HTMLElement | null;
    const activeElement = document.activeElement as HTMLElement | null;

    return (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target?.isContentEditable === true ||
        activeElement instanceof HTMLInputElement ||
        activeElement instanceof HTMLTextAreaElement ||
        activeElement?.isContentEditable === true ||
        !!target?.closest("input, textarea, [contenteditable], [data-composer-input]") ||
        !!activeElement?.closest("input, textarea, [contenteditable], [data-composer-input]")
    );
};

// A key with no ctrl/meta/alt (a bare letter, or shift alone) types a character into an
// editable target, or picks an option by typeahead in a select. Such a keystroke belongs to
// the control, so the shortcut must not take it.
export const isTextEntryKeystroke = (event: KeyboardEvent): boolean =>
    (isUserTypingInInput(event) || event.target instanceof HTMLSelectElement) && !event.ctrlKey && !event.metaKey && !event.altKey;
