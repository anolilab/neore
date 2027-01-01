/** Rules for the Lunora backend. */
import { chain, contains, isCall, isFunction, keyName, memberName, stringValue, unwrap } from "./ast.mjs";
import { lineAt, parseProgram } from "./engine.mjs";

export const isBackend = (path) => /^backend\/lunora\/.*\.tsx?$/u.test(path) && !/\/_generated\/|\/__tests__\/|\.(?:spec|test)\.tsx?$/u.test(path);

const CONTEXT_TYPES = { GenericMutationCtx: "mutation", GenericQueryCtx: "query", MutationCtx: "mutation", QueryCtx: "query" };

/** Whether the code runs in a query or a mutation: from the builder it is passed to, or from the type of its first parameter. */
export const transactionKind = (parents) => {
    for (let index = parents.length - 1; index > 0; index -= 1) {
        const owner = parents[index];

        if (!isFunction(owner)) {
            continue;
        }

        const outer = parents[index - 1];
        const builder = isCall(outer) && outer.arguments.includes(owner) ? memberName(unwrap(outer.callee)) : undefined;

        if (/^(?:action|httpAction|mutation|query)$/u.test(builder ?? "")) {
            return builder;
        }

        const type = owner.params[0]?.typeAnnotation?.typeAnnotation?.typeName?.name;

        if (type === "ActionCtx") {
            return "action";
        }

        if (CONTEXT_TYPES[type]) {
            return CONTEXT_TYPES[type];
        }
    }

    return undefined;
};

/** Whether the node is a direct argument declaration of `.input({ … })`. */
const isInputKey = (node, parents) =>
    node.type === "Property" &&
    parents.at(-1).type === "ObjectExpression" &&
    parents.some((parent) => isCall(parent) && /^(?:args|input)$/u.test(memberName(unwrap(parent.callee)) ?? ""));

const isValidator = (node, name) => isCall(node) && chain(node.callee) === `v.${name}`;

export const unmaskedToken = {
    enter: (node, parents, file) => {
        if (!isInputKey(node, parents) || !/(?:apikey|password|secret|token)$/iu.test(keyName(node) ?? "")) {
            return;
        }

        // The log masks an argument by its name, so one marked as a whole covers the keys inside it.
        if (parents.some((parent) => isValidator(parent, "sensitive"))) {
            return;
        }

        if (contains(node.value, (child) => isValidator(child, "string")) && !contains(node.value, (child) => isValidator(child, "sensitive"))) {
            file.report(node);
        }
    },
    files: isBackend,
    id: "unmasked-token-argument",
    message: "The request log records this value. Wrap it: v.sensitive(v.string()…).",
};

/** The names of the arguments this file declares as plain strings. */
const stringArguments = (program) => {
    const names = new Set();
    const visit = (value) => {
        let current = value;

        while (isCall(current) && isCall(unwrap(current.callee)?.object)) {
            current = unwrap(current.callee).object;
        }

        return isValidator(current, "optional") ? visit(current.arguments[0]) : isValidator(current, "string");
    };

    contains(program, (node) => {
        if (isCall(node) && /^(?:args|input)$/u.test(memberName(unwrap(node.callee)) ?? "") && node.arguments[0]?.type === "ObjectExpression") {
            for (const entry of node.arguments[0].properties) {
                if (keyName(entry) && visit(entry.value)) {
                    names.add(keyName(entry));
                }
            }
        }

        return false;
    });

    return names;
};

const namesByProgram = new WeakMap();

export const castToId = {
    enter: (node, _parents, file) => {
        if (node.type !== "TSAsExpression" || node.typeAnnotation.typeName?.name !== "Id") {
            return;
        }

        const [base, name, ...rest] = (chain(node.expression) ?? "").split(".");

        if (!name || rest.length > 0 || !/^(?:args|arguments_|inputs?)$/u.test(base)) {
            return;
        }

        if (!namesByProgram.has(file.program)) {
            namesByProgram.set(file.program, stringArguments(file.program));
        }

        if (namesByProgram.get(file.program).has(name)) {
            file.report(node);
        }
    },
    files: isBackend,
    id: "argument-cast-to-id",
    message: 'A cast checks nothing, so a malformed value reaches the database. Declare the argument as v.id("<table>").',
    needs: " as Id<",
};

