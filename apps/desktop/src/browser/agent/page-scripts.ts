/**
 * The scripts an agent's work runs in a page. They are fixed, and run in a world of their own: they see the page's elements and nothing the
 * page's scripts did to the language. `this` is an element.
 *
 * A page may change anything at any moment, and the browser sends a click or a key by what it last drew or was last told, which is a little
 * behind. So what must not be in the way is looked for over several drawn frames, not once.
 */

import { FIELDS, PLAIN_INPUTS } from "./covers.js";

/** The fields of a document as a selector: the list that covers pictures (`covers.ts`), so the words of a place and its picture cannot disagree. */
const FIELD_SELECTOR = [...FIELDS].map((kind) => (kind === "input" ? `input:not(${[...PLAIN_INPUTS].map((type) => `[type=${type}]`).join(", ")})` : kind)).join(", ");

/** Whether the page shows dots in place of what a node holds. */
const DOTTED = `const isDotted = (node) => !["", "none"].includes(getComputedStyle(node).getPropertyValue("-webkit-text-security"));`;

// eslint-disable-next-line no-secrets/no-secrets -- a script, not a credential
const HELPERS = `
    const isFrame = (node) => ["embed", "fencedframe", "frame", "iframe", "object"].includes(node?.localName);
    // What an animation may change without moving anything: colours and the like, and what every keyframe carries.
    const HARMLESS = /^(?:accentColor|background(?:Color|Image|Position|PositionX|PositionY|Size)?|border(?:Block|Bottom|Inline|Left|Right|Top)?(?:End|Start)?Color|boxShadow|caretColor|color|columnRuleColor|composite|computedOffset|easing|fill|offset|opacity|outline(?:Color|Offset|Style|Width)?|stroke(?:Dash(?:array|offset)|Width)?|text(?:Decoration(?:Color)?|EmphasisColor|FillColor|Shadow))$/;
    const isMoving = (animation) =>
        animation.playState === "running" &&
        (animation.effect?.getKeyframes?.() ?? [{ unknown: true }]).some((frame) => Object.keys(frame).some((name) => !HARMLESS.test(name)));
    const isStill = (node) => {
        for (let at = node; at; at = at.parentNode ?? at.host) {
            if (at.nodeType === 1 && at.getAnimations().some(isMoving)) { return false; }
        }
        return true;
    };
    const nextFrame = () => new Promise((resolve) => { requestAnimationFrame(resolve); setTimeout(resolve, 100); });
    const throughout = async (rounds, isFine) => {
        for (let round = 0; round < rounds; round += 1) {
            if (!(await isFine())) { return false; }
            // Not always at the start of a frame: a page that puts everything right for that moment is seen in another.
            await nextFrame();
            await new Promise((resolve) => { setTimeout(resolve, Math.random() * 12); });
        }
        return await isFine();
    };
    // Whether a click on the hit node is one on the element: it is that, inside it, or in its label. A frame inside it is another page.
    const belongs = (element, hit) => {
        if (!hit || isFrame(hit)) { return false; }
        for (let node = hit; node; node = node.parentNode ?? node.host) {
            if (node === element) { return true; }
        }
        return (hit.nodeType === 1 ? hit : hit.parentElement)?.closest("label")?.control === element;
    };
    const hasKeyboard = (element) => {
        const active = element.getRootNode().activeElement;
        return Boolean(active) && (active === element || (!isFrame(active) && element.contains(active)));
    };`;

/** Chooses the option by the words the page shows for it, and tells the page as a person's choice would. */
export const CHOOSE_OPTION = `function (wanted) {
    const fitting = [...(this.options ?? [])].filter((option) => option.label.trim() === wanted);
    const [option] = fitting;
    if (fitting.length !== 1 || option.disabled) { return false; }
    this.selectedIndex = option.index;
    this.dispatchEvent(new Event("input", { bubbles: true }));
    this.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
}`;

/** Whether the page shows dots in place of what the field holds. The browser hides that from the accessibility tree for a password field only. */
export const HAS_DOTS = `function () {${DOTTED} return isDotted(this); }`;

/** Waits until the page was drawn again, twice: once for what is under way, once with what just changed. */
export const DRAWN = `async function () {${HELPERS}
    await nextFrame();
    await nextFrame();
}`;

/** Whether what a click reaches is the element. */
export const IS_HIT = `function (hit) {${HELPERS}
    return belongs(this, hit);
}`;

