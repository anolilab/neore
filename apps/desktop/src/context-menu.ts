/**
 * The right-click menu of a site window. Electron shows none by itself, so without this the composer has no
 * copy/paste and a misspelling cannot be corrected. A page that cancels its own `contextmenu` event (the site's
 * menus do) never reaches the browser process, so this only fills in what the page leaves to the browser.
 * A pure function of the event's params: `main.ts` pops the result up.
 */
import type { ContextMenuParams, MenuItemConstructorOptions } from "electron";

export type ContextMenuInput = Pick<ContextMenuParams, "dictionarySuggestions" | "editFlags" | "isEditable" | "linkURL" | "misspelledWord" | "selectionText"> & {
    /** False when the click was in a frame the site does not own (a sandboxed preview): its links may be copied, never handed to the OS. */
    canOpenLinks: boolean;
};

export interface ContextMenuActions {
    addToDictionary: (word: string) => void;
    copyText: (text: string) => void;
    /** Hands an http(s) URL to the system browser; the opener checks the scheme again. */
    openLink: (url: URL) => void;
    /** Opens it in the browser panel; absent while that is switched off. */
    openLinkInPanel?: (url: URL) => void;
    /** Hands a `mailto:` URL to the system's mail app; the opener checks the scheme again. */
    openMail: (url: URL) => void;
    replaceMisspelling: (word: string) => void;
}

const MAX_SUGGESTIONS = 5;

const separator: MenuItemConstructorOptions = { type: "separator" };

/** A link the menu may open or copy: web links only, never `javascript:`, `file:` or a custom scheme. */
const webLink = (raw: string): URL | undefined => {
    const url = URL.parse(raw);

    return url?.protocol === "http:" || url?.protocol === "https:" ? url : undefined;
};

const spellingItems = ({ dictionarySuggestions, misspelledWord }: ContextMenuInput, actions: ContextMenuActions): MenuItemConstructorOptions[] => {
    if (misspelledWord === "") {
        return [];
    }

    const suggestions = dictionarySuggestions.slice(0, MAX_SUGGESTIONS).map((word): MenuItemConstructorOptions => {
        return { click: () => actions.replaceMisspelling(word), label: word };
    });

    return [
        ...(suggestions.length > 0 ? suggestions : [{ enabled: false, label: "No Spelling Suggestions" }]),
        separator,
        { click: () => actions.addToDictionary(misspelledWord), label: "Add to Dictionary" },
    ];
};

/** The recipients of a `mailto:` link (what comes before any `?subject=…`), or undefined for any other link. */
const mailAddress = (raw: string): { address: string; url: URL } | undefined => {
    const url = URL.parse(raw);

    if (url?.protocol !== "mailto:" || url.pathname === "") {
        return undefined;
    }

    try {
        return { address: decodeURIComponent(url.pathname), url };
    } catch {
        return { address: url.pathname, url };
    }
};

const linkItems = ({ canOpenLinks, linkURL }: ContextMenuInput, actions: ContextMenuActions): MenuItemConstructorOptions[] => {
    const link = webLink(linkURL);
    const { openLinkInPanel } = actions;

    if (link !== undefined) {
        return [
            ...(canOpenLinks && openLinkInPanel !== undefined ? [{ click: () => openLinkInPanel(link), label: "Open Link in Browser Panel" }] : []),
            ...(canOpenLinks ? [{ click: () => actions.openLink(link), label: "Open Link in Browser" }] : []),
            { click: () => actions.copyText(link.href), label: "Copy Link Address" },
        ];
    }

    const mail = mailAddress(linkURL);

    return mail === undefined
        ? []
        : [
              ...(canOpenLinks ? [{ click: () => actions.openMail(mail.url), label: "Open in Mail App" }] : []),
              { click: () => actions.copyText(mail.address), label: "Copy Email Address" },
          ];
};

const editItems = ({ editFlags, isEditable, selectionText }: ContextMenuInput): MenuItemConstructorOptions[] => {
    if (isEditable) {
        return [
            { enabled: editFlags.canUndo, role: "undo" },
            { enabled: editFlags.canRedo, role: "redo" },
            separator,
            { enabled: editFlags.canCut, role: "cut" },
            { enabled: editFlags.canCopy, role: "copy" },
            { enabled: editFlags.canPaste, role: "paste" },
            { enabled: editFlags.canSelectAll, role: "selectAll" },
        ];
    }

    return selectionText === "" ? [] : [{ role: "copy" }];
};

/** The items for what was right-clicked, in sections; an empty list means there is nothing to show. */
export const buildContextMenuTemplate = (input: ContextMenuInput, actions: ContextMenuActions): MenuItemConstructorOptions[] => {
    const sections = [input.isEditable ? spellingItems(input, actions) : [], linkItems(input, actions), editItems(input)].filter((section) => section.length > 0);

    return sections.flatMap((section, index) => (index === 0 ? section : [separator, ...section]));
};
