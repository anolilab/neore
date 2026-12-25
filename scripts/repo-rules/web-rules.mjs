/** Rules for the React code of the web app and the packages it renders with. */
import { walk } from "./engine.mjs";
import { isSource } from "./general-rules.mjs";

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
