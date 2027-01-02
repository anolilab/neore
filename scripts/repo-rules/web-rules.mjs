/** Rules for the React code of the web app and the packages it renders with. */
import { calleeName, contains, hasSpread, isCall, isFunction, keyName, memberName, property, unwrap } from "./ast.mjs";
import { walk } from "./engine.mjs";
import { isSource } from "./general-rules.mjs";

const WEB_COMPONENT = /^apps\/web\/src\/.*\.tsx$/u;
const WEB_OR_PACKAGE_COMPONENT = /^(?:apps\/web\/src|packages\/(?:chat-ui|ui)\/src)\/.*\.tsx$/u;
// Stories and storybook fixtures are not the product's own markup.
const NOT_PRODUCT = /(?:^|\/)(?:storybook|stories|e2e)\/|\.stories\./u;

const inWeb = (pattern) => (path) => isSource(path) && pattern.test(path) && !NOT_PRODUCT.test(path);

/** The attribute of an opening JSX element, by name. */
const attribute = (opening, name) => opening.attributes.find((entry) => entry.type === "JSXAttribute" && entry.name.name === name);

/** The text of `name="text"` or `name={"text"}`. */
const attributeText = (opening, name) => {
    const { value } = attribute(opening, name) ?? {};

    return value?.type === "Literal" ? value.value : value?.expression?.value;
};

/** Every string a `className` is built from, however it is wrapped in `cn(…)`, ternaries or templates. */
const classNames = (attribute) => {
    const found = [];

    walk(attribute.value, (node) => {
        if (node.type === "Literal" && typeof node.value === "string") {
            found.push(node.value);
        } else if (node.type === "TemplateElement") {
            found.push(node.value.cooked ?? "");
        }
    });

    return found.join(" ");
};

/** Tailwind 4 writes the important modifier last: `bg-muted!`, not `!bg-muted`. */
export const leadingImportantModifier = {
    enter: (node, _parents, file) => {
        if (node.type !== "JSXAttribute" || node.name.name !== "className") {
            return;
        }

        // A `!` right after the variants and before the class name; the `!=` of an attribute selector is not one.
        if (
            classNames(node)
                .split(/\s+/u)
                .some((token) => /^(?:[^\s!]*:)?![a-z-]/u.test(token))
        ) {
            file.report(node);
        }
    },
    files: inWeb(WEB_OR_PACKAGE_COMPONENT),
    id: "leading-important-modifier",
    message: "Tailwind 4 writes the important modifier at the end: `bg-muted!`, not `!bg-muted`.",
};

const NOT_TEXT_ATTRIBUTE = /^(?:cx|cy|d|height|points|r|rx|ry|strokeDasharray|strokeDashoffset|strokeWidth|style|transform|viewBox|width|x|x1|x2|y|y1|y2)$/u;

/** `toFixed` writes a decimal point whatever the reader's language is. */
export const numberShownWithToFixed = {
    enter: (node, parents, file) => {
        if (!isCall(node) || memberName(unwrap(node.callee)) !== "toFixed") {
            return;
        }

        // `toFixed(0)` has no decimal separator to get wrong.
        const [digits] = node.arguments;

        if (digits?.type === "Literal" && digits.value === 0) {
            return;
        }

        const reversed = [...parents].reverse();
        // The callback of a `.map(…)` in the markup returns what is shown; any other function (an event handler) does not.
        const container = reversed.find(
            (entry, index) =>
                entry.type === "JSXExpressionContainer" ||
                (isFunction(entry) && !(isCall(reversed[index + 1]) && memberName(reversed[index + 1].callee) === "map")),
        );

        // Only what is written into the markup; a number kept in a variable is judged where it is shown.
        if (
            container?.type !== "JSXExpressionContainer" ||
            reversed.some((entry) => entry.type === "JSXAttribute" && NOT_TEXT_ATTRIBUTE.test(entry.name.name))
        ) {
            return;
        }

        file.report(node);
    },
    files: inWeb(WEB_COMPONENT),
    id: "number-shown-with-to-fixed",
    message:
        "toFixed writes a decimal point whatever the reader's language is (1.5, never 1,5). Use `formatFixed(value, i18n.locale, digits)` or `formatNumber` from `@neore/ui/utils/locale-format`.",
    needs: "toFixed",
};

const COMPOSING = /isComposing|isImeKey|\b229\b/u;

