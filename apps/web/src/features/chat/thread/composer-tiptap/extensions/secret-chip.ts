/**
 * SecretChip: a secret that was taken out of a paste, shown as a chip in its place. The value is not in the editor: the node holds an
 * id, and the chip's draft text is the token of that id (`[secret-k3f9]`), so the draft, a copy, the undo history and every stored
 * draft carry the token alone. The value stays in the tab's memory (`held-secrets-store.ts`) until the review settles it.
 *
 * A chip comes from any token in a text the composer puts in the editor (`plainTextToHtml`, `pastePlainText`), so a restored draft
 * shows its chips again. One whose value went with a reload says so. A paste or a drop the editor handles itself passes `holdText`
 * here (`transformPasted`) before any of it is in the document, so no way in depends on the composer around the editor.
 */
import { guessSecretProvider, secretToken, secretTokenIds, stripHiddenText } from "@neore/ai/utils";
import { secretProviderName } from "@neore/backend/request-secret-limits";
import { mergeAttributes, Node } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Slice } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";

import { useHeldSecretsStore } from "@/features/chat/core/stores/held-secrets-store";

import { linesSlice } from "../paste-plain-text";

export interface SecretChipLabels {
    /** For a secret this page no longer holds. */
    gone: string;
    /** For one whose provider its prefix names. */
    providerKey: (provider: string) => string;
    /** What pressing the chip does, for a screen reader and the tooltip. */
    review: string;
    secret: string;
}

export interface SecretChipOptions {
    /**
     * Takes the secrets out of a pasted or dropped text, given the draft's text before the place it goes to; the text itself while that
     * is switched off, and `null` for one too long to read, which is not inserted.
     */
    holdText: (text: string, before: string) => string | null;
    /** A getter, so each read is in the current locale (the editor is not recreated on a locale switch). */
    labels: () => SecretChipLabels;
    /** Opens the review. */
    onReview: () => void;
}

/** Repaints each drawn chip's label, for chips drawn before a locale change. */
const repaints = new WeakMap<HTMLElement, () => void>();

export const refreshSecretChipLabels = (root: HTMLElement): void => {
    for (const chip of root.querySelectorAll<HTMLElement>(":scope [data-secret-chip]")) {
        repaints.get(chip)?.();
    }
};

const idOf = (node: ProseMirrorNode): string => String(node.attrs.id ?? "");
/** The chip's draft text: the token, never the value. */
const chipText = (node: ProseMirrorNode): string => secretToken(idOf(node));

/** The id a chip element carries: read from the element's own text, never an attribute a pasting page could fill unseen. */
const idIn = (element: HTMLElement): string => {
    const text = (element.textContent ?? "").trim();
    const [id] = secretTokenIds(text);

    return id !== undefined && secretToken(id) === text ? id : "";
};

/** The slice's text as the draft would read it: a leaf by its own text, a line break as one. */
const sliceText = ({ content }: Slice): string => content.textBetween(0, content.size, "\n", (leaf) => leaf.type.spec.leafText?.(leaf) ?? "\n");

const SecretChip = Node.create<SecretChipOptions>({
    addAttributes() {
        return {
            id: {
                default: "",
                parseHTML: idIn,
                // The token is the chip's text content (`renderHTML` below); nothing else carries it.
                renderHTML: () => {
                    return {};
                },
            },
        };
    },

    addNodeView() {
        const { labels, onReview } = this.options;

        return ({ node }) => {
            const id = idOf(node);
            const dom = document.createElement("span");
            const button = document.createElement("button");
            const paint = (): void => {
                const value = useHeldSecretsStore.getState().secrets[id];
                const { gone, providerKey, review, secret } = labels();
                const provider = value === undefined ? undefined : guessSecretProvider(value);
                const kind = provider === undefined ? secret : providerKey(secretProviderName(provider));

                button.textContent = `${value === undefined ? gone : kind} ${id}`;
                button.title = review;
            };

            dom.dataset.secretChip = "";
            dom.contentEditable = "false";
            dom.className = "mx-0.5 inline-flex items-center align-baseline";
            button.type = "button";
            // 44px on a touch screen (WCAG 2.5.5), the chip's own size on a pointer.
            button.className =
                "bg-muted text-foreground inline-flex items-center rounded-md border border-dashed px-1.5 py-0.5 text-xs hover:underline pointer-coarse:min-h-11";
            button.addEventListener("click", () => onReview());
            paint();
            repaints.set(dom, paint);
            dom.appendChild(button);

            const unsubscribe = useHeldSecretsStore.subscribe(paint);

            // Keys and clicks on the button are its own: Enter on it opens the review instead of sending the draft.
            return {
                destroy: unsubscribe,
                dom,
                stopEvent: (event: Event) => event.target instanceof globalThis.Node && button.contains(event.target),
            };
        };
    },

    addProseMirrorPlugins() {
        const { holdText } = this.options;
        // Where a drop lands; a paste goes to the selection.
        const drop: { at: number | undefined } = { at: undefined };

        return [
            new Plugin({
                key: new PluginKey("secretChip"),
                props: {
                    handleDOMEvents: {
                        drop: (view, event) => {
                            drop.at = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos;

                            return false;
                        },
                        paste: () => {
                            drop.at = undefined;

                            return false;
                        },
                    },
                    transformPasted: (slice, view) => {
                        const { doc, schema, selection } = view.state;
                        const before = doc.textBetween(0, Math.min(drop.at ?? selection.from, doc.content.size), "\n");
                        // Read without the hidden characters the draft drops: one inside a key would keep the detector from seeing it.
                        const { text } = stripHiddenText(sliceText(slice));
                        const safe = holdText(text, before);

                        drop.at = undefined;

                        if (safe === null) {
                            return Slice.empty;
                        }

                        return safe === text ? slice : linesSlice(schema, safe);
                    },
                },
            }),
        ];
    },

    addOptions() {
        return {
            holdText: (text) => text,
            labels: () => {
                return { gone: "Secret no longer held", providerKey: (provider) => `${provider} API key`, review: "Review the secret", secret: "Secret" };
            },
            onReview: () => undefined,
        };
    },

    atom: true,

    // The token as leaf text, so `doc.textBetween` (cursor and paste offsets) counts the same text the draft holds.
    extendNodeSchema(extension) {
        return extension.name === "secretChip" ? { leafText: chipText } : {};
    },

    group: "inline",

    inline: true,

    name: "secretChip",

    parseHTML() {
        return [
            {
                getAttrs: (element) => (idIn(element) === "" ? false : null),
                tag: "span[data-secret-chip]",
            },
        ];
    },

    renderHTML({ HTMLAttributes, node }) {
        return ["span", mergeAttributes(HTMLAttributes, { "data-secret-chip": "" }), chipText(node)];
    },

    renderText({ node }) {
        return chipText(node);
    },

    selectable: true,
});

export default SecretChip;
