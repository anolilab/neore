/** Rules for the React code of the web app and the packages it renders with. */
import { isCall, isFunction, memberName, unwrap } from "./ast.mjs";
import { walk } from "./engine.mjs";
import { isSource } from "./general-rules.mjs";

const WEB_COMPONENT = /^apps\/web\/src\/.*\.tsx$/u;
const WEB_OR_PACKAGE_COMPONENT = /^(?:apps\/web\/src|packages\/(?:chat-ui|ui)\/src)\/.*\.tsx$/u;
// Stories and storybook fixtures are not the product's own markup.
const NOT_PRODUCT = /(?:^|\/)(?:storybook|stories|e2e)\/|\.stories\./u;

const inWeb = (pattern) => (path) => isSource(path) && pattern.test(path) && !NOT_PRODUCT.test(path);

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