/**
 * What is near the point in this document over some drawn frames: nothing (""), a frame that lies over the whole window ("cover"), or a frame that
 * is there or moves ("frame"), or the element, no longer where it was ("moved"). The element is the one to be clicked, or the frame it is in (\`isHolder\`), which has to stand still and unscaled
 * for the point to mean the same inside it.
 *
 * Each frame's place is read twice: as the document has it now, and as an observer of our own reports it, which is where it was drawn, after the
 * page's last chance to move it.
 */
export const IS_CLEAR = `async function (x, y, rounds, isHolder, ...frames) {${HELPERS}
    const found = { cover: false, moved: false };
    const { left: startLeft, top: startTop } = this.getBoundingClientRect();
    const isInPlace = () => {
        const { left, top } = this.getBoundingClientRect();
        found.moved ||= Math.abs(left - startLeft) > 1 || Math.abs(top - startTop) > 1;
        return !found.moved;
    };
    const isNear = ({ bottom, height, left, right, top, width }) => {
        const isOver = width > 0 && height > 0 && x >= left - 2 && x <= right + 2 && y >= top - 2 && y <= bottom + 2;
        found.cover ||= isOver && width >= innerWidth * 0.9 && height >= innerHeight * 0.9;
        return isOver;
    };
    const drawn = (frame) => new Promise((resolve) => {
        const observer = new IntersectionObserver((entries) => { observer.disconnect(); resolve(entries.at(-1).boundingClientRect); });
        observer.observe(frame);
        setTimeout(() => { observer.disconnect(); resolve(undefined); }, 300);
    });
    const others = frames.filter((frame) => frame !== this);
    const isPlain = () => {
        const { height, width } = this.getBoundingClientRect();
        return Math.abs(width - this.offsetWidth) <= 1 && Math.abs(height - this.offsetHeight) <= 1 && isStill(this);
    };
    const isClear = async () => {
        // The frame an element is in is hit by its box; what lies over the element in its own document is asked of that.
        const isOnTop = () => isHolder || belongs(this, this.getRootNode().elementFromPoint(x, y));
        const isFree = () => isInPlace() && isOnTop() && (!isHolder || isPlain()) && others.every((frame) => isStill(frame) && !isNear(frame.getBoundingClientRect()));
        if (!isFree()) { return false; }
        const places = await Promise.all(others.map(drawn));
        // No report: the page draws nothing now, or shows a picture of what it was (a view transition). A click would go by that picture.
        return places.every((place) => place !== undefined && !isNear(place)) && isFree();
    };
    if (await throughout(rounds, isClear)) { return ""; }
    if (found.moved) { return "moved"; }
    return found.cover ? "cover" : "frame";
}`;

/** Whether the element has the keyboard, and keeps it over some drawn frames. */
export const KEEPS_KEYBOARD = `async function (rounds) {${HELPERS}
    return await throughout(rounds, () => hasKeyboard(this));
}`;

/**
 * Replaces what the element holds, in one go: no key is sent that a frame could catch. The page is told as if it had been typed. Fields with
 * a control of their own (a date, a colour) take the value as a whole.
 */
export const REPLACE_TEXT = `function (text) {${HELPERS}
    if (!hasKeyboard(this)) { return false; }
    if (["color", "date", "datetime-local", "month", "range", "time", "week"].includes(this.type)) {
        this.value = text;
        this.dispatchEvent(new Event("input", { bubbles: true }));
        this.dispatchEvent(new Event("change", { bubbles: true }));
        return this.value === text || "format";
    }
    const { ownerDocument } = this;
    ownerDocument.execCommand("selectAll");
    return text === "" ? ownerDocument.execCommand("delete") || (this.value ?? this.textContent) === "" : ownerDocument.execCommand("insertText", false, text);
}`;

/** How large a document is: its elements, and its text with the names given in attributes. What a shadow root holds is not seen here. */
export const MEASURE = `(() => {
    const found = { elements: 0, text: document.documentElement?.textContent.length ?? 0 };
    for (const element of document.getElementsByTagName("*")) {
        found.elements += 1;
        for (const name of ["alt", "aria-label", "placeholder", "title", "value"]) { found.text += element.getAttribute(name)?.length ?? 0; }
    }
    return found;
})()`;

/**
 * What a person pointed at. `this` is the element under the place; with a box they drew (counted from the corner of `this`), it is the smallest
 * element around it that holds all of the box. Gives `element` and its `facts`: nothing but what is listed here, and never a value or an address.
 * `isPrivate`: a field or an editable part, in one, or holding text shown as dots, whose words can be what was filled in.
 * `isNamedFromOutside`: it or something in it takes words for its name from elsewhere in the page (a filled field, say).
 */