export const nestedRun = {
    enter: (node, parents, file) => {
        if (isCall(node) && /(?:^|\.)run(?:Mutation|Query)$/u.test(chain(node.callee) ?? "") && /^(?:mutation|query)$/u.test(transactionKind(parents) ?? "")) {
            file.report(node);
        }
    },
    files: isBackend,
    id: "run-inside-transaction",
    message: "A query or mutation that calls runQuery or runMutation opens another transaction level. Call the other module's plain helper with ctx.db.",
};

const isEndless = (node) =>
    (node.type === "ForStatement" && (node.test === null || node.test.value === true)) ||
    (/^(?:Do)?WhileStatement$/u.test(node.type) && node.test.value === true);

export const endlessMutationLoop = {
    enter: (node, parents, file) => {
        if (!isEndless(node) || transactionKind(parents) !== "mutation") {
            return;
        }

        const isBounded = contains(node, (child) => child.type === "Identifier" && /^MAX_|_(?:BUDGET|CAP|LIMIT|PAGES|ROUNDS)$/u.test(child.name));
        const readsOrWrites = contains(
            node.body,
            (child) =>
                isCall(child) && /(?:^|\.)db\.(?:\w+\.)?(?:delete|findMany|insert|patch|replace)$|\.run(?:Mutation|Query)$/u.test(chain(child.callee) ?? ""),
        );

        if (readsOrWrites && !isBounded) {
            file.report(node);
        }
    },
    files: isBackend,
    id: "endless-mutation-loop",
    message: "This loop has no upper bound inside one transaction, so a large set of rows exceeds its budget. Do one batch and schedule the next.",
};

const CLAIMS = "backend/lunora/lib/claim-once.ts";

/** Reads the constants of every file first: a scope is often declared in one module and claimed in another. */
/** The scopes one table row names. A family is written as `job-start` / `-end`, which stands for job-start and job-end. */
const scopesOfRow = (row) => {
    const [first, ...rest] = row.startsWith(" * | `") ? [...row.matchAll(/`([^`]+)`/gu)].map((match) => match[1]) : [];

    return first ? [first, ...rest.map((name) => (name.startsWith("-") ? first.replace(/-[^-]+$/u, name) : name))] : [];
};

export const unlistedClaimScope = {
    id: "unlisted-claim-scope",
    message: "",
    tree: (tree, report) => {
        const listed = new Set(tree.read(CLAIMS).split("\n").flatMap(scopesOfRow));
        const constants = new Map();
        const claims = [];

        for (const path of tree.files.filter((file) => isBackend(file) && /claim/iu.test(tree.read(file)))) {
            contains(parseProgram(path, tree.read(path)).program, (node) => {
                if (node.type === "VariableDeclarator" && stringValue(node.init) !== undefined) {
                    constants.set(node.id.name, stringValue(node.init));
                    constants.set(`${path} ${node.id.name}`, stringValue(node.init));
                } else if (isCall(node) && /^(?:claimFence|claimLease|claimOnce|holdClaim)$/u.test(node.callee.name ?? "") && node.arguments.length > 2) {
                    claims.push({ line: lineAt(tree.read(path), node.start), path, scope: node.arguments[1] });
                }

                return false;
            });
        }

        const reported = new Set(listed);

        for (const { line, path, scope } of claims) {
            // Two modules can use one constant name, so the module's own comes first.
            const name = stringValue(scope) ?? constants.get(`${path} ${scope.name}`) ?? constants.get(scope.name);

            if (name && !reported.has(name)) {
                reported.add(name);
                report(
                    path,
                    line,
                    `Claim scope "${name}" has no row in the table at the top of ${CLAIMS}. Add one: scope, key, how long it is held, and who claims it.`,
                );
            }
        }
    },
};

const LIMITS = "backend/lunora/lib/rate-limiter.ts";

export const missingRateLimitTier = {
    id: "missing-rate-limit-tier",
    message: "",
    tree: (tree, report) => {
        const text = tree.read(LIMITS);
        const names = new Map([...text.matchAll(/^ {4}"([^"]+)":/gmu)].map((match) => [match[1], match.index]));

        for (const [name, index] of names) {
            const [, base, tier] = /^(.*):(free|premium)$/u.exec(name) ?? [];
            const other = `${base}:${tier === "free" ? "premium" : "free"}`;

            if (tier && !names.has(other)) {
                report(LIMITS, lineAt(text, index), `The rate limit "${name}" has no "${other}" next to it, so a caller of that plan has no limit to resolve.`);
            }
        }
    },
};
