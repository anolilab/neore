// @vitest-environment jsdom

/** What a tool will be given is shown with its hidden characters written out, and "Always allow" is not offered for it. */
// eslint-disable-next-line testing-library/no-manual-cleanup -- vitest runs without globals, so nothing else cleans up between tests
import { cleanup, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { ToolApprovalView } from "./tool-approval-view";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

const view = (input: unknown, tool = "send", server?: string, runtimeTool?: string) =>
    render(
        <ToolApprovalView
            canAllowForAPeriod
            disabled={false}
            heading="Send a message"
            input={input}
            inputOpen
            isOwner
            onRespond={vi.fn()}
            runtimeTool={runtimeTool}
            server={server}
            submitted={null}
            tool={tool}
        />,
    );

const ALWAYS = /Always allow/u;
const NOT_ALL_SHOWN = /Scroll to read all of it/u;
const FOR_TODAY = /Allow for today/u;
const FOR_AN_HOUR = /Allow for 1 hour/u;

describe("the card for a tool call that waits", () => {
    it("says on every button that allows, not only on Approve, that there is more to read", () => {
        view({ text: "hello" });

        const note = screen.getByText(NOT_ALL_SHOWN);

        for (const name of ["Approve send once", ALWAYS, FOR_AN_HOUR, FOR_TODAY]) {
            expect(screen.getByRole("button", { name }).getAttribute("aria-describedby")).toBe(note.id);
        }

        expect(screen.getByRole("button", { name: "Deny send" }).hasAttribute("aria-describedby")).toBe(false);
    });

    it("spells a hidden character in its arguments, warns once and offers no way to remember the answer", () => {
        view({ text: "hello \u{202E}world" });

        expect(screen.getByRole("img", { name: "U+202E, right-to-left override" })).toBeTruthy();
        expect(document.body.textContent).not.toContain("\u{202E}");
        expect(screen.getByRole("alert").textContent).toContain("hidden characters");
        expect(screen.getByRole("button", { name: "Approve send once" }).getAttribute("aria-describedby")?.split(" ")).toContain(screen.getByRole("alert").id);
        expect(screen.queryByRole("button", { name: ALWAYS })).toBeNull();
        expect(screen.queryByRole("button", { name: FOR_AN_HOUR })).toBeNull();
        expect(screen.getByRole("button", { name: "Deny send" })).toBeTruthy();
    });

    it("warns when the part of the request it does not draw holds a hidden character", () => {
        render(
            <ToolApprovalView
                canAllowForAPeriod
                disabled={false}
                hasHiddenText
                heading="Send a message"
                input="cut here"
                isOwner
                onRespond={vi.fn()}
                submitted={null}
                tool="send"
            />,
        );

        expect(screen.getByRole("alert").textContent).toContain("hidden characters");
        expect(screen.queryByRole("button", { name: ALWAYS })).toBeNull();
    });

    it("marks a look-alike space in the argument that holds a command, printed by the server or not, and does not warn", () => {
        const input = { command: "rm\u{A0}-rf", note: "10\u{A0}%" };

        for (const shown of [input, JSON.stringify(input, null, 2)]) {
            const { unmount } = view(shown, "shellExecution");

            expect(screen.getAllByRole("img")).toHaveLength(1);
            expect(screen.getByRole("img", { name: "U+00A0, no-break space" })).toBeTruthy();
            expect(screen.queryByRole("alert")).toBeNull();
            expect(screen.getByRole("button", { name: ALWAYS })).toBeTruthy();
            unmount();
        }
    });

    it("draws a mark as it was judged, though the JSON around it looks like one Hebrew line", () => {
        const input = { note: "\u{5D0}\nrm a\u{200E}b" };

        view(input);

        const judged = screen.getByRole("img", { name: "U+200E, left-to-right mark" }).className;

        expect(screen.getByRole("alert")).toBeTruthy();
        cleanup();
        view({ note: "\u{5D0}\u{200E}" });

        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.getByRole("img", { name: "U+200E, left-to-right mark" }).className).not.toBe(judged);
    });

    it("says that the rest is folded, and does not warn for many ordinary marks", () => {
        view({ text: "می\u{200C}خواهم ".repeat(1200) });

        expect(document.body.textContent).toContain("too many hidden characters to mark each one");
        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.getByRole("button", { name: ALWAYS })).toBeTruthy();
    });

    it("spells the tool's name in the names of its buttons", () => {
        view({}, "read\u{200B}_file");

        expect(screen.getByRole("button", { name: "Approve read<U+200B>_file once" })).toBeTruthy();
        expect(screen.getByRole("button", { name: "Deny read<U+200B>_file" })).toBeTruthy();
    });

    it("draws a look-alike space of the arguments as an ordinary one, and a private use character as a quiet mark", () => {
        view({ text: "Prix\u{A0}: 10\u{202F}\u{20AC}", other: "a\u{E000}b" });

        expect(screen.getByRole("img", { name: "U+E000, private use character" })).toBeTruthy();
        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.getByRole("button", { name: ALWAYS })).toBeTruthy();
    });

    it("warns for a carriage return in an argument, which its JSON text writes as a plain `\\r`", () => {
        view({ command: "ls\r" });

        expect(screen.getByRole("alert").textContent).toContain("hidden characters");
        expect(screen.queryByRole("button", { name: ALWAYS })).toBeNull();
    });

    it("does not warn for a byte order mark that starts a computer's file write, which the card names as a server's tool, and offers Always allow", () => {
        view({ content: "\u{FEFF}hello", path: "a.txt" }, "fs_write", "My laptop", "device_ab12cd__fs_write");

        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.getByRole("button", { name: ALWAYS })).toBeTruthy();
    });

    it("warns for the same mark in the `content` of a server's tool named like a file write, and offers no way to remember", () => {
        view({ content: "\u{FEFF}hello", path: "a.txt" }, "fs_write", "Files", "mcp_files__fs_write");

        expect(screen.getByRole("alert").textContent).toContain("hidden characters");
        expect(screen.queryByRole("button", { name: ALWAYS })).toBeNull();
        expect(screen.queryByRole("button", { name: FOR_AN_HOUR })).toBeNull();
    });

    it("warns for one at the start of the path of a file write", () => {
        view({ content: "hello", path: "\u{FEFF}a.txt" }, "fs_write", "My laptop", "device_ab12cd__fs_write");

        expect(screen.getByRole("alert")).toBeTruthy();
    });

    it("warns for a mark inside a computer's file write, and for one at the start of any tool that is not named", () => {
        view({ content: "a\u{FEFF}b", path: "a.txt" }, "fs_write", "My laptop", "device_ab12cd__fs_write");

        expect(screen.getByRole("alert")).toBeTruthy();
        cleanup();
        view({ content: "\u{FEFF}hello", path: "a.txt" });

        expect(screen.getByRole("alert")).toBeTruthy();
    });

    it("takes the server's word on the arguments over reading their printed text", () => {
        view(JSON.stringify({ content: "\u{FEFF}hello" }), "fs_write", "My laptop", "device_ab12cd__fs_write");

        expect(screen.getByRole("alert")).toBeTruthy();
        cleanup();
        render(
            <ToolApprovalView
                canAllowForAPeriod
                disabled={false}
                heading="Send a message"
                input={JSON.stringify({ content: "\u{FEFF}hello" })}
                inputHidesText={false}
                inputOpen
                isOwner
                onRespond={vi.fn()}
                submitted={null}
                tool="fs_write"
            />,
        );

        expect(screen.queryByRole("alert")).toBeNull();
    });

    it("keeps its other answers for plain arguments", () => {
        view({ text: "hello world" });

        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.getByRole("button", { name: ALWAYS })).toBeTruthy();
        expect(screen.getByRole("button", { name: FOR_AN_HOUR })).toBeTruthy();
    });
});
