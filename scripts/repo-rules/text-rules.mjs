/** Rules for how text is cut. */
import { isCall, memberName, unwrap } from "./ast.mjs";
import { isSource } from "./general-rules.mjs";

const LIMIT_CONSTANT = /(?:BODY|CHARS|DESCRIPTION|LABEL|MESSAGE|NAME|PREVIEW|PROMPT|REASON|SNIPPET|SUMMARY|TEXT|TITLE)/u;
const COUNT_CONSTANT = /(?:COLS|COLUMNS|COUNT|ENTRIES|ITEMS|LENGTH|LINES|PAGES|RESULTS|REVIEWS|ROWS|WINDOW)/u;
const NOT_TEXT =
    /(?:arr|array|base64|bytes|buffer|chunks|digest|entries|hash|hex|id|ids|items|key|lines|list|parts|path|results|rows|segments|sha|token|url|uuid)$/iu;

const ARRAY_METHOD = /^(?:entries|every|filter|find|flatMap|forEach|join|keys|map|reduce|some|sort|toSorted|values)$/u;

export const sliceSplitsPair = {
    enter: (node, parents, file) => {
        if (!isCall(node) || !/^(?:slice|substring)$/u.test(memberName(node.callee) ?? "") || node.arguments.length !== 2) {
            return;
        }

        const [from, to] = node.arguments;
        const limit = to.type === "Identifier" ? to.name : memberName(to);

        if (
            from.type !== "Literal" ||
            from.value !== 0 ||
            !limit ||
            !/^[A-Z][A-Z0-9_]*$/u.test(limit) ||
            !LIMIT_CONSTANT.test(limit) ||
            COUNT_CONSTANT.test(limit)
        ) {
            return;
        }

        const target = unwrap(node.callee.object);

        // The result of `filter`, `map` and the like is an array, and so is a slice that is `map`ped or `filter`ed next.
        const makesArray = isCall(target) && /^(?:filter|map|flatMap|sort|toSorted|concat|split)$/u.test(memberName(target.callee) ?? "");
        const usedAsArray = parents.at(-1)?.type === "MemberExpression" && ARRAY_METHOD.test(parents.at(-1).property.name ?? "");

        if (target.type !== "ArrayExpression" && !makesArray && !usedAsArray && !NOT_TEXT.test(file.textOf(target).split(".").pop())) {
            file.report(node);
        }
    },
    files: (path) => isSource(path) && /^(?:apps\/(?:desktop|mobile|web)\/src|backend\/lunora|packages\/[^/]+\/src)\//u.test(path),
    id: "slice-splits-surrogate-pair",
    message: "Cutting text at a UTF-16 index can leave half an emoji. Cut with a helper that steps back when the last unit is a high surrogate.",
};
