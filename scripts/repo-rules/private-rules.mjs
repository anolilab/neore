/** Private details stay covered while a person shares the screen (`apps/web/src/features/hiding`): a new place must not be forgotten. */
import { calleeName, chain, contains, isCall, isFunction, memberName, unwrap } from "./ast.mjs";
import { walk } from "./engine.mjs";
import { isSource } from "./general-rules.mjs";
import { LOGIN_NAMES, PRIVATE_NAMES } from "./private-names.mjs";

const WEB_COMPONENT = /^apps\/web\/src\/.*\.tsx$/u;
const NOT_PRODUCT = /(?:^|\/)(?:storybook|stories|e2e|marketing)\/|\.stories\./u;
const COVERS = new Set(["Private", "PrivateBlock", "PrivateField"]);
const STAND_INS = new Set(["shownLogin", "standIn"]);
const NAMES = [...PRIVATE_NAMES, ...LOGIN_NAMES];
/** The attributes that end in the page, as text or as an attribute of it. Any other one is judged in the component it goes to. */
const DRAWN_ATTRIBUTE = /^(?:alt|aria-\w+|content|description|label|name|placeholder|title|userName|value)$/u;
const COMPARISONS = new Set(["!=", "!==", "<", "<=", "==", "===", ">", ">="]);

const nameOf = (node) => (node.type === "Identifier" ? node.name : memberName(node));
const isToast = (node) => isCall(node) && (chain(node.callee)?.split(".")[0] === "toast" || /^show(?:Error|Info|Success)$/u.test(calleeName(node) ?? ""));
const isStandIn = (node) => isCall(node) && STAND_INS.has(calleeName(node));
/** `reviewers.map((login) => shownLogin(login))`: each one goes through a stand-in. */
const mapsToStandIn = (node) => isCall(node) && node.arguments.some((argument) => isFunction(argument) && contains(argument, isStandIn));
/** A picker that is given the words to show for each value (`describe`) draws those. */
const describesValues = (element) => element?.attributes?.some((entry) => entry.type === "JSXAttribute" && entry.name.name === "describe") === true;

/** `hidesPersonalInfo ? … : user.email` and `!hidesPersonalInfo && user.email`: the person's own details, kept back by their guard. */
const isGuard = (node) => contains(node, (entry) => entry.type === "Identifier" && entry.name === "hidesPersonalInfo");

const isNotHiding = (node) => contains(node, (entry) => entry.type === "UnaryExpression" && entry.operator === "!" && isGuard(entry.argument));

/** Whether the markup around the value is drawn only while nothing is hidden: `!hidesPersonalInfo && <span>{user.email}</span>`. */
const isBehindGuard = (parents) =>
    parents.some((entry, index) => {
        if (entry.type === "LogicalExpression") {
            return entry.operator === "&&" && entry.right === parents[index + 1] && isNotHiding(entry.left);
        }

        return (
            entry.type === "ConditionalExpression" &&
            isGuard(entry.test) &&
            parents[index + 1] === (isNotHiding(entry.test) ? entry.consequent : entry.alternate)
        );
    });

/** Whether `node` gives its value to `parent`'s, not only a condition of it. */
const isPassedOn = (node, parent) => {
    if (parent.type === "ConditionalExpression") {
        return parent.test !== node && !isGuard(parent.test);
    }

    if (parent.type === "LogicalExpression") {
        return parent.operator !== "&&" || (parent.right === node && !isGuard(parent.left));
    }

    if (parent.type === "MemberExpression") {
        // `email.length` is no address, `email.slice(0, 2)` and `emails[0]` are a part of one.
        return parent.object === node && parent.property.name !== "length";
    }

    return !(parent.type === "BinaryExpression" && COMPARISONS.has(parent.operator)) && parent.type !== "UnaryExpression";
};