/** A key handler on a text field that acts on Enter commits half-typed Japanese or Chinese text. */
export const enterWithoutCompositionCheck = {
    check: (file) => {
        const handlers = new Map();

        walk(file.program, (node) => {
            if (node.type === "VariableDeclarator" && node.id.type === "Identifier") {
                const init = unwrap(node.init);
                const handler = isFunction(init) ? init : isCall(init) && isFunction(init.arguments[0]) ? init.arguments[0] : undefined;

                if (handler) {
                    handlers.set(node.id.name, handler);
                }
            } else if (node.type === "FunctionDeclaration" && node.id) {
                handlers.set(node.id.name, node);
            }
        });

        walk(file.program, (node) => {
            if (node.type !== "JSXOpeningElement" || !/^(?:input|textarea|Input|Textarea|\w*(?:Input|Textarea))$/u.test(node.name.name ?? "")) {
                return;
            }

            const entry = attribute(node, "onKeyDown");
            const expression = entry?.value?.type === "JSXExpressionContainer" ? unwrap(entry.value.expression) : undefined;
            const handler = isFunction(expression) ? expression : handlers.get(expression?.name);

            if (handler && /["']Enter["']/u.test(file.textOf(handler)) && !COMPOSING.test(file.textOf(handler))) {
                file.report(entry);
            }
        });
    },
    files: inWeb(WEB_COMPONENT),
    id: "enter-without-composition-check",
    message:
        "While a person types Japanese or Chinese, Enter confirms the candidate and must not also submit. Return first when `event.nativeEvent.isComposing` is true.",
};

/** A `Button` of size `icon-sm` (24 px) or `icon-xs` (20 px) has to make up the 44 px a finger needs. */
export const smallIconButtonWithoutCoarseArea = {
    enter: (node, _parents, file) => {
        if (node.type !== "JSXOpeningElement" || node.name.name !== "Button") {
            return;
        }

        const size = attributeText(node, "size");
        const className = attribute(node, "className");

        if (size !== "icon-sm" && size !== "icon-xs") {
            return;
        }

        // A class list kept in a constant (`TOUCH_TARGET`) is not read; it is judged where it is written.
        const kept = className && contains(className.value, (inner) => inner.type === "Identifier" && /^[A-Z][A-Z0-9_]*$/u.test(inner.name));

        if (!kept && !/(?:pointer-coarse|max-sm|\[@media\(hover:none\)\]):(?:min-h|size)-11/u.test(className ? classNames(className) : "")) {
            file.report(node);
        }
    },
    files: inWeb(WEB_COMPONENT),
    id: "small-icon-button-without-coarse-area",
    message:
        "An icon-sm or icon-xs button is 20 to 24 px. Add `pointer-coarse:size-11` (or `pointer-coarse:min-h-11 pointer-coarse:min-w-11`, or the same behind `[@media(hover:none)]:` for a button drawn twice, once for touch) so a finger can hit it.",
};

const NOTHING = (node) => (node?.type === "Literal" && node.value === null) || (node?.type === "Identifier" && node.name === "undefined");

const isLive = (opening) => {
    const live = attributeText(opening, "aria-live");

    // `StatusMessage` (`@neore/ui/components/status-message`) is a `role="status"` element.
    return opening.name.name === "StatusMessage" || attributeText(opening, "role") === "status" || (live !== undefined && live !== "off");
};

/** A live region that is added to the page together with its first message is not announced. */
export const liveRegionMountedWithItsMessage = {
    enter: (node, parents, file) => {
        // `role="alert"` is announced when it appears; `role="status"` and `aria-live` are not.
        if (node.type !== "JSXElement" || !isLive(node.openingElement) || attributeText(node.openingElement, "role") === "alert") {
            return;
        }

        // `empty:hidden` is `display: none` while the region is empty, which takes it out of the accessibility tree: it is added with its message, too.
        const className = attribute(node.openingElement, "className");

        if (className && /(?:^|\s)empty:hidden(?:\s|$)/u.test(classNames(className))) {
            file.report(
                node,
                "A live region with `empty:hidden` is `display: none` while it is empty, so it is not in the accessibility tree when its text arrives. Use `StatusMessage` (`@neore/ui/components/status-message`): it stays mounted and takes no room while empty.",
            );

            return;
        }

        const parent = parents.at(-1);
        const shown =
            parent?.type === "LogicalExpression" && parent.operator === "&&" && parent.right === node
                ? parents.slice(0, -1).findLast((entry) => entry.type !== "LogicalExpression")?.type === "JSXExpressionContainer"
                : parents.at(-2)?.type === "JSXExpressionContainer" &&
                  parent?.type === "ConditionalExpression" &&
                  NOTHING(parent.consequent === node ? parent.alternate : parent.consequent);

        // Inside a region that is mounted already, the message is added to it and announced.
        if (shown && !parents.some((entry) => entry.type === "JSXElement" && isLive(entry.openingElement))) {
            file.report(node);
        }
    },
    files: inWeb(WEB_OR_PACKAGE_COMPONENT),
    id: "live-region-mounted-with-its-message",
    message:
        'A live region that appears together with its first message is not announced. Keep it mounted and put the message inside it: <p role="status">{message}</p>.',
};

/** What a function returns: the body of `() => value`, or the values of its own `return` statements. */
const returnedValues = (fn) => {
    if (fn.body.type !== "BlockStatement") {
        return [unwrap(fn.body)];
    }

    const found = [];

    walk(fn.body, (node, parents) => {
        if (node.type === "ReturnStatement" && !parents.some((entry) => isFunction(entry))) {
            found.push(unwrap(node.argument));
        }
    });

    return found;
};

/** The values an expression can end as, but not the left side of `a && b`: it is returned only when falsy, which a form reads as no error. */
const outcomes = (node) => {
    const value = unwrap(node);

    if (value?.type === "ConditionalExpression") {
        return [...outcomes(value.consequent), ...outcomes(value.alternate)];
    }

    if (value?.type === "LogicalExpression") {
        return value.operator === "&&" ? outcomes(value.right) : [...outcomes(value.left), ...outcomes(value.right)];
    }

    return [value];
};

/** Zod's own shapes of a failed parse; none of them has `fields`. */
const ZOD_RESULT = /^(?:flatten|flattenError|format|formatError|prettifyError|safeParse|safeParseAsync|treeifyError)$/u;

/** A returned value that is not `{ fields }`, as far as the expression itself tells. A name is not followed to what it holds. */
const isNotFieldErrors = (value) => {
    switch (value?.type) {
        case "CallExpression": {
            return ZOD_RESULT.test(calleeName(value) ?? "");
        }
        case "Literal": {
            return typeof value.value === "string";
        }
        case "MemberExpression": {
            return memberName(value) === "message" || memberName(value) === "fieldErrors";
        }
        case "ObjectExpression": {
            return Boolean(property(value, "success")) || (!hasSpread(value) && !property(value, "fields"));
        }
        case "TaggedTemplateExpression":
        case "TemplateLiteral": {
            return true;
        }
        default: {
            return false;
        }
    }
};

/** A form takes anything a validator returns, except nothing, as an error, and shows only what is under `fields`. */
export const formValidatorReturnsResult = {
    enter: (node, _parents, file) => {
        if (keyName(node) !== "validators" || node.value.type !== "ObjectExpression") {
            return;
        }

        for (const entry of node.value.properties) {
            const validator = unwrap(entry.value);

            if (isFunction(validator) && returnedValues(validator).some((value) => outcomes(value).some((outcome) => isNotFieldErrors(outcome)))) {
                file.report(entry);
            }
        }
    },
    files: isSource,
    id: "form-validator-returns-result",
    message:
        "A form reads whatever a validator returns as an error and shows only `{ fields: { name: { message } } }`: a string or a parse result blocks it with no reason on the screen, and a `safeParse` result blocks good input too. Pass the schema itself (`onChange: formSchema`), or return `{ fields }`.",
    needs: "validators",
};

/** The names a parameter declares: `t`, `{ t }`, `t = fallback`. */
const declaredNames = (pattern) => {
    switch (pattern?.type) {
        case "AssignmentPattern": {
            return declaredNames(pattern.left);
        }
        case "Identifier": {
            return [pattern.name];
        }
        case "ObjectPattern": {
            return pattern.properties.flatMap((entry) => declaredNames(entry.value ?? entry.argument));
        }
        default: {
            return [];
        }
    }
};

/** Lingui lowers t`…` only where it sees where `t` comes from: `useLingui()` or an import. */
export const translateTemplateFromArgument = {
    enter: (node, parents, file) => {
        if (node.type !== "TaggedTemplateExpression" || node.tag.name !== "t") {
            return;
        }

        const owner = parents.findLast(
            (entry) =>
                isFunction(entry) &&
                (entry.params.some((parameter) => declaredNames(parameter).includes("t")) ||
                    (entry.body.type === "BlockStatement" &&
                        entry.body.body.some(
                            (statement) =>
                                statement.type === "VariableDeclaration" &&
                                statement.declarations.some((declaration) => declaredNames(declaration.id).includes("t")),
                        ))),
        );

        if (owner?.params.some((parameter) => declaredNames(parameter).includes("t"))) {
            file.report(node);
        }
    },
    files: isSource,
    id: "translate-template-from-argument",
    message:
        "A template given to a `t` that came as an argument is not extracted and is an empty string once compiled. Keep the message as `msg`…`` (`@lingui/core/macro`) and pass it: `t(descriptor)` or `i18n._(descriptor)`.",
    needs: "t`",
};

const inProduct = (path) => inWeb(/^(?:apps\/web\/src|packages\/(?:chat-ui|ui)\/src)\//u)(path) && !path.startsWith("apps/web/src/features/marketing/");

/** Reports every match of `pattern` in a string or a piece of a template, wherever the class list is kept. */
const inStrings = (pattern) => (node, _parents, file) => {
    if (node.type === "TemplateElement" || (node.type === "Literal" && typeof node.value === "string")) {
        for (const match of file.textOf(node).matchAll(pattern)) {
            file.report(node.start + match.index);
        }
    }
};

const PALETTE_CLASS =
    /(?<![\w-])(?:text|bg|border(?:-[trblxyse])?|ring(?:-offset)?|inset-ring|inset-shadow|drop-shadow|shadow|fill|stroke|from|via|to|outline|decoration|divide|placeholder|caret|accent)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}(?![\w-])/gu;

/** The colours a person picks from for a tag: content, not the app's own. */
const TAG_COLORS = "apps/web/src/features/chat/tags/thread-tag-colors.ts";

/** A colour picked from Tailwind's palette does not follow the theme and, in the app, says nothing (DESIGN.md). */
export const rawPaletteClass = {
    enter: inStrings(PALETTE_CLASS),
    files: (path) => inProduct(path) && path !== TAG_COLORS,
    id: "raw-palette-class",
    message:
        "Use a design token, not a palette colour: a state (`destructive`, `warning-foreground`, `success-foreground`, `info-foreground`), `muted` / `foreground` / `border` for anything else, `chart-1` to `chart-5` for series. See DESIGN.md.",
};

/** A size in pixels is a step the type scale does not have, and it does not grow with the person's font size. */
export const pixelTextSize = {
    enter: inStrings(/(?<![\w-])text-\[\d+(?:\.\d+)?px\]/gu),
    files: inProduct,
    id: "pixel-text-size",
    message: "Use the type scale: `text-xs` for labels, `text-sm` for text. The app has no size in pixels (DESIGN.md).",
    needs: "px]",
};

/** The keys an element among a parent's children may take: a conditional's branches are alternatives, a `&&` is its right side. */
const keysOfChild = (node, file) => {
    const expression = node.type === "JSXExpressionContainer" ? node.expression : node;

    if (expression.type === "JSXElement") {
        const key = attribute(expression.openingElement, "key");

        return key?.value ? [file.textOf(key.value.expression ?? key.value)] : [];
    }

    if (expression.type === "LogicalExpression") {
        return keysOfChild(expression.right, file);
    }

    if (expression.type === "ConditionalExpression") {
        return [...keysOfChild(expression.consequent, file), ...keysOfChild(expression.alternate, file)];
    }

    return [];
};

/** React keeps one fiber per key among siblings: a second element with the same key is a warning, and can leave a duplicate on screen. */
export const siblingsShareKey = {
    enter: (node, _parents, file) => {
        if (node.type !== "JSXElement" && node.type !== "JSXFragment") {
            return;
        }

        const seen = new Set();

        for (const child of node.children) {
            const keys = new Set(keysOfChild(child, file));

            for (const key of keys) {
                if (seen.has(key)) {
                    file.report(child);
                }
            }

            for (const key of keys) {
                seen.add(key);
            }
        }
    },
    files: inWeb(WEB_OR_PACKAGE_COMPONENT),
    id: "sibling-elements-share-a-key",
    message: "Two children of one parent have the same `key`. Give each its own, as `key={`tasks-${id}`}`: React keeps one of them and warns.",
    needs: "key=",
};
