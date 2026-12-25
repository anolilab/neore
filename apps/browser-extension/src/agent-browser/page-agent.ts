/* eslint-disable e18e/prefer-static-regex -- `pageAgent` is serialised into the page (see below): a module-scope regex would be undefined there */
/**
 * The one script an agent's call runs in a page (`docs/agents/extension-agent-browser.md`, rules 5 to 8). `chrome.scripting.executeScript({ func })`
 * serialises it, so it is self-contained: no import, no helper outside, no closure. It runs in the extension's isolated world of the main frame, where the
 * page's own code cannot see or replace what it uses, for the length of one command. It leaves one thing behind in that world: which element each number of
 * the last reading stands for.
 */

/** An element the agent can name. */
export interface PageElement {
    /** Where a link leads; whether a switch is on. */
    detail: string;
    name: string;
    role: string;
}

export type PageStep =
    | { do: "click"; ref: number }
    | { direction: "down" | "up"; do: "scroll" }
    | { do: "select"; option: string; ref: number }
    | { do: "type"; ref: number; submit: boolean; text: string };

export type PageCommand =
    /** The page as text, with a number before each element that can be used. Starts the numbers over. */
    | { do: "read"; maxChars: number }
    /** What the named elements are now, to word a question. Changes nothing. */
    | { do: "look"; document: string; refs: number[] }
    /** One step, on the element only if it is still the one that was shown. */
    | { do: "step"; document: string; expect?: PageElement; step: PageStep };

export type PageAnswer =
    | { document: string; ok: true; text: string; title: string }
    | { elements: (PageElement | null)[]; ok: true }
    | { ok: true }
    | { ok: false; reason: "changed" | "covered" | "download" | "no-option" | "not-allowed" | "stale" };