export const DESCRIBE = String.raw`function (x, y, width, height) {
    // A form answers to the names of its fields, also here: form.children is a field named "children". These read the node itself.
    const parentNodeOf = Object.getOwnPropertyDescriptor(Node.prototype, "parentNode").get;
    const parentElementOf = Object.getOwnPropertyDescriptor(Node.prototype, "parentElement").get;
    const parentOf = (node) => parentElementOf.call(node) ?? Node.prototype.getRootNode.call(node).host ?? null;
    const childrenOf = (node) => {
        const owner = node instanceof Element ? Element : node instanceof Document ? Document : DocumentFragment;
        return Object.getOwnPropertyDescriptor(owner.prototype, "children").get.call(node);
    };
    let element = this;
    if (width !== undefined) {
        const own = this.getBoundingClientRect();
        const left = own.x + x;
        const top = own.y + y;
        const holds = (box) => box.left <= left + 1 && box.top <= top + 1 && box.right >= left + width - 1 && box.bottom >= top + height - 1;
        while (!holds(element.getBoundingClientRect()) && parentOf(element)) { element = parentOf(element); }
    }
    ${DOTTED}
    const isField = (node) => node.matches("${FIELD_SELECTOR}") || node.isContentEditable === true;
    // The element, those around it, and those that name it.
    const labels = (element.getAttribute("aria-labelledby") ?? "").split(/\s+/).map((id) => element.getRootNode().getElementById?.(id)).filter(Boolean);
    let isPrivate = element.ownerDocument.designMode === "on" || labels.some((label) => isField(label) || label.querySelector("input, select, textarea, [contenteditable]"));
    for (let node = element; node && !isPrivate; node = parentOf(node)) {
        isPrivate = isField(node) || isDotted(node);
    }
    const isInside = (node) => {
        for (let at = node; at; at = parentOf(at)) {
            if (at === element) { return true; }
        }
        return false;
    };
    // A name can pull in what stands elsewhere: by these two attributes, or by a label of the element's own kind that holds a field.
    const borrows = (node) =>
        ["aria-labelledby", "aria-owns"].some((name) => {
            const ids = node.getAttribute(name)?.trim().split(/\s+/).filter(Boolean);
            // An attribute without ids can stand for elements set by a script.
            return ids !== undefined && (ids.length === 0 || ids.some((id) => {
                const other = node.getRootNode().getElementById?.(id);
                return other && !isInside(other);
            }));
        }) || (node.labels instanceof NodeList ? [...node.labels] : []).some((label) => !isInside(label) && label.querySelector("input, select, textarea, [contenteditable]"));
    const holdsField = (node) => isField(node) || node.querySelector("input, select, textarea, [contenteditable]");
    let isNamedFromOutside = false;
    const open = [element, ...labels];
    for (let count = 0; !isPrivate && open.length > 0; count += 1) {
        const node = open.pop();
        // Too much to look through is taken as private.
        isPrivate = count > 3000 || isDotted(node);
        // What is put into a slot is named here and stands elsewhere.
        const slotted = node.localName === "slot" ? node.assignedElements({ flatten: true }) : [];
        isNamedFromOutside ||= slotted.some(holdsField) || (isInside(node) && borrows(node));
        open.push(...childrenOf(node), ...slotted, ...(node.shadowRoot ? childrenOf(node.shadowRoot) : []));
    }
    const steps = [];
    for (let node = element; node && steps.length < 6; node = parentOf(node)) {
        const id = node.getAttribute("id");
        const parent = parentNodeOf.call(node);
        const same = (parent ? [...childrenOf(parent)] : []).filter((other) => other.localName === node.localName);
        const first = (node.getAttribute("class") ?? "").trim().split(/\s+/)[0];
        const place = same.length > 1 ? ":nth-of-type(" + (same.indexOf(node) + 1) + ")" : "";
        steps.unshift(node.localName + (id ? "#" + id : (first ? "." + first : "") + place));
        if (id || node.localName === "body") { break; }
    }
    return {
        element,
        facts: {
            classes: (element.getAttribute("class") ?? "").trim().split(/\s+/).join(" ").slice(0, 1000),
            id: (element.getAttribute("id") ?? "").slice(0, 1000),
            isNamedFromOutside,
            isPrivate,
            path: steps.join(" > ").slice(0, 2000),
            tag: element.localName,
            testId: (element.getAttribute("data-testid") ?? "").slice(0, 1000),
            text: isPrivate ? "" : (element.innerText ?? "").slice(0, 2000),
        },
    };
}`;