/** Whether the value at `node` is drawn: it reaches the markup past conditions, handlers and covers. */
const isDrawn = (node, parents) => {
    let child = node;

    for (let index = parents.length - 1; index >= 0; index -= 1) {
        const parent = parents[index];

        if (parent.type === "JSXExpressionContainer") {
            const holder = parents[index - 1];
            const inCover = parents.slice(0, index).some((entry) => entry.type === "JSXElement" && COVERS.has(entry.openingElement.name.name));

            return (
                !inCover &&
                !isBehindGuard(parents) &&
                !(holder.name?.name === "value" && describesValues(parents[index - 2])) &&
                (holder.type !== "JSXAttribute" || DRAWN_ATTRIBUTE.test(holder.name.name))
            );
        }

        // A toast is drawn too, wherever it is raised.
        if (isToast(parent) && parent.callee !== child) {
            return true;
        }

        // The callback of a `.map(…)` in the markup gives what is drawn; any other function only runs later.
        if (
            isStandIn(parent) ||
            mapsToStandIn(parent) ||
            (isFunction(parent) && !(isCall(parents[index - 1]) && memberName(parents[index - 1].callee) === "map"))
        ) {
            return false;
        }

        // Under a name of its own it is judged where that name is drawn.
        if (parent.type === "VariableDeclarator" || !isPassedOn(child, parent)) {
            return false;
        }

        child = parent;
    }

    return false;
};

/** Whether `init` gives a private value on: `grant.name ?? grant.email`, not `isValid(email)` or `email === ""`. */
const givesPrivate = (init, names) => {
    const node = unwrap(init);

    switch (node?.type) {
        // `email.slice(0, 2).toUpperCase()` is a part of one.
        case "CallExpression": {
            return !contains(node, isStandIn) && node.callee.type === "MemberExpression" && givesPrivate(node.callee.object, names);
        }
        case "ConditionalExpression": {
            return givesPrivate(node.consequent, names) || givesPrivate(node.alternate, names);
        }
        case "Identifier":
        case "MemberExpression": {
            return names.has(nameOf(node));
        }
        case "LogicalExpression": {
            return givesPrivate(node.right, names) || (node.operator !== "&&" && givesPrivate(node.left, names));
        }
        case "TemplateLiteral": {
            return node.expressions.some((entry) => givesPrivate(entry, names));
        }
        default: {
            return false;
        }
    }
};

export const privateValueInMarkup = {
    check: (file) => {
        // Cheap first: most components name none of these.
        if (!NAMES.some((name) => file.text.includes(name)) && !file.text.includes('type="email"')) {
            return;
        }

        const names = new Set(NAMES);
        /** `const email = standIn(ownEmail, …)`: safe under that name. */
        const covered = new Set();

        // `const name = member.name ?? member.email` holds one under another name.
        walk(file.program, (node) => {
            if (node.type === "VariableDeclarator" && node.id.type === "Identifier") {
                if (node.init && contains(node.init, isStandIn) && !givesPrivate(node.init, names)) {
                    covered.add(node.id.name);
                } else if (givesPrivate(node.init, names)) {
                    names.add(node.id.name);
                }
            }
        });

        const reported = new Set();

        walk(file.program, (node, parents) => {
            const isEmailField =
                node.type === "JSXOpeningElement" &&
                /Input$/u.test(node.name.name ?? "") &&
                node.attributes.some((entry) => entry.type === "JSXAttribute" && entry.name.name === "type" && /["']email["']/u.test(file.textOf(entry))) &&
                !parents.some((entry) => entry.type === "JSXElement" && COVERS.has(entry.openingElement.name.name));
            const parent = parents.at(-1);
            const isName = parent?.type === "MemberExpression" && !parent.computed && parent.property === node;
            const isCovered = node.type === "Identifier" && covered.has(node.name);
            const isValue =
                !isName && !isCovered && (node.type === "Identifier" || node.type === "MemberExpression") && names.has(nameOf(node)) && isDrawn(node, parents);

            if ((isEmailField || isValue) && !reported.has(node.start)) {
                reported.add(node.start);
                file.report(node);
            }
        });
    },
    files: (path) => isSource(path) && WEB_COMPONENT.test(path) && !NOT_PRODUCT.test(path),
    id: "private-value-in-markup",
    message:
        "This value is private: draw it in `Private`, `PrivateBlock` or `PrivateField`, or give a label `standIn(value, …)` and a git login `shownLogin(login)` (`@/features/hiding`), so it is covered while the screen is shared.",
};
