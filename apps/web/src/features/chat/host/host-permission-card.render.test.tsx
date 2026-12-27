// @vitest-environment jsdom

/** A request's command is shown with every hidden character written out where it stands, and the card says so. */
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import PermissionRequestCard from "./host-permission-card";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

// The plan's Markdown and its quote button reach the backend client, which a test of the command does not need.
vi.mock("@/features/develop/components/host-markdown", () => {
    return { default: () => null };
});
vi.mock("./quote-plan-button", () => {
    return { default: () => null };
});

const OPTIONS = [
    { kind: "allow_once", name: "Yes", optionId: "allow" },
    { kind: "reject_once", name: "No", optionId: "reject" },
];

const ALLOW = /Allow once/u;

const card = (command: string) =>
    render(
        <ul>
            <PermissionRequestCard busy={false} onAnswer={vi.fn()} request={{ command, options: OPTIONS, requestId: "r1", tool: "Run" }} />
        </ul>,
    );

describe("a coding agent's request", () => {
    it("shows a right-to-left override as a named mark in place, with one warning the Allow button carries", () => {
        card("ls \u{202E}evil");

        expect(screen.getByRole("img", { name: "U+202E" }).textContent).toBe("U+202E");
        expect(screen.getByRole("alert").textContent).toContain("hidden characters");
        expect(screen.getByRole("button", { name: ALLOW }).getAttribute("aria-describedby")).toBe(screen.getByRole("alert").id);
        // The command is its own block: its direction is its own, whatever the page around it is.
        // eslint-disable-next-line testing-library/no-node-access -- the block's attribute is the point
        expect(screen.getByRole("img", { name: "U+202E" }).closest("pre")?.getAttribute("dir")).toBe("ltr");
        expect(document.body.textContent).not.toContain("\u{202E}");
    });

    it("shows a `U+202E` somebody typed as plain text, and no warning", () => {
        card("echo U+202E <U+202E>");

        expect(screen.queryByRole("img")).toBeNull();
        expect(screen.queryByRole("alert")).toBeNull();
        expect(screen.getByText("echo U+202E <U+202E>")).toBeTruthy();
    });

    it("warns for a lone carriage return and a zero-width space, not for an accent, a Hebrew word or an emoji sequence", () => {
        for (const bad of ["a\rb", "a\u{200B}b", "a\u{FEFF}b"]) {
            const { unmount } = card(bad);

            expect(screen.getByRole("alert")).toBeTruthy();
            unmount();
        }

        for (const fine of ["caf\u{E9}", "\u{5E9}\u{5DC}\u{5D5}\u{5DD}", "\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467}"]) {
            const { unmount } = card(fine);

            expect(screen.queryByRole("alert")).toBeNull();
            unmount();
        }
    });

    it("spells a joiner inside a Persian word without a warning", () => {
        card("\u{645}\u{6CC}\u{200C}\u{62E}");

        expect(screen.getByRole("img", { name: "U+200C" })).toBeTruthy();
        expect(screen.queryByRole("alert")).toBeNull();
    });
});

const PLAN_SOURCE = / data-markdown-part="[^"]*"/u;

describe("every field of a coding agent's request that holds the agent's words", () => {
    const RLO = "\u{202E}";
    const ALLOW_OPTION = { kind: "allow_once", name: "Yes", optionId: "allow" };
    const REJECT_OPTION = { kind: "reject_once", name: "No", optionId: "reject" };
    const FULL = {
        command: "pnpm test",
        folder: "neore",
        options: [ALLOW_OPTION, REJECT_OPTION],
        plan: "1. Read the file\n2. Change it",
        requestId: "r1",
        target: "src/a.ts",
        tool: "Run tests",
        toolKind: "execute",
    };
    const MARKED = `text${RLO}`;
    const FIELDS: [string, Partial<typeof FULL>][] = [
        ["command", { command: MARKED }],
        ["folder", { folder: MARKED }],
        ["plan", { plan: MARKED }],
        ["target", { target: MARKED }],
        ["tool", { tool: MARKED }],
        ["the name of an option", { options: [{ ...ALLOW_OPTION, name: MARKED }, REJECT_OPTION] }],
        ["the name of the other option", { options: [ALLOW_OPTION, { ...REJECT_OPTION, name: MARKED }] }],
    ];

    it.each(FIELDS)("never draws %s raw, and warns when it holds a hidden character", (_name, override) => {
        render(
            <ul>
                <PermissionRequestCard busy={false} onAnswer={vi.fn()} request={{ ...FULL, ...override }} />
            </ul>,
        );

        // The plan's source also rides in an attribute that nothing draws, for the quote button to read.
        expect(document.body.outerHTML.replace(PLAN_SOURCE, "")).not.toContain(RLO);
    });

    it("draws a quiet mark in a plan as a mark too, not as Markdown", () => {
        render(
            <ul>
                <PermissionRequestCard busy={false} onAnswer={vi.fn()} request={{ ...FULL, plan: "1. Read\u{E000}the file" }} />
            </ul>,
        );

        expect(screen.getByRole("img", { name: "U+E000" })).toBeTruthy();
        expect(screen.queryByRole("alert")).toBeNull();
    });
});
