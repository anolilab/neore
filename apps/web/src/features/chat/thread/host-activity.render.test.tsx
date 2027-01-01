/**
 * The tool rows of a live host turn: a long title wraps rather than cuts, and the tail of a call's output opens at its
 * newest lines and keeps the reader's place once they scroll up.
 */

import { MAX_ACTIVITY_TOOLS } from "@neore/backend/acp/activity";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ComposerRestorePayload } from "@/features/chat/core/utils/composer-restore";
import { onComposerRestore } from "@/features/chat/core/utils/composer-restore";

import type { HostPlanEntry, HostToolRow } from "./host-activity";
import { HostActivity, HostPlan, HostToolCalls } from "./host-activity";

const reader = vi.hoisted(() => {
    return { locale: "en" };
});

vi.mock("@lingui/core/macro", () => {
    return { plural: (count: number, forms: { one: string; other: string }) => (count === 1 ? forms.one : forms.other).split("#").join(String(count)) };
});

vi.mock("@lingui/react/macro", () => {
    return {
        Trans: ({ children }: { children: unknown }) => children,
        useLingui: () => {
            return {
                i18n: {
                    get locale() {
                        return reader.locale;
                    },
                },
                t: (strings: TemplateStringsArray | { message: string }, ...values: unknown[]) =>
                    "message" in strings ? strings.message : String.raw({ raw: strings }, ...values),
            };
        },
    };
});

// jsdom lays nothing out, so the box's size is fixed here; its scroll position is kept as it is set.
const geometry = { clientHeight: 100, scrollHeight: 400 };

const CARGO_TITLE = /^cargo test/u;

const running = (output: string, title = "Run tests"): HostToolRow => {
    return { id: "c1", output, status: "in_progress", title, toolKind: "execute" };
};

const outputBox = (): HTMLElement => screen.getByRole("region", { name: "Output of Run tests" });

beforeEach(() => {
    geometry.clientHeight = 100;
    geometry.scrollHeight = 400;

    Object.defineProperties(HTMLElement.prototype, {
        clientHeight: { configurable: true, get: () => geometry.clientHeight },
        scrollHeight: { configurable: true, get: () => geometry.scrollHeight },
    });
});

const WAITING = /Waiting for the linked server/u;
const NO_SIGN = /No sign from it/u;

describe("a coding agent's plan", () => {
    it("puts each task's status at the logical end of its row, so it sits on the far side in right-to-left text", () => {
        render(<HostPlan entries={[{ content: "Read the code", priority: "high", status: "completed" }]} />);

        const status = screen.getByText("Done");

        expect(status.className).toContain("ms-auto");
        expect(status.className).not.toContain("ml-auto");
    });

    it("lets a long unbroken task name wrap, so it cannot push its status out of view", () => {
        render(
            <HostPlan
                entries={[
                    {
                        content: "cargo test -p neore-device-core --features keychain -- acp_terminal::tests::runs_an_allowed",
                        priority: "high",
                        status: "pending",
                    },
                ]}
            />,
        );

        const task = screen.getByText(CARGO_TITLE);

        expect(task.className).toContain("min-w-0");
        expect(task.className).toContain("break-words");
    });
});

describe("a turn that waits for the linked server", () => {
    it("says so in a region that is there before the wait begins", () => {
        const { rerender } = render(<HostActivity activity={undefined} />);
        const regions = screen.getAllByRole("status");

        rerender(<HostActivity activity={{ tools: [], waitsForServer: true }} />);

        expect(regions).toContain(screen.getByText(WAITING));

        rerender(<HostActivity activity={{ tools: [] }} />);
        expect(screen.queryByText(WAITING)).toBeNull();
    });
});

describe("an agent that shows no sign of life", () => {
    it("is told in one line with the minutes, which are not announced again each minute, and the line goes when it moves", () => {
        const { rerender } = render(<HostActivity activity={undefined} />);
        const regions = screen.getAllByRole("status");

        rerender(<HostActivity activity={{ silentMinutes: 12, tools: [] }} />);

        const region = screen.getByText("The agent may be stuck.");

        expect(regions).toContain(region);
        expect(region.textContent).toBe("The agent may be stuck.");
        expect(screen.getByText("No sign from it for 12 min. Stop ends its turn.")).toBeTruthy();

        rerender(<HostActivity activity={{ tools: [] }} />);
        expect(region.textContent).toBe("");
        expect(screen.queryByText(NO_SIGN)).toBeNull();
    });
});

