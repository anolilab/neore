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

/** Whether `value` is a `v.string()` (optional or not) with no `.max()` or `.length()` on it. */
const isUnboundedString = (value) => {
    let current = value;

    while (isCall(current) && isCall(unwrap(current.callee)?.object)) {
        if (/^(?:length|max)$/u.test(memberName(unwrap(current.callee)) ?? "")) {
            return false;
        }

        current = unwrap(current.callee).object;
    }

    return isValidator(current, "optional") ? isUnboundedString(current.arguments[0]) : isValidator(current, "string");
};

/** The builder and the `.input({ … })` object of the procedure whose handler holds the node, when it can be read. */
const procedureOf = (parents) => {
    const handler = parents.findLast((parent) => isCall(parent) && /^(?:action|mutation|query)$/u.test(memberName(unwrap(parent.callee)) ?? ""));
    let input;
    let current = unwrap(handler?.callee)?.object;

    while (isCall(current)) {
        if (/^(?:args|input)$/u.test(memberName(unwrap(current.callee)) ?? "")) {
            input = current.arguments[0];
        }

        current = unwrap(current.callee)?.object;
    }

    return { builder: current?.type === "Identifier" ? current.name : undefined, input };
};

/**
 * A cast to an id type on an argument that a client can send and that has no length bound. The cast is a claim to the type
 * checker; `v.id` would change only the type, and no runtime check follows from either. Procedures built from an `internal*`
 * builder are not reachable by a client, and a cast outside a procedure's own handler is not judged.
 */
export const castToId = {
    enter: (node, parents, file) => {
        if (node.type !== "TSAsExpression" || node.typeAnnotation.typeName?.name !== "Id") {
            return;
        }

        const [base, name, ...rest] = (chain(node.expression) ?? "").split(".");

        if (!name || rest.length > 0 || !/^(?:args|arguments_|inputs?)$/u.test(base)) {
            return;
        }

        const { builder, input } = procedureOf(parents);

        if (!builder || /^internal/u.test(builder) || input?.type !== "ObjectExpression") {
            return;
        }

        const declared = input.properties.find((entry) => keyName(entry) === name);

        if (declared && isUnboundedString(declared.value)) {
            file.report(node);
        }
    },
    files: isBackend,
    id: "argument-cast-to-id",
    message:
        "A cast to an id type is a claim to the type checker and checks nothing at run time (v.id would change only the type, and has no bound either). Bound the argument: v.string().max(MAX_LENGTH.id). What protects the row is the owner check after the read.",
    needs: " as Id<",
};

/**
 * A `runMutation` inside a mutation rides the caller's transaction (`runMutationTransaction` in the generated shard): SQLite in a
 * Durable Object has no savepoints. The call is atomic with its caller while the caller lets a failure through. When the caller catches
 * it, the nested mutation's shard writes stay while the shard drops its deferred deletes and scheduled jobs: a half-applied call that reads as done.
 */
export const nestedRun = {
    enter: (node, parents, file) => {
        if (!isCall(node) || !/(?:^|\.)runMutation$/u.test(chain(node.callee) ?? "") || transactionKind(parents) !== "mutation") {
            return;
        }

        const inside = parents.slice(parents.findLastIndex((parent) => isFunction(parent)) + 1);
        const isTried = inside.some((parent, index) => parent.type === "TryStatement" && parent.handler && parent.block === (inside[index + 1] ?? node));
        const isCaught = inside.some(
            (parent) => isCall(parent) && memberName(unwrap(parent.callee)) === "catch" && contains(unwrap(parent.callee).object, (child) => child === node),
        );

        if (isTried || isCaught) {
            file.report(node);
        }
    },
    files: isBackend,
    id: "run-inside-transaction",
    message:
        "A mutation that calls runMutation inside a try/catch (or with .catch) keeps the nested writes when the nested call fails and is caught, while its scheduled jobs and deferred deletes are dropped: no savepoint. Let the failure through, or make the half-applied state safe and say so.",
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
        // Reads the constants of every file first: a scope is often declared in one module and claimed in another.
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
