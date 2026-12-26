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
    /** `2 of 5`, when not even the words around it tell it from others of its name. */
    place: string;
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
    /** The page as text, with a number before each element that can be used. Starts the numbers over. Nothing of it when `address` is another page. */
    | { address?: string; do: "read"; maxChars: number }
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
        /** What each element of the question stood in, whole, and whether another one has its name. It stays in this world as well. */
        asked?: Map<Element, { isAlone: boolean; words: string }>;
        elements: Map<number, Element>;
        id: string;
        /** What the fields held when the person was asked, until the first step. It stays in this world: nobody is told. */
        state?: string;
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

        if (
            (box.width === 0 && box.height === 0 && element instanceof HTMLElement && element.offsetWidth > 0) ||
            /^(?:inset\((?:[5-9]\d|100)(?:\.\d+)?%|(?:circle|ellipse)\(0)/.test(style.clipPath) ||
            /^rect\(0(?:px)?,? 0(?:px)?,? 0(?:px)?,? 0(?:px)?\)$/.test(style.clip)
        ) {
            return true;
        }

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

        return (
            ["0", "0px"].includes(style.fontSize) ||
            Number(style.textIndent.replace("px", "")) < -500 ||
            (isClear && !style.getPropertyValue("-webkit-background-clip").includes("text"))
        );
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

            if (node instanceof HTMLImageElement) {
                words.push(` ${isVisible(node) ? node.alt : ""} `);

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

    /** What a control is called: its label, else its own words. */
    const nameOf = (element: Element, own?: string): string => {
        const spoken =
            own ??
            childrenOf(element)
                .map((child) => wordsOf(child))
                .join("");

        return clean(labelOf(element), 200) || clean(spoken, 200) || clean(element.querySelector(":scope svg title")?.textContent, 200);
    };

    /** The words before and after an element in something around it. `others` are of the same name: what stands beyond them is theirs. */
    const wordsAround = (around: Element, element: Element, others: ReadonlySet<Element>, withControls: boolean): [string, string] => {
        const place = "\u{0}";
        const border = "\u{1}";
        const [before = "", after = ""] = wordsOf(around, (node) => {
            if (node === element) {
                return place;
            }

            if (others.has(node)) {
                return border;
            }

            // Not what nobody sees: the person would be told it stands there.
            if (isOutOfSight(node) || hasUnseenText(node)) {
                return " ";
            }

            const role = roleOf(node);

            if (role === undefined || role === "link") {
                return undefined;
            }

            return withControls && !isField(node) && !isEditor(node) && !["combobox", "searchbox", "textbox"].includes(role) ? ` ${nameOf(node)} ` : " ";
        }).split(place);

        return [before.split(border).at(-1) ?? "", after.split(border, 1)[0] ?? ""].map((part) => part.replaceAll(/\s+/g, " ").trim()) as [string, string];
    };

    /** The closest words to a field nobody labelled, which are what it is for. */
    const closeWordsOf = (element: Element): string => {
        for (let around = parentOf(element); around !== null && around !== document.documentElement; around = parentOf(around)) {
            const [before, after] = wordsAround(around, element, new Set(), false);

            if (before !== "" || after !== "") {
                return `${before.slice(-80)} ${after.slice(0, 40)}`;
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

        // Dots instead of letters (the desktop app's browser panel has the same rule: `HAS_DOTS`), and the boxes that take one digit of a code each.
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
        const plain = (hint: string | null | undefined): string =>
            clean(hint, 300)
                .replaceAll(/([a-z\d])([A-Z])/g, "$1 $2")
                .replaceAll(/[_\-.:[\]]+/g, " ")
                .toLowerCase();
        // A field nobody labelled is what the words beside it say.
        const spoken = [...labels, hasLabel ? "" : closeWordsOf(element)].map((label) => plain(label));
        const technical = [field?.getAttribute("autocomplete"), element.getAttribute("name"), element.id, (element as HTMLElement).dataset.testid].map((hint) =>
            plain(hint),
        );
        const hints = [...spoken, ...technical].join(" | ");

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
            "security answer",
            "security question",
            "sicherheitsfrage",
            "sicherheitsantwort",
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
            "passkey",
            "zugangsnummer",
            "zugangsdaten",
            "zugangscode",
            "chave de acesso",
            "clave de acceso",
            "clé d'accès",
            "chiave di accesso",
            "klucz",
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
            "expiry",
            "expiration",
            "valid until",
            "valid thru",
            "gültig bis",
            "ablaufdatum",
            "caducidad",
            "validade",
            "scadenza",
            "data ważności",
            "有効期限",
            "有效期",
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
        const has = (hint: string, list: string[]) => list.some((word) => hint.includes(word));
        const isOtherCode = (hint: string) => has(hint, otherCodes) || /\b(?:cap|pays|plz)\b/.test(hint);
        const saysCode = (hint: string) => (has(hint, codes) || /\bkod(?:u|em)?\b/.test(hint)) && !isOtherCode(hint);
        // What the page calls it inside, `code`, is explained by a label that says “Postal code”, never the other way round.
        const isCode = spoken.some((hint) => saysCode(hint)) || (spoken.every((hint) => !isOtherCode(hint)) && technical.some((hint) => saysCode(hint)));

        return isCode || has(hints, words) || wholeWords.some((word) => word.test(hints));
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

    const describe = (element: Element): PageElement | null => {
        const role = roleOf(element);

        if (role === undefined || !element.isConnected || isSecret(element) || (isField(element) && element.matches(":disabled"))) {
            return null;
        }

        const isButtonInput = element instanceof HTMLInputElement && role === "button";
        const isText = ["combobox", "listbox", "searchbox", "textbox"].includes(role);
        // What a field holds is the person's: only its label names it. A button's value is its caption.
        const caption = isButtonInput ? element.value || element.alt : undefined;
        const name = nameOf(element, isText ? "" : caption);
        const isLink = element instanceof HTMLAnchorElement;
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
            near: "",
            place: "",
            role,
            sendsTo: destinationOf(element),
            // Enter in a text area is a new line, and an editor's is the page's own.
            submits:
                role === "textbox" &&
                ((element instanceof HTMLInputElement && element.type !== "button") || (element instanceof HTMLTextAreaElement && element.form !== null)),
        };
    };

    if (command.do === "read") {
        // What follows `#` is a place in the page.
        if (command.address !== undefined && command.address.split("#", 1)[0] !== location.href.split("#", 1)[0]) {
            return { ok: false, reason: "stale" };
        }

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
                const element = describe(node);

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

    /** Elements as a question words them, among all the agent was shown. For one command: what is worked out once is kept as long. */
    const createPlaces = (elements: ReadonlyMap<number, Element>) => {
        // eslint-disable-next-line unicorn/prefer-iterator-to-array -- newer than the oldest browser this runs in
        const all = [...elements.values()];
        const described = new Map(all.map((one) => [one, one.isConnected && isVisible(one) ? describe(one) : null]));
        const alikeOf = (found: PageElement) =>
            all.filter((one) => {
                const other = described.get(one);

                return other?.role === found.role && other.name === found.name;
            });

        /** The row of each of several alike: the largest thing around it with none of the others in it, or the element itself in a flat list. */
        const rowsOf = (alike: Element[]): Map<Element, Element> => {
            const held = new Map<Element, number>();

            for (const one of alike) {
                for (let outer: Element | null = one; outer !== null; outer = parentOf(outer)) {
                    held.set(outer, (held.get(outer) ?? 0) + 1);
                }
            }

            return new Map(
                alike.map((one) => {
                    let row = one;

                    for (let outer = parentOf(one); outer !== null && held.get(outer) === 1; outer = parentOf(outer)) {
                        row = outer;
                    }

                    return [one, row];
                }),
            );
        };

        /** The heading an element stands under: the last one before it, in the smallest thing around it that has one, and none of another's row. */
        const headingOf = (element: Element, rows: ReadonlyMap<Element, Element>): string => {
            const isOfAnother = (heading: Element): boolean => {
                for (const [one, row] of rows) {
                    if (one !== element && row.contains(heading)) {
                        return true;
                    }
                }

                return false;
            };

            for (let around = parentOf(element); around !== null; around = parentOf(around)) {
                const above = [...around.querySelectorAll(":scope h1, :scope h2, :scope h3, :scope h4, :scope h5, :scope h6, :scope [role=heading]")].findLast(
                    (heading) =>
                        // eslint-disable-next-line no-bitwise -- the answer is a set of bits
                        (heading.compareDocumentPosition(element) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 &&
                        !heading.contains(element) &&
                        // One of another section or row is not above this element, only before it.
                        heading
                            .closest("article, aside, dialog, fieldset, form, li, section, tr, [role=dialog], [role=listitem], [role=row]")
                            ?.contains(element) !== false &&
                        !isOfAnother(heading) &&
                        isVisible(heading),
                );
                const text = above === undefined ? "" : clean(wordsOf(above), 200);

                if (text !== "") {
                    return text;
                }
            }

            return "";
        };

        /**
         * The words that tell an element from others and say what it is about, whole: of its own row when others have its name, else of the row, form, dialog
         * or section it is in, or of the smallest thing around it that says enough. With the heading above. Never what a field holds.
         */
        const wordsFor = (element: Element, name: string, rows: ReadonlyMap<Element, Element>): string => {
            const others = new Set(rows.keys());

            others.delete(element);

            const row = rows.get(element);
            let around = row === undefined || row === element ? parentOf(element) : row;
            let words: [string, string] = ["", ""];

            if (others.size > 0) {
                words = around === null ? words : wordsAround(around, element, others, true);
            } else {
                // A row and a dialog are about one thing, however little they say.
                const own = "dialog, li, tr, [role=dialog], [role=alertdialog], [role=listitem], [role=row]";
                const whole = `form, section, article, ${own}`;

                around = parentOf(element)?.closest(whole) ?? parentOf(element);

                for (; around !== null && around !== document.documentElement; around = parentOf(around)) {
                    words = wordsAround(around, element, others, true);

                    const said = words.join(" ").replace(name, "").trim().length;

                    if (said >= 200 || (said >= 40 && around.matches(whole)) || (said > 0 && around.matches(own))) {
                        break;
                    }
                }

                // Of the whole page only what is near: the rest of it goes on moving.
                if (around === null || [document.body, document.documentElement].includes(around as HTMLElement)) {
                    words = [words[0].slice(-1000), words[1].slice(0, 500)];
                }
            }

            const heading = headingOf(element, rows);

            return [words.some((part) => part.includes(heading)) ? "" : heading, ...words].filter((part) => part !== "").join(" … ");
        };

        /** Both ends of long words, where a row says who it is of and what it comes to. */
        const short = (words: string): string => (words.length > 1500 ? `${words.slice(0, 1000)} … ${words.slice(-480)}` : words);

        const wideOf = (element: Element): string => {
            const [before, after] = wordsAround(document.body, element, new Set(), true);

            return `${before.slice(-1000)} … ${after.slice(0, 500)}`;
        };

        const known = new Map<Element, { found: PageElement; isAlone: boolean; words: string } | null>();

        return (element: Element): { found: PageElement; isAlone: boolean; words: string } | null => {
            const before = known.get(element);

            if (before !== undefined) {
                return before;
            }

            const found = described.get(element) ?? null;
            const isFarLink =
                element instanceof HTMLAnchorElement && /^https?:$/.test(element.protocol) && element.href.split("#", 1)[0] !== location.href.split("#", 1)[0];

            if (found === null || isFarLink) {
                // A link to another address is told by that.
                const plain = found && { found, isAlone: true, words: "" };

                known.set(element, plain);

                return plain;
            }

            const alike = alikeOf(found);
            const rows = alike.length > 1 ? rowsOf(alike) : new Map<Element, Element>();
            const isMany = alike.length > 20;
            // Past a few, its number tells it in any case.
            const asked = isMany ? [element] : alike;
            const words = new Map(asked.map((one) => [one, wordsFor(one, found.name, rows)]));
            const isShared = (one: Element, own: string) => asked.some((other) => other !== one && words.get(other) === own);

            for (const one of asked) {
                const own = words.get(one) ?? "";
                const isTold = own !== "" && !isMany && !isShared(one, own);
                const place = alike.length === 1 || isTold ? "" : `${String(alike.indexOf(one) + 1)} of ${String(alike.length)}`;

                // A single one is compared by everything near it, whatever of that the card shows: what is paid can stand further off than the terms.
                const isAlone = alike.length === 1;

                known.set(one, {
                    found: { ...(described.get(one) ?? found), near: short(own), place },
                    isAlone,
                    words: isAlone ? `${own} | ${wideOf(one)}` : own,
                });
            }

            return known.get(element) ?? null;
        };
    };

    /** What the page's fields hold and what is ticked: a click on “Pay now” does with them what they say. Only compared, here. */
    const stateOf = (): string => {
        const states: unknown[] = [];
        const collect = (root: Document | ShadowRoot): void => {
            for (const element of root.querySelectorAll("*")) {
                if (element instanceof HTMLInputElement && ["checkbox", "radio"].includes(element.type)) {
                    states.push([element.checked, element.value]);
                } else if (element instanceof HTMLSelectElement) {
                    states.push([...element.selectedOptions].map((option) => [option.index, option.label, option.value]));
                } else if (isField(element)) {
                    states.push(element.value);
                } else if (isEditor(element) && element.parentElement?.isContentEditable !== true) {
                    states.push(element.textContent ?? "");
                }

                for (const mark of ["aria-checked", "aria-pressed", "aria-selected"]) {
                    if (element.hasAttribute(mark)) {
                        states.push(element.getAttribute(mark) ?? "");
                    }
                }

                if (element.shadowRoot !== null) {
                    collect(element.shadowRoot);
                }
            }
        };

        collect(document);

        return JSON.stringify(states);
    };

    if (command.do === "look") {
        const place = createPlaces(kept.elements);

        kept.state = stateOf();
        kept.asked = new Map();

        return {
            elements: command.refs.map((ref) => {
                const element = kept.elements.get(ref);
                const placed = element === undefined ? null : place(element);

                if (element !== undefined && placed !== null) {
                    kept.asked?.set(element, placed);
                }

                return placed?.found ?? null;
            }),
            ok: true,
        };
    }

    /** The seconds of a unit of time, in the languages the app has. */
    const secondsOf = (unit: string): number | undefined => {
        const units: ReadonlyArray<readonly [number, ReadonlyArray<string>]> = [
            [
                1,
                [
                    "s",
                    "sec",
                    "secs",
                    "second",
                    "seconds",
                    "sekunde",
                    "sekunden",
                    "seconde",
                    "secondes",
                    "segundo",
                    "segundos",
                    "secondi",
                    "sekund",
                    "sekundy",
                    "秒",
                ],
            ],
            [60, ["m", "min", "mins", "minute", "minutes", "minuten", "minuto", "minutos", "minuti", "minut", "minuty", "分", "分钟"]],
            [
                3600,
                [
                    "h",
                    "hr",
                    "hrs",
                    "hour",
                    "hours",
                    "std",
                    "stunde",
                    "stunden",
                    "heure",
                    "heures",
                    "hora",
                    "horas",
                    "ora",
                    "ore",
                    "godzin",
                    "godziny",
                    "時間",
                    "小时",
                ],
            ],
            [
                86_400,
                ["d", "day", "days", "tag", "tage", "tagen", "jour", "jours", "día", "días", "dia", "dias", "giorno", "giorni", "dzień", "dni", "日", "天"],
            ],
        ];

        return units.find(([, names]) => names.includes(unit.toLowerCase()))?.[0];
    };

    /**
     * Whether words still say the same. How long ago something was may grow while a question is open, by a little: another number tells another thing (the
     * backup of “300 days ago”), and any that is no such time counts in full (“1 day” of a pass is what is bought).
     */
    const isSaidStill = (before: string, now: string): boolean => {
        const read = (words: string) => {
            const ages: { age: number; unit: number }[] = [];
            const rest = words.replaceAll(/(?<!\d)(\d{1,6}) ?(\p{L}+)/gu, (all, count: string, word: string, at: number) => {
                // The mark of a time that passed stands before the number or after its unit, and sticks to it where no space parts words.
                const isPast =
                    word.endsWith("前") ||
                    /(?<!\p{L})(?:hace|há|il y a|vor) $/iu.test(words.slice(Math.max(0, at - 8), at)) ||
                    /^ (?:ago|atrás|fa|temu)(?!\p{L})/iu.test(words.slice(at + all.length));
                const seconds = isPast ? secondsOf(word.replace("前", "")) : undefined;

                if (seconds === undefined) {
                    return all;
                }

                ages.push({ age: Number(count) * seconds, unit: seconds });

                return "";
            });

            return { ages, rest };
        };
        const then = read(before);
        const later = read(now);

        return (
            then.rest === later.rest &&
            then.ages.length === later.ages.length &&
            later.ages.every(({ age, unit }, index) => {
                const grown = age - (then.ages[index]?.age ?? 0);

                return grown >= 0 && grown <= Math.max(600, unit);
            })
        );
    };

    /** Whether everything the question named still stands in what it stood in. */
    const isAsAsked = (places: ReturnType<typeof createPlaces>, asked: ReadonlyMap<Element, { words: string }>): boolean => {
        for (const [element, { words }] of asked) {
            if (!isSaidStill(words, places(element)?.words ?? "")) {
                return false;
            }
        }

        return true;
    };

    const { step } = command;

    const places = createPlaces(kept.elements);

    // While the person read the question everything had to stay as it was, for all of its steps and whatever the first one is. From then on the page changes by
    // the steps themselves.
    if (kept.state !== undefined && (kept.state !== stateOf() || !isAsAsked(places, kept.asked ?? new Map()))) {
        return { ok: false, reason: "changed" };
    }

    kept.state = undefined;

    if (step.do === "scroll") {
        globalThis.scrollBy({ behavior: "instant", top: (step.direction === "down" ? 1 : -1) * innerHeight * 0.8 });

        return { ok: true };
    }

    const { expect } = command;
    const element = kept.elements.get(step.ref);
    const placed = element === undefined ? null : places(element);
    const now = placed?.found;
    const asked = element === undefined ? undefined : kept.asked?.get(element);

    if (
        element === undefined ||
        placed === null ||
        now === undefined ||
        asked === undefined ||
        expect === undefined ||
        (["detail", "filled", "name", "role", "sendsTo", "submits"] as const).some((part) => now[part] !== expect[part]) ||
        // One of several alike is held to its own row through every step: a list moves up when a row of it goes.
        (!asked.isAlone && !isSaidStill(asked.words, placed.words)) ||
        // Told by its number alone, it is that one only while the number is the same.
        (expect.place !== "" && now.place !== expect.place)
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
