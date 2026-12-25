import { clsx } from "clsx";

interface EditorAttributeOptions {
    /** Id of the element that describes the field (the over-the-cap notice); omitted when there is none. */
    describedBy?: string;
    /** The text in the field is not acceptable as it is. */
    invalid?: boolean;
    /** The field's accessible name: a `contenteditable` has no label of its own, and the placeholder is not one. */
    label?: string;
    /** The `:shortcode` list is open: the editable is then the combobox that owns it. Absent while the list is closed. */
    popup?: { activeOptionId?: string; listboxId: string };
    /** Another suggestion list (commands, files, variables) is open and takes the arrow keys: marked, so Ctrl+N and Ctrl+P reach it (`list-keys.ts`). */
    steersList?: boolean;
}

/** The attributes of the editable element. Rebuilt whenever the description, validity or open list changes. */
export const composerEditorAttributes = ({ describedBy, invalid = false, label, popup, steersList = false }: EditorAttributeOptions = {}): Record<
    string,
    string
> => {
    const attributes: Record<string, string> = {
        // The editable element is the composer's focus area for F6: the editor itself takes the focus.
        "data-focus-area": "composer",
        class: clsx("min-h-10 w-full resize-none border-none bg-transparent text-base outline-none", "text-gray-900 dark:text-gray-100", "focus:ring-0"),
        // Hebrew or Arabic typed into an LTR app lays out right to left. One direction for the whole message (the
        // first strong character decides), not per paragraph.
        dir: "auto",
        // Explicit: the desktop shell turns spellcheck off on <html> for its chrome, and prose keeps it.
        spellcheck: "true",
    };

    if (label) {
        attributes["aria-label"] = label;
        attributes["aria-multiline"] = "true";
    }

    if (describedBy) {
        attributes["aria-describedby"] = describedBy;
    }

    if (invalid) {
        attributes["aria-invalid"] = "true";
    }

    if (steersList) {
        attributes["data-steers-list"] = "";
    }

    if (popup) {
        // `aria-multiline` belongs to a textbox; a combobox does not take it, so it is dropped while the list is open.
        delete attributes["aria-multiline"];
        attributes.role = "combobox";
        attributes["aria-autocomplete"] = "list";
        attributes["aria-controls"] = popup.listboxId;
        attributes["aria-expanded"] = "true";

        if (popup.activeOptionId) {
            attributes["aria-activedescendant"] = popup.activeOptionId;
        }
    }

    return attributes;
};
