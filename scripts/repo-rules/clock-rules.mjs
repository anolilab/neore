/** Rules for time: the clock a query or mutation reads, and the stamps a test asserts. */
import { calleeName, chain, isCall, memberName } from "./ast.mjs";
import { isBackend, transactionKind } from "./backend-rules.mjs";
import { isTest } from "./general-rules.mjs";

export const dateNowInTransaction = {
    enter: (node, parents, file) => {
        const isDateNow = isCall(node) && chain(node.callee) === "Date.now";
        const isNewDate = node.type === "NewExpression" && node.callee.name === "Date" && node.arguments.length === 0;

        if ((isDateNow || isNewDate) && /^(?:mutation|query)$/u.test(transactionKind(parents) ?? "")) {
            file.report(node);
        }
    },
    files: isBackend,
    id: "date-now-in-transaction",
    message:
        "A query or mutation reads the time from `ctx.now`: `Date.now()` ignores an injected clock and gives one transaction two clocks. A mutation or query that an action calls gets its own `ctx.now`, read when the call begins (`@lunora/codegen` alpha.528 or later; `lib/shard-clock.guard.test.ts`). Only a read AFTER slow work inside the same mutation, such as a hash or a lease that may run out meanwhile, needs the wall clock: keep `Date.now()` there with `// repo-rule-disable-next-line date-now-in-transaction -- <reason>`.",
    needs: "Date",
};

// A name that ends in `Ms` is a length of time, not a stamp.
const STAMP = /(?:At|Time|[Ss]tamp)$/u;
const CLOCK_READING = /^(?:before|beforeMs|start|started|startedAt|t0)$/u;

export const looseTimestampBound = {
    enter: (node, _parents, file) => {
        if (!isCall(node) || !/^toBeGreaterThan(?:OrEqual)?$/u.test(memberName(node.callee) ?? "") || node.arguments.length !== 1) {
            return;
        }

        const subject = node.callee.object;
        const stamped = isCall(subject) && calleeName(subject) === "expect" ? subject.arguments[0] : subject;
        const tail = stamped ? file.textOf(stamped).split(".").pop() : "";
        const [bound] = node.arguments;
        const floor = bound.type === "Literal" && typeof bound.value === "number" && bound.value <= 1000;

        if (STAMP.test(tail) && (floor || (bound.type === "Identifier" && CLOCK_READING.test(bound.name)))) {
            file.report(node);
        }
    },
    files: isTest,
    id: "loose-timestamp-bound",
    message: "A stamp checked only to be above a floor passes for any later time. Inject the clock and assert the exact value.",
};
