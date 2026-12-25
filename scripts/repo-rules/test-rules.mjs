/** Rules for how a test sets up and cleans up. */
import { calleeName, chain, isCall, memberName } from "./ast.mjs";
import { walk } from "./engine.mjs";
import { isTest } from "./general-rules.mjs";

const GLOBAL_TARGET = /^(?:console\.\w+|URL\.(?:create|revoke)ObjectURL|(?:global|globalThis|navigator)\.\w+)$/u;

export const unrestoredStub = {
    check: (file) => {
        // A hook may restore through a helper this rule cannot follow, so only a file with no hook at all is judged.
        if (/\b(?:afterAll|afterEach|onTestFinished)\b/u.test(file.text)) {
            return;
        }

        let fakeTimers;
        let restoredInFinally = false;
        const assigned = new Map();

        walk(file.program, (node, parents) => {
            if (node.type === "AssignmentExpression" && node.operator === "=") {
                const target = chain(node.left);

                if (target && GLOBAL_TARGET.test(target)) {
                    assigned.set(target, [...(assigned.get(target) ?? []), node]);
                }
            }

            const name = isCall(node) ? chain(node.callee) : undefined;

            if (name === "vi.useFakeTimers") {
                fakeTimers ??= node;
            } else if (name === "vi.useRealTimers") {
                restoredInFinally ||= parents.some(
                    (parent) => parent.type === "TryStatement" && parent.finalizer && node.start >= parent.finalizer.start && node.end <= parent.finalizer.end,
                );
            }
        });

        if (fakeTimers && !restoredInFinally && !/restoreMocks|vi\.setConfig/u.test(file.text)) {
            file.report(fakeTimers);
        }

        // A global assigned twice is put back in between; once, it stays replaced unless the file restores all stubs.
        for (const nodes of assigned.values()) {
            if (nodes.length < 2 && !/restoreAllMocks|unstubAllGlobals/u.test(file.text)) {
                file.report(nodes[0]);
            }
        }
    },
    files: (path) => isTest(path) && !/(?:^|\/)e2e\//u.test(path),
    id: "unrestored-stub",
    message: "A failing test leaves this fake clock or replaced global in place for the tests after it. Restore it in `afterEach` or `onTestFinished`.",
};

export const testTimeoutOverride = {
    enter: (node, _parents, file) => {
        if (!isCall(node) || !/^(?:it|test)$/u.test(node.callee.type === "Identifier" ? node.callee.name : (node.callee.object?.name ?? ""))) {
            return;
        }

        const [, options, timeout] = node.arguments;
        const named = options?.type === "ObjectExpression" && options.properties.some((entry) => entry.type === "Property" && entry.key.name === "timeout");

        if ((timeout?.type === "Literal" && typeof timeout.value === "number") || named) {
            file.report(node);
        }
    },
    files: (path) => isTest(path) && /^(?:apps|backend|packages|services)\//u.test(path),
    id: "test-timeout-override",
    message: "A longer timeout for one test hides a slow fixture. Make the fixture smaller, or put the file in the serial group.",
};
