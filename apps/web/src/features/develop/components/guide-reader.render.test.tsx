/* eslint-disable testing-library/no-node-access -- focus and the current step are read off the document */
/** The guide reader: where it starts and what has focus, and the J and K keys between its steps. */

import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { describe, expect, it, vi } from "vitest";

import type { GuideFinding } from "./guide-reader";
import GuideReader from "./guide-reader";

const HEAD = "a".repeat(40);
const PATCH = ["@@ -1,2 +1,3 @@", " a", "-b", "+b2", "+c"].join("\n");
const PATHS = ["src/a.ts", "src/b.ts", "src/c.ts"];

vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray | { message: string }, ...values: unknown[]) =>
        "message" in strings ? strings.message : String.raw({ raw: strings }, ...values);

    return {
        Plural: ({ one, other, value }: { one: string; other: string; value: number }) => (value === 1 ? one : other).replace("#", () => String(value)),
        useLingui: () => {
            return { t: text };
        },
    };
});

vi.mock("@lingui/core/macro", () => {
    return { plural: (count: number, forms: { one: string; other: string }) => (count === 1 ? forms.one : forms.other).replace("#", () => String(count)) };
});

vi.mock("../lib/use-code-source", () => {
    return {
        useCodeSource: () => {
            return {
                files: { data: {}, failure: undefined, retry: vi.fn() },
                listed: PATHS.map((path) => {
                    return { additions: 2, deletions: 1, patch: PATCH, path };
                }),
                patchSha: HEAD,
                setColumn: vi.fn(),
                source: { filesByPath: new Map(PATHS.map((path) => [path, { path }])), filesState: "loaded" },
            };
        },
    };
});

vi.mock("./file-part", () => {
    return {
        default: ({ file }: { file: { path: string } }) => (
            <div data-review-file="">
                <button type="button">{`Code of ${file.path}`}</button>
                <textarea aria-label={`Comment on ${file.path}`} />
            </div>
        ),
        FileDiff: () => null,
    };
});

const stops = PATHS.map((path, index) => {
    return { explanation: "", files: [{ path, ranges: [] }], id: `stop-${String(index + 1)}`, kind: "core" as const, title: `Title ${String(index + 1)}` };
});

const reader = (more: Partial<ComponentProps<typeof GuideReader>> = {}) => (
    <div data-view="guide" tabIndex={-1}>
        <GuideReader
            address={{ number: 7, repository: "octo/hello" }}
            baseBranch="main"
            baseSha="base"
            capabilities={{} as never}
            guide={{ headSha: HEAD, id: "guide-1", stops }}
            headSha={HEAD}
            hostLabel="Host"
            newCommentStore={{} as never}
            onMark={vi.fn()}
            onOpenFile={vi.fn()}
            onRewrite={vi.fn()}
            pullUrl="https://host.example/octo/hello/pull/7"
            readStops={[]}
            showDiff
            {...more}
        />
    </div>
);

const currentStep = (): string | null | undefined => document.querySelector("[aria-current='step']")?.textContent;
const heading = (step: number) => screen.getByRole("heading", { name: `${String(step)}. Title ${String(step)}` });

describe("GuideReader start", () => {
    it("starts at startAt and puts focus on that step's heading", () => {
        render(reader({ startAt: 2 }));

        expect(currentStep()).toContain("Title 2");
        expect(document.activeElement).toBe(heading(2));
    });

    it("starts at the first step that is not read, without taking focus", () => {
        render(reader({ readStops: ["stop-1"] }));

        expect(currentStep()).toContain("Title 2");
        expect(document.activeElement).toBe(document.body);
    });

    it("starts at the first step when everything is read", () => {
        render(reader({ readStops: ["stop-1", "stop-2", "stop-3"] }));

        expect(currentStep()).toContain("Title 1");
        expect(document.activeElement).toBe(document.body);
    });
});

describe("GuideReader keys", () => {
    const panel = () => document.querySelector<HTMLElement>("[data-view]");

    it("moves between the steps with J and K while focus is on the panel above the reader", async () => {
        const user = userEvent.setup();

        render(reader());
        panel()?.focus();
        await user.keyboard("j");

        expect(currentStep()).toContain("Title 2");
        expect(document.activeElement).toBe(heading(2));

        panel()?.focus();
        await user.keyboard("k");

        expect(currentStep()).toContain("Title 1");
    });

    it("leaves J alone in a comment box, with a modifier, and inside the code", async () => {
        const user = userEvent.setup();

        render(reader());

        const box = screen.getByRole("textbox", { name: "Comment on src/a.ts" });

        await user.click(box);
        await user.keyboard("j");

        expect((box as HTMLTextAreaElement).value).toBe("j");
        expect(document.activeElement).toBe(box);

        await user.click(screen.getByRole("button", { name: "Code of src/a.ts" }));
        await user.keyboard("j");

        expect(document.activeElement).toBe(screen.getByRole("button", { name: "Code of src/a.ts" }));

        panel()?.focus();
        await user.keyboard("{Control>}j{/Control}");
        await user.keyboard("{Shift>}J{/Shift}");

        expect(document.activeElement).toBe(panel());
        expect(currentStep()).toContain("Title 1");
    });
});

describe("GuideReader steps", () => {
    it("marks a step with the worst of its open findings, as an icon with a count and in words", () => {
        const at = (id: string, severity: GuideFinding["severity"]): GuideFinding => {
            return { id, line: 2, path: PATHS[1] as string, severity, side: "new", startLine: null, title: id };
        };

        render(reader({ findings: [at("a", "minor"), at("b", "must_fix")] }));

        const [first, second] = within(screen.getByRole("list", { name: "Reading order" })).getAllByRole("listitem");

        expect(first?.textContent).not.toContain("open finding");
        expect(second?.textContent).toContain("2 open findings · Must fix");
    });

    it("leaves it to the page to say that the guide is outdated", () => {
        const other = { headSha: "b".repeat(40), id: "guide-1", stops };
        const view = render(reader({ guide: other }));

        expect(screen.getByRole("button", { name: "Write it again" })).toBeTruthy();

        view.rerender(reader({ guide: other, isOutdated: true }));

        expect(screen.queryByRole("button", { name: "Write it again" })).toBeNull();
    });
});
