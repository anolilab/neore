/* eslint-disable e18e/prefer-static-regex, no-restricted-globals, unicorn/no-unnecessary-global-this -- `pageAgent` is serialised into the page (see below): a module-scope regex would be undefined there, and the page's own globals are what it is about */

/**
 * The one script an agent's call runs in a page (`docs/agents/extension-agent-browser.md`, rules 5 to 8). `chrome.scripting.executeScript({ func })`
 * serialises it, so it is self-contained: no import, no helper outside, no closure. It runs in the extension's isolated world of the main frame, where the
 * page's own code cannot see or replace what it uses, for the length of one command. It leaves one thing behind in that world: which element each number of
 * the last reading stands for.
 */

/** An element the agent can name, as a question words it. A step is done only while every part of it is still the same. */
export interface PageElement {
    /** Where a link leads; whether a switch is on. */
    detail: string;
    /** A text field that holds something: typing replaces it. */
    filled: boolean;
    name: string;
    /** The words around it, which tell one row's “Archive” from the next one's. Empty for a link to another address. */
    near: string;
    role: string;
    /** Where its form goes, when that is not this page's own host. */
    sendsTo: string;
    /** A text field that can send a form. */
    submits: boolean;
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
    | { address: string; document: string; ok: true; text: string; title: string }
    | { elements: (PageElement | null)[]; ok: true }
    | { ok: true }
    | { ok: false; reason: "ambiguous" | "changed" | "covered" | "download" | "new-tab" | "no-option" | "not-allowed" | "stale" };

export function pageAgent(command: PageCommand): PageAnswer {
    interface Kept {
        address: string;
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

    /** Whether the browser draws it at all. */
    const isVisible = (element: Element): boolean => {
        const style = getComputedStyle(element);

        if (
            style.display === "none" ||
            style.visibility === "hidden" ||
            style.visibility === "collapse" ||
            Number(style.opacity) === 0 ||
            style.getPropertyValue("content-visibility") === "hidden" ||
            element.getAttribute("aria-hidden") === "true"
        ) {
            return false;
        }

        // It knows a closed `<details>` and what an ancestor hides. An element without a box of its own is none it can tell of.
        return (
            style.display === "contents" ||
            typeof element.checkVisibility !== "function" ||
            element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
        );
    };

    /** Drawn where nobody sees it: cut to nothing, or outside the page. */
    const isOutOfSight = (element: Element): boolean => {
        const style = getComputedStyle(element);

        if (style.display === "contents") {
            return false;
        }

        const box = element.getBoundingClientRect();
        const cuts = (overflow: string) => overflow === "hidden" || overflow === "clip";

        if ((box.width <= 1 && cuts(style.overflowX)) || (box.height <= 1 && cuts(style.overflowY))) {
            return true;
        }

        return (
            box.width > 0 &&
            box.height > 0 &&
            (box.right + scrollX <= 0 || box.bottom + scrollY <= 0 || box.left + scrollX >= Math.max(document.documentElement.scrollWidth, innerWidth))
        );
    };

    /** Letters without a size or a colour. A colour that is transparent for a gradient behind the letters is one. */
    const hasUnseenText = (element: Element): boolean => {
        const style = getComputedStyle(element);
        const isClear = style.color === "transparent" || /^rgba\(.*,\s*0\)$|\/\s*0\)$/.test(style.color);

        return ["0", "0px"].includes(style.fontSize) || (isClear && !style.getPropertyValue("-webkit-background-clip").includes("text"));
    };

    /** What is drawn inside a node: its shadow tree, and in it the page's own nodes where a slot shows them. */
    const childrenOf = (node: Element): Node[] => {
        if (node instanceof HTMLSlotElement) {
            return node.assignedNodes({ flatten: true });
        }

        // A closed one shows its summary only.
        if (node instanceof HTMLDetailsElement && !node.open) {
            return [...node.children].filter((child) => child.tagName === "SUMMARY").slice(0, 1);
        }

        return [...(node.shadowRoot ?? node).childNodes];
    };

    const isEditor = (element: Element): element is HTMLElement => element instanceof HTMLElement && element.isContentEditable;

    const isField = (element: Element): element is HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement =>
        element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement || element instanceof HTMLSelectElement;

    /**
     * The words of a node as they are drawn, never what a field holds. `stop` may put other words in a node's
     * place.
     */
    const wordsOf = (root: Node, stop: (element: Element) => string | undefined = () => undefined): string => {
        const words: string[] = [];
        const collect = (node: Node): void => {
            if (node instanceof Text) {
                words.push(node.data);

                return;
            }

            if (!(node instanceof Element) || HIDDEN_TAGS.has(node.tagName.toUpperCase())) {
                return;
            }

            const instead = stop(node);

            if (instead !== undefined) {
                words.push(instead);

                return;
            }

            if (isField(node) || isEditor(node) || !isVisible(node)) {
                return;
            }

            const gap = BLOCKS.has(node.tagName) || ["BR", "TD", "TH"].includes(node.tagName) ? " " : "";

            words.push(gap);

            for (const child of childrenOf(node)) {
                collect(child);
            }

            words.push(gap);
        };

        collect(root);

        return words.join("");
    };

    const labelledBy = (element: Element, attribute: string): Element[] =>
        // eslint-disable-next-line unicorn/prefer-query-selector -- an id of the page can hold any character
        (element.getAttribute(attribute) ?? "").split(/\s+/).flatMap((id) => (id === "" ? [] : (element.ownerDocument.getElementById(id) ?? [])));

    /** The words that name a field. */
    const labelOf = (element: Element): string => {
        const labels = isField(element) ? [...(element.labels ?? [])] : [];

        return (
            [
                element.getAttribute("aria-label"),
                labelledBy(element, "aria-labelledby")
                    .map((label) => wordsOf(label))
                    .join(" "),
                labels.map((label) => wordsOf(label)).join(" "),
                element.getAttribute("placeholder"),
                element.getAttribute("aria-placeholder"),
                element.getAttribute("title"),
            ].find((text) => clean(text, 10) !== "") ?? ""
        );
    };

    const parentOf = (element: Element): Element | null => {
        const root = element.getRootNode();

        return element.assignedSlot ?? element.parentElement ?? (root instanceof ShadowRoot ? root.host : null);
    };

    /**
     * The words nearest to an element: of the smallest thing around it that says more than its own name, without the other buttons and fields there. The
     * end of what stands before it, and the start of what stands after.
     */
    const nearOf = (element: Element, name: string): string => {
        const place = "\u{0}";

        for (let around = parentOf(element); around !== null && around !== document.documentElement; around = parentOf(around)) {
            const [before = "", after = ""] = wordsOf(around, (node) => {
                if (node === element) {
                    return place;
                }

                const role = roleOf(node);

                // Nor what nobody sees: the person would be told it stands there.
                return (role === undefined || role === "link") && !isOutOfSight(node) && !hasUnseenText(node) ? undefined : " ";
            })
                .split(place)
                .map((part) => part.replaceAll(/\s+/g, " ").trim());

            if ((before !== "" || after !== "") && (name === "" || (before !== name && after !== name))) {
                // Loose on the page, only the closest words say something of it.
                const reach = around === document.body ? 80 : 160;
                const start = before.length > reach ? `…${before.slice(-reach)}` : before;
                const room = start === "" ? reach : 60;
                const end = after.length > room ? `${after.slice(0, room)}…` : after;

                return [start, end].filter((part) => part !== "").join(" … ");
            }
        }

        return "";
    };

    /** A field for a password, a code or a card, and one for a file: never offered, never typed into. Any doubt counts. */
    const isSecret = (element: Element): boolean => {
        const field = isField(element) ? element : undefined;

        if (field === undefined && !isEditor(element) && !/^(?:combobox|searchbox|textbox)$/i.test((element.getAttribute("role") ?? "").trim())) {
            return false;
        }

        if (field instanceof HTMLInputElement && ["file", "hidden", "password"].includes(field.type)) {
            return true;
        }

        // Dots instead of letters, and the boxes that take one digit of a code each.
        if (
            !["", "none"].includes(getComputedStyle(element).getPropertyValue("-webkit-text-security")) ||
            (field instanceof HTMLInputElement && field.maxLength === 1)
        ) {
            return true;
        }

        const labels = [
            element.getAttribute("aria-label"),
            element.getAttribute("placeholder"),
            element.getAttribute("aria-placeholder"),
            element.getAttribute("title"),
            ...[...labelledBy(element, "aria-labelledby"), ...labelledBy(element, "aria-describedby"), ...(field?.labels ?? [])].map(
                (label) => label.textContent,
            ),
        ];
        const hasLabel = labels.some((label) => clean(label, 10) !== "");
        const hints = [
            field?.getAttribute("autocomplete"),
            element.getAttribute("name"),
            element.id,
            (element as HTMLElement).dataset.testid,
            ...labels,
            // A field nobody labelled is what the words beside it say.
            hasLabel ? "" : nearOf(element, ""),
        ]
            .map((hint) =>
                clean(hint, 300)
                    .replaceAll(/([a-z\d])([A-Z])/g, "$1 $2")
                    .replaceAll(/[_\-.:[\]]+/g, " ")
                    .toLowerCase(),
            )
            .join(" | ");

        const words = [
            // Passwords
            "passw",
            "passcode",
            "passphrase",
            "kennwort",
            "contrase",
            "senha",
            "hasło",
            "haslo",
            "parola d'ordine",
            "パスワード",
            "暗証",
            "密码",
            "密碼",
            "口令",
            // One-time codes
            "one time",
            "onetime",
            "einmal",
            "usage unique",
            "uso único",
            "uso unico",
            "monouso",
            "jednorazow",
            "ワンタイム",
            "認証",
            "確認コード",
            "验证码",
            "驗證碼",
            "校验码",
            "动态码",
            "一次性",
            // What gives an account back
            "recovery",
            "backup key",
            "wiederherstell",
            "récupération",
            "recuperation",
            "recuperaci",
            "recuperaç",
            "recuperac",
            "recupero",
            "odzyskiw",
            "回復",
            "リカバリ",
            "恢复",
            // Keys
            "seed phrase",
            "mnemonic",
            "secret",
            "geheim",
            "segreto",
            "segredo",
            "tajn",
            "api key",
            "apikey",
            "private key",
            "access key",
            "ssh key",
            "license key",
            "security key",
            "clé api",
            "clé priv",
            "秘密",
            "シークレット",
            "密钥",
            // Cards and accounts
            "card num",
            "cardnum",
            "card no",
            "card holder",
            "cardholder",
            "kartennummer",
            "kreditkart",
            "carte bancaire",
            "numéro de carte",
            "numero de carte",
            "numéro de la carte",
            "tarjeta",
            "cartão",
            "cartao",
            "carta di",
            "numero carta",
            "numero della carta",
            "numer karty",
            "social security",
            "カード番号",
            "卡号",
            "銀行卡",
            "银行卡",
            "security number",
            "prüfziffer",
            "prüfnummer",
        ];
        const wholeWords = [
            /\b(?:pass|passe|pwd|psw|otp|2fa|mfa|totp|token|pin|tan|cvc|cvv|cv2|csc|iban|ssn)\b/,
            /(?<!palabra )\bclave\b/,
            /\bcc (?:number|csc|exp|name|type)\b/,
            /\d ?(?:digit|stellig|chiffres|dígitos|cifre|cyfr|桁|位)/,
        ];

        // “Code” alone is a one-time code; “postal code” is not.
        const codes = ["code", "código", "codigo", "codice", "コード", "代码"];
        const otherCodes = [
            "post",
            "zip",
            "country",
            "länder",
            "laender",
            "país",
            "pais",
            "paese",
            "kraj",
            "郵便",
            "邮政",
            "国家",
            "source",
            "quell",
            "qr code",
            "bar code",
            "barcode",
            "promo",
            "coupon",
            "discount",
            "rabat",
            "gutschein",
            "voucher",
        ];
        const has = (list: string[]) => list.some((word) => hints.includes(word));
        const isCode = (has(codes) || /\bkod(?:u|em)?\b/.test(hints)) && !has(otherCodes) && !/\b(?:cap|pays|plz)\b/.test(hints);

        return isCode || has(words) || wholeWords.some((word) => word.test(hints));
    };

    const roleOf = (element: Element): string | undefined => {
        const role = (element.getAttribute("role") ?? "").trim().split(/\s+/, 1)[0]?.toLowerCase() ?? "";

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

        if (element instanceof HTMLTextAreaElement || (isEditor(element) && element.parentElement?.isContentEditable !== true)) {
            return "textbox";
        }

        if (element instanceof HTMLSelectElement) {
            return "listbox";
        }

        return USABLE_ROLES.has(role) ? role : undefined;
    };

    /** The form a button sends, or a field. */
    const formOf = (element: Element): HTMLFormElement | null => {
        const isSender =
            (element instanceof HTMLButtonElement && element.type === "submit") ||
            (element instanceof HTMLInputElement && !["button", "checkbox", "radio", "reset"].includes(element.type)) ||
            element instanceof HTMLTextAreaElement;

        return isSender ? element.form : null;
    };

    /** Read from the attributes: a page can put a field in the place of a form's own properties by its name. */
    const isElsewhere = (element: Element, submits: boolean): boolean => {
        const form = submits ? formOf(element) : null;
        const target =
            (form === null ? null : element.getAttribute("formtarget")) ??
            (form ?? element).getAttribute("target") ??
            document.querySelector("base[target]")?.getAttribute("target") ??
            "";

        return (form !== null || element instanceof HTMLAnchorElement) && !["", "_parent", "_self", "_top"].includes(target.toLowerCase());
    };

    const destinationOf = (element: Element): string => {
        const form = formOf(element);

        if (form === null || (element.getAttribute("formmethod") ?? form.getAttribute("method") ?? "").toLowerCase() === "dialog") {
            return "";
        }

        try {
            const { host, href, protocol } = new URL(element.getAttribute("formaction") || form.getAttribute("action") || location.href, document.baseURI);

            if (!/^https?:$/.test(protocol)) {
                return clean(href, 200);
            }

            return host === location.host ? "" : host;
        } catch {
            return "an address that cannot be read";
        }
    };

    const describe = (element: Element, withNear = true): PageElement | null => {
        const role = roleOf(element);

        if (role === undefined || !element.isConnected || isSecret(element) || (isField(element) && element.matches(":disabled"))) {
            return null;
        }

        const isButtonInput = element instanceof HTMLInputElement && role === "button";
        const isText = ["combobox", "listbox", "searchbox", "textbox"].includes(role);
        // What a field holds is the person's: only its label names it. A button's value is its caption.
        const spoken = isText
            ? ""
            : childrenOf(element)
                  .map((child) => wordsOf(child))
                  .join("");
        const own = isButtonInput ? element.value || element.alt : spoken;
        const image = element.querySelector(":scope img[alt], :scope svg title");
        const name = clean(labelOf(element), 200) || clean(own, 200) || clean(image instanceof HTMLImageElement ? image.alt : image?.textContent, 200);
        const isLink = element instanceof HTMLAnchorElement;
        const leadsAway = isLink && /^https?:$/.test(element.protocol) && element.href.split("#", 1)[0] !== location.href.split("#", 1)[0];
        let detail = "";

        if (isLink) {
            detail = element.href;
        } else if (element instanceof HTMLInputElement && ["checkbox", "radio"].includes(role)) {
            detail = element.checked ? "on" : "off";
        } else if (element.hasAttribute("aria-checked")) {
            detail = element.getAttribute("aria-checked") === "true" ? "on" : "off";
        }

        const isTyped = element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement;

        return {
            detail,
            filled:
                role === "textbox" &&
                (isTyped ? element.value !== "" : isEditor(element) && ((element.textContent ?? "").trim() !== "" || element.querySelector("img") !== null)),
            name,
            near: withNear && !leadsAway ? nearOf(element, name) : "",
            role,
            sendsTo: destinationOf(element),
            // Enter in a text area is a new line, and an editor's is the page's own.
            submits:
                role === "textbox" &&
                ((element instanceof HTMLInputElement && element.type !== "button") || (element instanceof HTMLTextAreaElement && element.form !== null)),
        };
    };

    if (command.do === "read") {
        const kept: Kept = { address: location.href, elements: new Map(), id: crypto.randomUUID() };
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

            if (!(node instanceof Element) || HIDDEN_TAGS.has(node.tagName.toUpperCase()) || !isVisible(node) || (!isField(node) && isOutOfSight(node))) {
                return;
            }

            const role = roleOf(node);

            if (role !== undefined) {
                const element = describe(node, false);

                flush();

                if (element === null) {
                    line = isSecret(node) ? "(a field for a secret, not shown)" : "(not usable now)";
                } else {
                    const ref = kept.elements.size + 1;

                    kept.elements.set(ref, node);

                    const state = element.role === "link" || element.detail === "" ? "" : `, ${element.detail}`;

                    line = `[${String(ref)}] ${element.role} "${element.name.replaceAll('"', "'")}"${state}${element.filled ? ", has text" : ""}`;

                    if (node instanceof HTMLSelectElement) {
                        const more = node.options.length > 30 ? ` | (${String(node.options.length - 30)} more)` : "";

                        line += `, options: ${[...node.options]
                            .slice(0, 30)
                            .map((option) => clean(option.label, 200))
                            .join(" | ")}${more}`;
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

            const isUnseen = hasUnseenText(node);

            for (const child of childrenOf(node)) {
                if (!(isUnseen && child instanceof Text)) {
                    walk(child);
                }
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
            address: location.href,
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

    // One document can show another page: an app that swaps its content changes the address, and its rows are drawn into the same elements.
    if (location.href !== kept.address) {
        return { ok: false, reason: command.do === "look" ? "stale" : "changed" };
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
        globalThis.scrollBy({ behavior: "instant", top: (step.direction === "down" ? 1 : -1) * innerHeight * 0.8 });

        return { ok: true };
    }

    const element = kept.elements.get(step.ref);
    const now = element === undefined || !isVisible(element) ? null : describe(element);

    if (
        element === undefined ||
        now === null ||
        expect === undefined ||
        (["detail", "filled", "name", "near", "role", "sendsTo", "submits"] as const).some((part) => now[part] !== expect[part])
    ) {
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

    if (step.do === "click") {
        if (element instanceof HTMLAnchorElement) {
            if (element.hasAttribute("download")) {
                return { ok: false, reason: "download" };
            }

            // It would open a tab that is not the agent's: the same address, here.
            if (isElsewhere(element, false) && /^https?:$/.test(element.protocol)) {
                location.assign(element.href);

                return { ok: true };
            }
        }

        if (isElsewhere(element, !now.submits)) {
            return { ok: false, reason: "new-tab" };
        }

        (element as HTMLElement).focus({ preventScroll: true });
        (element as HTMLElement).click();

        return { ok: true };
    }

    const changed = () => {
        element.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
        element.dispatchEvent(new Event("change", { bubbles: true }));
    };

    if (step.do === "select") {
        const plain = (label: string) => label.replaceAll(/\s+/g, " ").trim();
        // Whole labels: two that only begin alike are two options, and two that are alike cannot be told apart.
        const options =
            element instanceof HTMLSelectElement
                ? [...element.options].filter((one) => plain(one.label) === plain(step.option) && !one.matches(":disabled"))
                : [];
        const [option] = options;

        if (option === undefined || options.length > 1) {
            return { ok: false, reason: option === undefined ? "no-option" : "ambiguous" };
        }

        option.selected = true;
        changed();

        return { ok: true };
    }

    if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) {
        if (element.readOnly) {
            return { ok: false, reason: "not-allowed" };
        }

        if (step.submit && isElsewhere(element, true)) {
            return { ok: false, reason: "new-tab" };
        }

        // The page's framework may have put its own setter on the element: the browser's own tells it of the change.
        const prototype = element instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;

        element.focus({ preventScroll: true });
        Object.getOwnPropertyDescriptor(prototype, "value")?.set?.call(element, step.text);
        changed();

        if (step.submit) {
            if (element.form) {
                HTMLFormElement.prototype.requestSubmit.call(element.form);
            } else {
                for (const type of ["keydown", "keypress", "keyup"]) {
                    element.dispatchEvent(new KeyboardEvent(type, { bubbles: true, cancelable: true, code: "Enter", composed: true, key: "Enter" }));
                }
            }
        }

        return { ok: true };
    }

    if (isEditor(element) && !step.submit) {
        element.focus({ preventScroll: true });
        globalThis.getSelection()?.selectAllChildren(element);
        // The one way to type into an editor that tells the editor of it.

        document.execCommand("insertText", false, step.text);

        return { ok: true };
    }

    return { ok: false, reason: "not-allowed" };
}
