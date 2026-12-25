/** The rule for errors a Lunora backend answers with. */
import { ERROR_CATALOG } from "@lunora/errors";

import { calleeName, isCall, property, stringValue } from "./ast.mjs";

export const errorWithoutStatus = (files) => {
    return {
        enter: (node, parents, file) => {
            if (node.type !== "NewExpression" || node.callee.name !== "LunoraError") {
                return;
            }

            const [code, , options] = node.arguments;
            const name = stringValue(code);
            const outer = parents.at(-1);

            // An abort reason is never sent as an answer.
            if (!name || Object.hasOwn(ERROR_CATALOG, name) || property(options, "status") || (isCall(outer) && calleeName(outer) === "abort")) {
                return;
            }

            file.report(
                node,
                `"${name}" is not in the error catalogue of @lunora/errors, so the answer is HTTP 500. Use a code from it (BAD_REQUEST for refused input), or pass { status }.`,
            );
        },
        files,
        id: "error-without-status",
        message: "",
        needs: "LunoraError",
    };
};
