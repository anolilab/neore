/** Copying a part of the page gives the real text: a cover's value is kept beside its element, never in the page. */

/** What a cover holds in place of its value. The invisible marks tell it from bullets a page may hold itself. */
export const COVER_TEXT = "\u{2063}••••••••\u{2063}";

const covered = new WeakMap<Element, string>();

export const rememberCovered = (element: Element, value: string): void => {
    covered.set(element, value);
};

/** On `copy`: the selected text with each cover replaced by its value. Leaves a selection without one to the browser. */
export const copyWithCoveredValues = (event: ClipboardEvent): void => {
    const selection = globalThis.getSelection();

    if (!event.clipboardData || !selection || selection.isCollapsed || event.defaultPrevented) {
        return;
    }

    const covers = [...document.querySelectorAll("[data-cover]")].filter((element) => selection.containsNode(element, true));
    const parts = selection.toString().split(COVER_TEXT);

    // Every cover in the selection must stand in its text, in order; else a value could land in another's place.
    if (covers.length === 0 || parts.length !== covers.length + 1) {
        return;
    }

    const values = covers.map((element) => covered.get(element) ?? "");

    event.clipboardData.setData("text/plain", parts.map((part, index) => `${part}${values[index] ?? ""}`).join(""));
    event.preventDefault();
};
