/** Rules for the Lingui macros, whose mistakes show only in a build: the unit tests replace the macros. */
import { calleeName, isCall, keyName } from "./ast.mjs";
import { walk } from "./engine.mjs";
import { isSource } from "./general-rules.mjs";

const CHOICES = new Set(["plural", "select", "selectOrdinal"]);
const DESCRIPTORS = new Set(["defineMessage", "msg"]);

/** What the file calls each value it imports from `source`: `{ local: imported }`. */
const importsFrom = (program, source) =>
    Object.fromEntries(
        program.body
            .filter((node) => node.type === "ImportDeclaration" && node.importKind !== "type" && node.source.value === source)
            .flatMap((node) => node.specifiers)
            .filter((specifier) => specifier.type === "ImportSpecifier" && specifier.importKind !== "type")
            .map((specifier) => [specifier.local.name, specifier.imported.name]),
    );

/**
 * Whether the macro takes the call into the message around it: as a whole `${…}` of a message's template, as the `message` of a
 * descriptor, or as a form of another choice. Anywhere else, `${more ? plural(…) : ""}` and `<Trans>{plural(…)}</Trans>` too, the call is
 * a message of its own.
 */
const isPartOfMessage = (parents, macros) => {
    const makesMessage = (name) => name === "t" || DESCRIPTORS.has(macros[name]);
    let index = parents.length - 1;

    if (parents[index].type === "TemplateLiteral") {
        index -= 1;

        if (parents[index].type === "TaggedTemplateExpression") {
            return makesMessage(parents[index].tag.name);
        }
    }

    const [call, object, entry] = parents.slice(Math.max(index - 2, 0), index + 1);

    if (entry?.type !== "Property" || object.type !== "ObjectExpression" || !isCall(call)) {
        return false;
    }

    return CHOICES.has(macros[calleeName(call)]) || (keyName(entry) === "message" && makesMessage(calleeName(call)));
};

/** The app makes a Lingui instance per request; the global one is never activated, and on the server all requests would share it. */
export const globalLinguiInstance = {
    check: (file) => {
        if (!file.text.includes("@lingui/core")) {
            return;
        }

        const macros = importsFrom(file.program, "@lingui/core/macro");

        for (const node of file.program.body) {
            if (node.type === "ImportDeclaration" && Object.values(importsFrom({ body: [node] }, "@lingui/core")).includes("i18n")) {
                file.report(node);
            }
        }

        walk(file.program, (node, parents) => {
            const macro = macros[node.type === "TaggedTemplateExpression" ? node.tag.name : isCall(node) && node.callee.name];

            if (macro === "t" || (CHOICES.has(macro) && !isPartOfMessage(parents, macros))) {
                file.report(node);
            }
        });
    },
    // The browser extension has one reader and activates the global instance itself (`src/lib/i18n.tsx`).
    files: (path) => isSource(path) && !path.startsWith("apps/browser-extension/"),
    id: "global-lingui-instance",
    message:
        "This asks the global Lingui instance, which nothing activates: it throws and takes the component down. Take `t` from `useLingui()` and put a `plural` or `select` into a message: `t({ message: plural(count, { … }) })`, or a whole `${…}` of a longer one. Outside a component keep the message as `msg` and pass it to the app's own instance.",
};
