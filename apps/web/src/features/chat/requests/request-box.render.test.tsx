// @vitest-environment jsdom

/** A box that does not show all of an agent's text says so under it, and the card's Allow button carries that line. */
import { act, render, screen } from "@testing-library/react";
import type { FC, ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CutBoxes, describedBy, RequestBox, RequestTextBox, useCutBoxes } from "./request-box";

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

const NOTE = /Scroll to read all of it/u;

/** What the browser would measure: jsdom lays nothing out, so every size is 0. */
const size = { clientHeight: 0, clientWidth: 0, scrollHeight: 0, scrollWidth: 0 };

const observer = { resized: () => {} };

beforeEach(() => {
    Object.assign(size, { clientHeight: 128, clientWidth: 400, scrollHeight: 128, scrollWidth: 400 });

    for (const name of ["clientHeight", "clientWidth", "scrollHeight", "scrollWidth"] as const) {
        vi.spyOn(Element.prototype, name, "get").mockImplementation(() => size[name]);
    }

    vi.stubGlobal(
        "ResizeObserver",
        // eslint-disable-next-line prefer-arrow-callback -- a constructor mock must be a `function`
        vi.fn(function ResizeObserverStub(callback: () => void) {
            observer.resized = callback;

            return { disconnect: vi.fn(), observe: vi.fn() };
        }),
    );
});

afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

const Card: FC<{ children: ReactNode }> = ({ children }) => {
    const { noteIds, report } = useCutBoxes();

    return (
        <CutBoxes report={report}>
            {children}
            <button aria-describedby={describedBy(...noteIds)} type="button">
                Allow
            </button>
        </CutBoxes>
    );
};

const command = (text: string) =>
    render(
        <Card>
            <RequestTextBox aria-label="Command" text={text}>
                {text}
            </RequestTextBox>
        </Card>,
    );

const allowDescription = () => screen.getByRole("button", { name: "Allow" }).getAttribute("aria-describedby");

describe("the box of a request's text", () => {
    it("says how many lines a command has when some are out of view, outside the part that scrolls, and describes Allow with it", () => {
        size.scrollHeight = 1200;
        command(`ls${"\n".repeat(60)}rm -rf x`);

        const note = screen.getByText("61 lines. Scroll to read all of it.");

        expect(screen.getByRole("region", { name: "Command" }).contains(note)).toBe(false);
        expect(allowDescription()).toBe(note.id);
    });

    it("says nothing when everything fits, and can still be reached by keyboard", () => {
        command("ls\nls");

        expect(screen.queryByText(NOTE)).toBeNull();
        expect(allowDescription()).toBeNull();
        expect(screen.getByRole("region", { name: "Command" }).tabIndex).toBe(0);
    });

    it("says it of one long line that wraps out of view", () => {
        size.scrollHeight = 900;
        command("a".repeat(9000));

        expect(screen.getByText("Too long to show at once. Scroll to read all of it.")).toBeTruthy();
    });

    it("shows the line while the box was not drawn, and takes it away once a measurement says that everything fits", () => {
        size.clientHeight = 0;
        command("ls");

        expect(allowDescription()).toBe(screen.getByText(NOTE).id);

        size.clientHeight = 128;
        act(() => observer.resized());

        expect(screen.queryByText(NOTE)).toBeNull();
        expect(allowDescription()).toBeNull();
    });

    it("says it when only a block inside the box scrolls, such as a code block of a plan", () => {
        render(
            <Card>
                <RequestBox aria-label="Plan">
                    <pre
                        ref={(element) => {
                            if (element) {
                                Object.defineProperty(element, "scrollWidth", { value: 900 });
                            }
                        }}
                        style={{ overflowX: "auto" }}
                    >
                        rm -rf x
                    </pre>
                </RequestBox>
            </Card>,
        );

        expect(allowDescription()).toBe(screen.getByText(NOTE).id);
    });
});