describe("quoting a coding agent's plan", () => {
    const entries: HostPlanEntry[] = [
        { content: "Read the code", priority: "high", status: "completed" },
        { content: "Fix\nthe bug", priority: "high", status: "in_progress" },
    ];

    it("quotes the plan as a task list, linked to no message, and says so once the composer took it", async () => {
        const taken: ComposerRestorePayload[] = [];
        const stop = onComposerRestore((payload) => {
            taken.push(payload);
        });

        render(<HostPlan entries={entries} />);
        await userEvent.click(screen.getByRole("button", { name: "Quote plan" }));
        stop();

        expect(taken).toMatchObject([{ append: true, quote: { messageId: "", text: "- [x] Read the code\n- [ ] Fix the bug" } }]);
        expect(screen.queryByText("Quoted in composer")).toBeNull();

        act(() => taken[0]?.onQuoted?.(true));

        expect(screen.getByText("Quoted in composer")).toBeTruthy();
    });

    it("stops saying so when the plan has changed since, or the composer refused it", async () => {
        const answers = [true, false];
        const stop = onComposerRestore((payload) => payload.onQuoted?.(answers.shift() === true));
        const { rerender } = render(<HostPlan entries={entries} />);

        await userEvent.click(screen.getByRole("button", { name: "Quote plan" }));

        expect(screen.getByText("Quoted in composer")).toBeTruthy();

        rerender(<HostPlan entries={entries.slice(0, 1)} />);

        expect(screen.queryByText("Quoted in composer")).toBeNull();

        rerender(<HostPlan entries={entries} />);
        await userEvent.click(screen.getByRole("button", { name: "Quote plan" }));
        stop();

        expect(screen.queryByText("Quoted in composer")).toBeNull();
    });
});

describe("a coding agent's tool calls", () => {
    /** The first live region is the tool calls'; the second is the wait for a linked server. */
    const toolRegion = () => screen.getAllByRole("status")[0] as HTMLElement;

    it("announces a call that finishes after the turn starts, even when its first report is already finished", () => {
        const { rerender } = render(<HostActivity activity={undefined} />);

        rerender(<HostActivity activity={{ tools: [{ id: "c1", output: "", status: "completed", title: "Run tests", toolKind: "execute" }] }} />);

        expect(toolRegion().textContent).toContain("Run tests");
    });

    it("reads out a second call that finishes with the same outcome as the first", () => {
        const done = (id: string): HostToolRow => {
            return { id, output: "", status: "completed", title: "Run tests", toolKind: "execute" };
        };
        const { rerender } = render(<HostToolCalls tools={[done("c1")]} />);
        // The announcement is a new element each time; Testing Library has no query for that identity.
        // eslint-disable-next-line testing-library/no-node-access -- the region's child element is what changes between announcements
        const first = toolRegion().firstElementChild;

        rerender(<HostToolCalls tools={[done("c1"), done("c2")]} />);

        // eslint-disable-next-line testing-library/no-node-access -- see above
        expect(toolRegion().firstElementChild).not.toBe(first);
    });

    it("lets a long title wrap instead of cutting it off", () => {
        render(<HostToolCalls tools={[running("", "cargo test -p neore-device-core --features keychain -- acp_terminal::tests::runs_an_allowed")]} />);

        const title = screen.getByText(CARGO_TITLE);

        expect(title.className).not.toContain("truncate");
        expect(title.className).toContain("break-all");
    });

    it("opens a growing output at its newest lines", () => {
        const { rerender } = render(<HostToolCalls tools={[running("line 1")]} />);

        expect(outputBox().scrollTop).toBe(400);

        geometry.scrollHeight = 500;
        rerender(<HostToolCalls tools={[running("line 1\nline 2")]} />);

        expect(outputBox().scrollTop).toBe(500);
    });

    it("keeps the place of a reader who scrolled up, while the output keeps growing", () => {
        const { rerender } = render(<HostToolCalls tools={[running("line 1")]} />);
        const box = outputBox();

        box.scrollTop = 0;
        fireEvent.scroll(box);
        geometry.scrollHeight = 500;
        rerender(<HostToolCalls tools={[running("line 1\nline 2")]} />);

        expect(box.scrollTop).toBe(0);
    });

    it("formats a command's exit code for the reader's locale, in the row and in its announcement", () => {
        const digit = new Intl.NumberFormat("ar-EG").format(1);

        reader.locale = "ar-EG";

        try {
            const { rerender } = render(<HostToolCalls tools={[running("")]} />);

            rerender(<HostToolCalls tools={[{ ...running(""), exit: { code: 1 }, status: "failed" }]} />);

            expect(screen.getByText(`Exited with code ${digit}`)).toBeTruthy();
            expect(toolRegion().textContent).toBe(`Run tests: Failed. Exited with code ${digit}`);
        } finally {
            reader.locale = "en";
        }
    });

    it("keeps a command's status region in place from the start and fills it when the command finishes", () => {
        const { rerender } = render(<HostToolCalls tools={[running("")]} />);
        const region = toolRegion();

        expect(region.textContent).toBe("");

        rerender(<HostToolCalls tools={[{ ...running(""), status: "completed" }]} />);

        expect(toolRegion()).toBe(region);
        expect(region.textContent).toBe("Run tests: Done");
    });

    it("announces nothing for the commands already finished when the list first shows", () => {
        render(
            <HostToolCalls
                tools={[
                    { id: "c1", status: "completed", title: "Run tests", toolKind: "execute" },
                    { exit: { code: 2 }, id: "c2", status: "failed", title: "Build", toolKind: "execute" },
                ]}
            />,
        );

        expect(toolRegion().textContent).toBe("");
    });

    it("announces a command that first shows up already finished, in the region that was already there", () => {
        const { rerender } = render(<HostToolCalls tools={[running("")]} />);
        const region = toolRegion();

        rerender(<HostToolCalls tools={[running(""), { id: "c2", status: "completed", title: "Build", toolKind: "execute" }]} />);

        expect(toolRegion()).toBe(region);
        expect(region.textContent).toBe("Build: Done");
    });

    it("moves the reader's focus to the tool row when its output is cleared while they are in it", () => {
        const { rerender } = render(<HostToolCalls tools={[running("line 1")]} />);

        outputBox().focus();
        rerender(<HostToolCalls tools={[running("")]} />);

        // eslint-disable-next-line testing-library/no-node-access -- focus placement (document.activeElement) is what this asserts
        expect(document.activeElement).toBe(screen.getByRole("listitem"));
    });

    it("follows the newest lines again once the reader is back at the bottom", () => {
        const { rerender } = render(<HostToolCalls tools={[running("line 1")]} />);
        const box = outputBox();

        box.scrollTop = 0;
        fireEvent.scroll(box);
        box.scrollTop = 400;
        fireEvent.scroll(box);
        geometry.scrollHeight = 500;
        rerender(<HostToolCalls tools={[running("line 1\nline 2")]} />);

        expect(box.scrollTop).toBe(500);
    });
});