export function pageAgent(command: PageCommand): PageAnswer {
    interface Kept {
        elements: Map<number, Element>;
        id: string;
    }

    const world = globalThis as typeof globalThis & { neoreAgentPage?: Kept };
    const HIDDEN_TAGS = new Set([
        "AUDIO",
        "CANVAS",
        "EMBED",
        "HEAD",
        "IFRAME",
        "MAP",
        "META",
        "NOSCRIPT",
        "OBJECT",
        "SCRIPT",
        "STYLE",
        "SVG",
        "TEMPLATE",
        "VIDEO",
    ]);
    const BLOCKS = new Set([
        "ADDRESS",
        "ARTICLE",
        "ASIDE",
        "BLOCKQUOTE",
        "DD",
        "DETAILS",
        "DIALOG",
        "DIV",
        "DL",
        "DT",
        "FIELDSET",
        "FIGCAPTION",
        "FIGURE",
        "FOOTER",
        "FORM",
        "H1",
        "H2",
        "H3",
        "H4",
        "H5",
        "H6",
        "HEADER",
        "HR",
        "LI",
        "MAIN",
        "NAV",
        "OL",
        "P",
        "PRE",
        "SECTION",
        "TABLE",
        "TR",
        "UL",
    ]);
    const USABLE_ROLES = new Set([
        "button",
        "checkbox",
        "combobox",
        "link",
        "menuitem",
        "menuitemcheckbox",
        "menuitemradio",
        "option",
        "radio",
        "searchbox",
        "switch",
        "tab",
        "textbox",
    ]);

    const clean = (text: string | null | undefined, max: number): string => {
        const plain = (text ?? "").replaceAll(/\s+/g, " ").trim();

        return plain.length > max ? `${plain.slice(0, max)}…` : plain;
    };

    const isVisible = (element: Element): boolean => {
        const style = getComputedStyle(element);

        return style.display !== "none" && style.visibility !== "hidden" && style.visibility !== "collapse" && Number(style.opacity) !== 0;
    };

    const isField = (element: Element): element is HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement =>
        element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement;

    /** The words that name a field, for its name and for telling a secret one. */
    const labelOf = (element: Element): string => {
        const by = (element.getAttribute("aria-labelledby") ?? "")
            .split(/\s+/)
            .map((id) => (id === "" ? "" : (element.ownerDocument.getElementById(id)?.textContent ?? "")))
            .join(" ");
        const labels = isField(element) ? [...(element.labels ?? [])].map((label) => label.textContent ?? "").join(" ") : "";

        return (
            [element.getAttribute("aria-label"), by, labels, element.getAttribute("placeholder"), element.getAttribute("title")].find(
                (text) => clean(text, 10) !== "",
            ) ?? ""
        );
    };

    /** A field for a password, a code or a card, and one for a file: never offered, never typed into. Any doubt counts. */
    const isSecret = (element: Element): boolean => {
        if (!isField(element)) {
            return false;
        }

        if (element instanceof HTMLInputElement && ["file", "hidden", "password"].includes(element.type)) {
            return true;
        }

        const hints = [element.autocomplete, element.name, element.id, element.getAttribute("data-testid"), labelOf(element)].map((hint) => clean(hint, 300));

        // "Code" alone is a one-time code; "postal code" is not.
        return hints.some(
            (hint) =>
                /^\W*code\W*$/i.test(hint) ||
                /pass(?:word|wort|code|phrase)|contrase|mot de passe|senha|\botp\b|one.?time|\b2fa\b|\bmfa\b|totp|(?:verif\w*|security|auth\w*|login|sms|access).?code|\bpin\b|\bcc-|card.?(?:num|no\b|code|cvc|cvv)|\bcv[cv]2?\b|\biban\b|\bssn\b|secret|\btoken\b|api.?key/i.test(
                    hint,
                ),
        );
    };

    const roleOf = (element: Element): string | undefined => {
        const role = (element.getAttribute("role") ?? "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";

        if (element instanceof HTMLAnchorElement && element.hasAttribute("href")) {
            return "link";
        }

        if (element instanceof HTMLButtonElement || element.tagName === "SUMMARY") {
            return USABLE_ROLES.has(role) ? role : "button";
        }

        if (element instanceof HTMLInputElement) {
            if (["button", "image", "reset", "submit"].includes(element.type)) {
                return "button";
            }

            return ["checkbox", "radio"].includes(element.type) ? element.type : "textbox";
        }

        if (
            element instanceof HTMLTextAreaElement ||
            (element instanceof HTMLElement && element.isContentEditable && element.parentElement?.isContentEditable !== true)
        ) {
            return "textbox";
        }

        if (element instanceof HTMLSelectElement) {
            return "listbox";
        }

        return USABLE_ROLES.has(role) ? role : undefined;
    };

    const describe = (element: Element): PageElement | null => {
        const role = roleOf(element);

        if (role === undefined || !element.isConnected || isSecret(element) || (isField(element) && element.disabled)) {
            return null;
        }

        const isButtonInput = element instanceof HTMLInputElement && role === "button";
        const isText = role === "textbox" || role === "searchbox" || role === "listbox" || role === "combobox";
        // What a field holds is the person's: only its label names it. A button's value is its caption.
        const own = isButtonInput ? element.value || element.alt : isText ? "" : ((element as HTMLElement).innerText ?? element.textContent);
        const image = element.querySelector("img[alt], svg title");
        const name = clean(labelOf(element), 200) || clean(own, 200) || clean(image instanceof HTMLImageElement ? image.alt : image?.textContent, 200);
        let detail = "";

        if (element instanceof HTMLAnchorElement) {
            detail = element.href;
        } else if (element instanceof HTMLInputElement && ["checkbox", "radio"].includes(role)) {
            detail = element.checked ? "on" : "off";
        } else if (element.hasAttribute("aria-checked")) {
            detail = element.getAttribute("aria-checked") === "true" ? "on" : "off";
        }

        return { detail, name, role };
    };

    if (command.do === "read") {
        const kept: Kept = { elements: new Map(), id: crypto.randomUUID() };
        const lines: string[] = [];
        let line = "";
        let size = 0;

        const flush = () => {
            const text = line.replaceAll(/\s+/g, " ").trim();

            line = "";

            if (text !== "" && size < command.maxChars) {
                lines.push(text);
                size += text.length + 1;
            }
        };

        const walk = (node: Node): void => {
            if (size >= command.maxChars) {
                return;
            }

            if (node instanceof Text) {
                line += node.data;

                return;
            }

            if (!(node instanceof Element) || HIDDEN_TAGS.has(node.tagName.toUpperCase()) || node.getAttribute("aria-hidden") === "true" || !isVisible(node)) {
                return;
            }

            const role = roleOf(node);

            if (role !== undefined) {
                const element = describe(node);

                flush();

                if (element === null) {
                    line = isSecret(node) ? "(a field for a secret, not shown)" : "(not usable now)";
                } else {
                    const ref = kept.elements.size + 1;

                    kept.elements.set(ref, node);

                    const isFilled = isField(node) && !(node instanceof HTMLSelectElement) && role === "textbox" && node.value !== "";
                    const state = element.role === "link" || element.detail === "" ? "" : `, ${element.detail}`;

                    line = `[${String(ref)}] ${element.role} "${element.name.replaceAll('"', "'")}"${state}${isFilled ? ", has text" : ""}`;

                    if (node instanceof HTMLSelectElement) {
                        line += `, options: ${[...node.options]
                            .slice(0, 30)
                            .map((option) => clean(option.label, 60))
                            .join(" | ")}`;
                    }
                }

                flush();

                return;
            }

            // The text of a field that is not usable is the person's too.
            if (isField(node)) {
                return;
            }

            if (node.tagName === "BR") {
                flush();

                return;
            }

            const isBlock = BLOCKS.has(node.tagName);

            if (isBlock) {
                flush();
            }

            if (/^H[1-6]$/.test(node.tagName)) {
                line += `${"#".repeat(Number(node.tagName[1]))} `;
            } else if (node.tagName === "LI") {
                line += "- ";
            }

            for (const child of (node.shadowRoot ?? node).childNodes) {
                walk(child);
            }

            if (isBlock) {
                flush();
            } else if (node.tagName === "TD" || node.tagName === "TH") {
                line += " | ";
            }
        };

        walk(document.body ?? document.documentElement);
        flush();
        world.neoreAgentPage = kept;

        const text = lines.join("\n");

        return {
            document: kept.id,
            ok: true,
            text: text.length > command.maxChars ? `${text.slice(0, command.maxChars)}\n(the page goes on)` : text,
            title: clean(document.title, 200),
        };
    }

    const kept = world.neoreAgentPage;

    // Another document, or read again since: the numbers mean something else.
    if (kept?.id !== command.document) {
        return { ok: false, reason: "stale" };
    }

    if (command.do === "look") {
        return {
            elements: command.refs.map((ref) => {
                const element = kept.elements.get(ref);

                return element === undefined || !isVisible(element) ? null : describe(element);
            }),
            ok: true,
        };
    }

    const { expect, step } = command;

    if (step.do === "scroll") {
        globalThis.scrollBy({ behavior: "instant", top: (step.direction === "down" ? 1 : -1) * globalThis.innerHeight * 0.8 });

        return { ok: true };
    }

    const element = kept.elements.get(step.ref);
    const now = element === undefined || !isVisible(element) ? null : describe(element);

    if (element === undefined || now === null || expect === undefined || now.role !== expect.role || now.name !== expect.name || now.detail !== expect.detail) {
        return { ok: false, reason: "changed" };
    }

    element.scrollIntoView({ behavior: "instant", block: "center", inline: "center" });

    const box = element.getBoundingClientRect();
    const root = element.getRootNode() as Document | ShadowRoot;
    const top = root.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2);
    const labels = isField(element) ? [...(element.labels ?? [])] : [];

    // What the person would click here is this element, a part of it, or its own label. Anything else on top means they would not.
    if (
        box.width === 0 ||
        box.height === 0 ||
        top === null ||
        !(element.contains(top) || top.contains(element) || labels.some((label) => label.contains(top)))
    ) {
        return { ok: false, reason: "covered" };
    }

    const changed = () => {
        element.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
        element.dispatchEvent(new Event("change", { bubbles: true }));
    };

    if (step.do === "click") {
        if (element instanceof HTMLAnchorElement) {
            if (element.hasAttribute("download")) {
                return { ok: false, reason: "download" };
            }

            // It would open a tab that is not the agent's: the same address, here.
            if (element.target !== "" && element.target !== "_self" && /^https?:$/.test(element.protocol)) {
                globalThis.location.assign(element.href);

                return { ok: true };
            }
        }

        (element as HTMLElement).focus({ preventScroll: true });
        (element as HTMLElement).click();

        return { ok: true };
    }

    if (step.do === "select") {
        const option =
            element instanceof HTMLSelectElement
                ? [...element.options].find((one) => clean(one.label, 60) === clean(step.option, 60) && !one.disabled)
                : undefined;

        if (!(element instanceof HTMLSelectElement) || option === undefined) {
            return { ok: false, reason: "no-option" };
        }

        element.value = option.value;
        changed();

        return { ok: true };
    }

    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
        if (element.readOnly) {
            return { ok: false, reason: "not-allowed" };
        }

        // The page's framework may have put its own setter on the element: the browser's own tells it of the change.
        const prototype = element instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;

        element.focus({ preventScroll: true });
        Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(element, step.text);
        changed();

        if (step.submit) {
            if (element.form) {
                element.form.requestSubmit();
            } else {
                for (const type of ["keydown", "keypress", "keyup"]) {
                    element.dispatchEvent(new KeyboardEvent(type, { bubbles: true, cancelable: true, code: "Enter", composed: true, key: "Enter" }));
                }
            }
        }

        return { ok: true };
    }

    if (element instanceof HTMLElement && element.isContentEditable) {
        element.focus({ preventScroll: true });
        globalThis.getSelection()?.selectAllChildren(element);
        // The one way to type into an editor that tells the editor of it.
        // eslint-disable-next-line @typescript-eslint/no-deprecated, sonarjs/deprecation -- nothing replaces it
        document.execCommand("insertText", false, step.text);

        return { ok: true };
    }

    return { ok: false, reason: "not-allowed" };
}
