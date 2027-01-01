// @vitest-environment jsdom

/** A request's command is shown with every hidden character written out where it stands, and the card says so. */
import { requestHidesText } from "@neore/ai/utils/unseen-text";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import type { PendingRequest } from "./host-permission-card";
import PermissionRequestCard from "./host-permission-card";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                // A message with a context comes as a descriptor, not as a template.
                t: (strings: TemplateStringsArray | { message: string }, ...values: unknown[]) =>
                    "message" in strings ? strings.message : String.raw({ raw: strings }, ...values),
            };
        },
    };
});

// The plan's Markdown and its quote button reach the backend client, which a test of the command does not need: a plan drawn as Markdown is raw here.
vi.mock("@/features/develop/components/host-markdown", () => {
    return { default: ({ text }: { text: string }) => <div data-testid="markdown">{text}</div> };
});
vi.mock("./quote-plan-button", () => {
    return { default: () => null };
});

const OPTIONS = [
    { kind: "allow_once", name: "Yes", optionId: "allow" },
    { kind: "reject_once", name: "No", optionId: "reject" },
];

const ALLOW = /Allow once/u;

/** The card of a request, with the word the server sends on it. */
const cardOf = (request: Omit<PendingRequest, "hidesText">, hidesText = requestHidesText(request)) =>
    render(
        <ul>
            <PermissionRequestCard busy={false} onAnswer={vi.fn()} request={{ ...request, hidesText }} />
        </ul>,
    );

const card = (command: string) => cardOf({ command, options: OPTIONS, requestId: "r1", tool: "Run" });

describe("a plan", () => {
    const answerOf = async (options: PendingRequest["options"], name: string) => {
        const onAnswer = vi.fn();

        render(
            <ul>
                <PermissionRequestCard
                    busy={false}
                    changes={{ onClose: vi.fn(), onOpen: vi.fn(), onSend: vi.fn(), onText: vi.fn() }}
                    onAnswer={onAnswer}
                    request={{ options, plan: "1. Do it", requestId: "r1", tool: "Ready to code?" }}
                />
            </ul>,
        );
        await userEvent.click(screen.getByRole("button", { name }));

        return onAnswer.mock.calls;
    };

    it("offers Decline, Ask for changes and Start, in that order, and Start sends the one-time allow", async () => {
        await expect(answerOf(OPTIONS, "Start")).resolves.toStrictEqual([[{ optionId: "allow" }]]);
        expect(screen.getAllByRole("button").map((button) => button.textContent)).toStrictEqual(["Decline", "Ask for changes", "Start"]);
    });

    it("takes Enter for Start and Escape for Decline, and no key for Ask for changes", async () => {
        await answerOf(OPTIONS, "Start");

        expect(screen.getByRole("button", { name: "Start" }).dataset).toHaveProperty("requestPrimary");
        expect(screen.getByRole("button", { name: "Decline" }).dataset).toHaveProperty("requestRefuse");
        expect(Object.keys(screen.getByRole("button", { name: "Ask for changes" }).dataset).filter((key) => key.startsWith("request"))).toStrictEqual([]);
    });

    it("never offers an option that ends the agent's permission checks: with no one-time allow there is no Start", async () => {
        const bypass = { kind: "allow_always", name: "Yes, and bypass permissions", optionId: "bypassPermissions" };

        await answerOf([bypass, { kind: "reject_once", name: "No", optionId: "reject" }], "Decline");

        expect(screen.getAllByRole("button").map((button) => button.textContent)).toStrictEqual(["Decline", "Ask for changes"]);
    });
});

describe("a coding agent's request", () => {
    it("offers Decline first and Allow once last, and only Allow once is filled and takes Enter", () => {
        card("pnpm test");

        const buttons = screen.getAllByRole("button");

        expect(buttons.map((button) => button.textContent)).toStrictEqual(["Decline", "Allow once"]);
        expect(buttons.map((button) => [Object.hasOwn(button.dataset, "requestRefuse"), Object.hasOwn(button.dataset, "requestPrimary")])).toStrictEqual([
            [true, false],
            [false, true],
        ]);
    });

    it("shows a right-to-left override as a named mark in place, with one warning the Allow button carries", () => {
        card("ls \u{202E}evil");

        expect(screen.getByRole("img", { name: "U+202E, right-to-left override" }).textContent).toBe("U+202E");
        expect(screen.getByRole("alert").textContent).toContain("hidden characters");
        expect(screen.getByRole("button", { name: ALLOW }).getAttribute("aria-describedby")?.split(" ")).toContain(screen.getByRole("alert").id);
        // The command has a direction of its own, whatever the page around it is.
        // eslint-disable-next-line testing-library/no-node-access -- the element's attribute is the point
        expect(screen.getByRole("img", { name: "U+202E, right-to-left override" }).closest("bdi")?.getAttribute("dir")).toBe("ltr");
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

        expect(screen.getByRole("img", { name: "U+200C, zero width non-joiner" })).toBeTruthy();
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
        cardOf({ ...FULL, ...override });

        // The plan's source also rides in an attribute that nothing draws, for the quote button to read.
        expect(document.body.outerHTML.replace(PLAN_SOURCE, "")).not.toContain(RLO);
        expect(screen.getByRole("alert").textContent).toContain("hidden characters");
    });

    it("takes the server's word, and judges the request itself when the server does not say", () => {
        const { unmount } = cardOf(FULL, true);

        expect(screen.getByRole("alert")).toBeTruthy();
        unmount();
        render(
            <ul>
                <PermissionRequestCard busy={false} onAnswer={vi.fn()} request={{ ...FULL, command: MARKED }} />
            </ul>,
        );

        expect(screen.getByRole("alert")).toBeTruthy();
    });

    it("shows a plan as it was written when Markdown would draw a hidden character from a reference in it", () => {
        cardOf({ ...FULL, plan: "1. Run &#x202E;gnp.exe" });

        expect(screen.queryByTestId("markdown")).toBeNull();
        expect(screen.getByText("1. Run &#x202E;gnp.exe")).toBeTruthy();
    });

    it("draws a quiet mark in a plan as a mark too, not as Markdown", () => {
        cardOf({ ...FULL, plan: "1. Read\u{E000}the file" });

        expect(screen.getByRole("img", { name: "U+E000, private use character" })).toBeTruthy();
        expect(screen.queryByRole("alert")).toBeNull();
    });
});