const STEP_TITLE = /^step \w+$/u;
const EARLIER_STEPS = /earlier steps$/iu;
const THREE_EARLIER_STEPS = /^3 earlier steps$/u;

describe("the fold of a running turn's finished calls", () => {
    const call = (id: string, status: HostToolRow["status"] = "completed"): HostToolRow => {
        return { id, status, title: `step ${id}`, toolKind: "read" };
    };
    const calls = (...ids: string[]): HostToolRow[] => ids.map((id) => call(id));
    const titles = (): string[] => screen.queryAllByText(STEP_TITLE).map((node) => node.textContent);
    const fold = (name = EARLIER_STEPS): HTMLElement => screen.getByRole("button", { name });

    it("keeps the newest two and every call that waits, failed or was declined, and opens to all of them", async () => {
        const user = userEvent.setup();

        render(
            <HostToolCalls
                tools={[
                    call("a"),
                    call("b", "failed"),
                    call("c", "cancelled"),
                    call("d", "declined"),
                    call("e", "pending"),
                    call("f"),
                    call("g"),
                    call("h", "in_progress"),
                ]}
            />,
        );

        expect(titles()).toEqual(["step b", "step d", "step e", "step g", "step h"]);
        expect(fold(THREE_EARLIER_STEPS).getAttribute("aria-expanded")).toBe("false");

        await user.click(fold());

        expect(fold().getAttribute("aria-expanded")).toBe("true");
        expect(titles()).toEqual(["step a", "step b", "step c", "step d", "step e", "step f", "step g", "step h"]);
    });

    it("folds nothing while one row would only replace one row", () => {
        render(<HostToolCalls tools={calls("a", "b", "c")} />);

        expect(screen.queryByRole("button")).toBeNull();
        expect(titles()).toEqual(["step a", "step b", "step c"]);
    });

    it("never folds the row that holds focus, until the reader closes the fold", async () => {
        const user = userEvent.setup();
        const { rerender } = render(<HostToolCalls tools={calls("a", "b", "c")} />);

        const row = screen.getAllByRole("listitem")[1] as HTMLElement;

        await user.click(row);
        rerender(<HostToolCalls tools={calls("a", "b", "c", "d", "e", "f")} />);

        expect(titles()).toEqual(["step b", "step e", "step f"]);
        expect(row.matches(":focus")).toBe(true);

        await user.click(fold());
        await user.click(fold());

        expect(titles()).toEqual(["step e", "step f"]);
    });

    it("keeps the row whose output the reader scrolled up in, which takes no focus", () => {
        const tools = [{ ...call("a"), output: "many lines" }, call("b"), call("c")];
        const { rerender } = render(<HostToolCalls tools={tools} />);

        fireEvent.scroll(screen.getByRole("region", { name: "Output of step a" }), { target: { scrollTop: 20 } });
        rerender(<HostToolCalls tools={[...tools, call("d"), call("e")]} />);

        expect(titles()).toEqual(["step a", "step d", "step e"]);
    });

    it("gives no number once earlier calls may have been left out of what was sent", () => {
        render(<HostToolCalls tools={Array.from({ length: MAX_ACTIVITY_TOOLS }, (_, index) => call(String(index)))} />);

        expect(screen.getByRole("button", { name: "Earlier steps" })).toBeDefined();
    });

    it("announces a call that finishes while it is folded away", () => {
        const { rerender } = render(<HostToolCalls tools={[call("a", "in_progress"), call("b"), call("c"), call("d")]} />);

        rerender(<HostToolCalls tools={[call("a"), call("b"), call("c"), call("d")]} />);

        expect(screen.getByRole("status").textContent).toContain("step a: Done");
        expect(titles()).toEqual(["step c", "step d"]);
    });
});
