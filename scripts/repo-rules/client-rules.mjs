/** Rules for the web app, the desktop app and the Rust engine. */
import { calleeName, chain, hasSpread, initializerOf, isCall, memberName, property, stringValue } from "./ast.mjs";
import { isSource, isTest } from "./general-rules.mjs";

/**
 * user-event sends what a person's click or key press sends: pointer, focus and keyboard events, and nothing on a disabled
 * or covered element. The events left out here (scroll, load, drop, pointer moves) are the ones it cannot produce.
 */
export const fireEventForInput = {
    enter: (node, _parents, file) => {
        if (isCall(node) && /^fireEvent\.(?:blur|change|click|dblClick|focus|input|keyDown|keyPress|keyUp)$/u.test(chain(node.callee) ?? "")) {
            file.report(node);
        }
    },
    files: (path) => isTest(path) && /^(?:apps\/web|packages)\/.*\.tsx$/u.test(path),
    id: "fire-event-for-user-input",
    message: "fireEvent skips focus, pointer and disabled checks. Use `const user = userEvent.setup()` and user.click, user.type, user.keyboard or user.tab.",
    needs: "fireEvent",
};

export const unserializedSettingsSwitch = {
    enter: (node, parents, file) => {
        if (
            !isCall(node) ||
            !/^(?:settingsMutation|updateSettings|updateSettingsMutation|updateUserSettings)\.mutate(?:Async)?$/u.test(chain(node.callee) ?? "")
        ) {
            return;
        }

        if (parents.some((parent) => parent.type === "JSXAttribute" && /^on(?:CheckedChange|PressedChange)$/u.test(parent.name.name))) {
            file.report(node);
        }
    },
    files: (path) => isSource(path) && /^apps\/web\/src\/features\/settings\/.*\.tsx$/u.test(path),
    id: "unserialized-settings-switch",
    message: "Two quick toggles can reach the server in the wrong order. Save through the settings hook's updateLatest, which sends one at a time.",
};

export const desktopFetchRedirect = {
    enter: (node, _parents, file) => {
        const [input, init] = node.arguments ?? [];

        if (!isCall(node) || !/^(?:dependencies\.|globalThis\.|this\.)?fetch$/u.test(chain(node.callee) ?? "") || !input) {
            return;
        }

        if (!init || (init.type === "ObjectExpression" && !hasSpread(init) && !property(init, "redirect"))) {
            file.report(node);
        }
    },
    files: (path) => isSource(path) && /^apps\/desktop\/src\/(?!renderer\/)/u.test(path),
    id: "desktop-fetch-follows-redirects",
    message: 'By default a redirect sends the headers and the body on to another host. Set `redirect: "error"`, or "manual" and check each hop.',
    needs: "fetch",
};

const LOCAL_HOST = /localhost|127\\?\.0\\?\.0\\?\.1/u;

export const hostMatchedAsText = {
    enter: (node, _parents, file) => {
        if (!isCall(node)) {
            return;
        }

        const name = calleeName(node);

        if (name === "test" && node.callee.type === "MemberExpression") {
            const { object } = node.callee;
            const source = object.type === "Identifier" ? initializerOf(file.program, object.name) : object;
            const pattern = source?.regex?.pattern;

            // repo-rule-disable-next-line host-matched-as-text -- this tests the source text of a regular expression for the words localhost and 127.0.0.1; it does not decide whether a host is local
            if (pattern && LOCAL_HOST.test(pattern) && !/\$|\(\?=|\\b/u.test(pattern)) {
                file.report(node);
            }
        } else if (
            /^(?:includes|startsWith)$/u.test(memberName(node.callee) ?? "") &&
            /^(?:https?:\/\/)?(?:127\.0\.0\.1|localhost)$/u.test(stringValue(node.arguments[0]) ?? "")
        ) {
            file.report(node);
        }
    },
    files: isSource,
    id: "host-matched-as-text",
    message: "This also accepts hosts such as localhost.evil.example. Parse the URL and compare its `hostname`.",
};

export const rustWaitWithoutDeadline = {
    check: (file) => {
        const [code] = file.text.split("#[cfg(test)]");

        for (const match of code.matchAll(/\.wait_with_output\(\)/gu)) {
            if (!code.slice(Math.max(0, match.index - 300), match.index).includes("allow(clippy::disallowed_methods)")) {
                file.report(match.index);
            }
        }
    },
    files: (path) => /^(?:apps|packages|services)\/.*\.rs$/u.test(path) && !/(?:^|\/)tests?(?:\/|\.rs$)|fixtures/u.test(path),
    id: "rust-wait-without-deadline",
    message: "wait_with_output blocks for good when the child stalls, together with every lock it holds. Use the wait helper that takes a deadline.",
};
