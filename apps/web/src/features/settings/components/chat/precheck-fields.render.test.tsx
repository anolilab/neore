import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { PrecheckFormState } from "./precheck-fields";
import PrecheckFields, { EMPTY_PRECHECK, precheckFormFromRow, precheckFromForm, precheckIsIncomplete } from "./precheck-fields";

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return {
                i18n: { _: (descriptor: { id: string }) => descriptor.id, locale: "en" },
                t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values),
            };
        },
    };
});

// The chats the picker is offered: a locked one comes as a stub, with no title.
const offered = vi.hoisted(() => {
    return { page: [{ _id: "thread-1", title: "Weekly sync" }] as { _id: string; lockedAt?: number; title: string }[] };
});

vi.mock("@tanstack/react-query", () => {
    return {
        skipToken: Symbol("skipToken"),
        useQuery: () => {
            return { data: { page: offered.page } };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    return {
        useCRPC: () => {
            return {
                chat: {
                    functions: {
                        searchThreads: {
                            queryOptions: () => {
                                return {};
                            },
                        },
                    },
                },
            };
        },
    };
});

const CHECK_FIRST = /Check first/u;
const SELECTOR_HINT = /A tag, #id, \.class, tag\.class or tag#id/u;
const TURN_OFF_COMPUTER = /Turn off the bot's computer/u;
const TURN_OFF_QUIET = /Turn off "Only post when there is something to report"/u;
const EVENT_TRIGGER_HINT = /use an event trigger instead/u;
const COSTS_NOTHING = /costs nothing/u;
const MODEL_SWITCH = /Let a model decide too/u;
const REMOVE_SOURCE = /Remove source/u;
const THREAD_FIELD = /Thread/u;

beforeEach(() => {
    offered.page = [{ _id: "thread-1", title: "Weekly sync" }];
    // The select positions its popup with a ResizeObserver, which jsdom lacks.
    vi.stubGlobal(
        "ResizeObserver",
        class {
            disconnect = vi.fn();

            observe = vi.fn();

            unobserve = vi.fn();
        },
    );
});

const on = (patch: Partial<PrecheckFormState> = {}): PrecheckFormState => {
    return { ...EMPTY_PRECHECK, enabled: true, ...patch };
};

describe("PrecheckFields", () => {
    it("is one switch, off by default, and reports turning it on", () => {
        const onChange = vi.fn();

        render(<PrecheckFields onChange={onChange} precheck={EMPTY_PRECHECK} />);

        expect(screen.queryByLabelText("Page address")).toBeNull();

        fireEvent.click(screen.getByRole("switch", { name: CHECK_FIRST }));

        expect(onChange).toHaveBeenCalledWith({ ...EMPTY_PRECHECK, enabled: true });
    });

    it("cannot be switched on while the bot's computer is on, and says why", () => {
        const onChange = vi.fn();

        render(<PrecheckFields conflict="computer" onChange={onChange} precheck={EMPTY_PRECHECK} />);

        const toggle = screen.getByRole("switch", { name: CHECK_FIRST });

        expect((toggle as HTMLButtonElement).disabled || toggle.getAttribute("aria-disabled") === "true").toBe(true);
        expect(screen.getByText(TURN_OFF_COMPUTER)).toBeTruthy();
    });

    it("cannot be switched on while the routine is quiet, and says why", () => {
        render(<PrecheckFields conflict="quiet" onChange={vi.fn()} precheck={EMPTY_PRECHECK} />);

        const toggle = screen.getByRole("switch", { name: CHECK_FIRST });

        expect((toggle as HTMLButtonElement).disabled || toggle.getAttribute("aria-disabled") === "true").toBe(true);
        expect(screen.getByText(TURN_OFF_QUIET)).toBeTruthy();
    });

    it("says a page watched for changes belongs in an event trigger, and that a skipped run costs nothing", () => {
        render(<PrecheckFields onChange={vi.fn()} precheck={on()} />);

        expect(screen.getByText(EVENT_TRIGGER_HINT)).toBeTruthy();
        expect(screen.getByText(COSTS_NOTHING)).toBeTruthy();
    });

    it("offers a page source and the model switch once on, and reports the address typed", () => {
        const onChange = vi.fn();

        render(<PrecheckFields onChange={onChange} precheck={on()} />);
        fireEvent.change(screen.getByLabelText("Page address"), { target: { value: "https://example.com/invoices" } });

        expect(onChange).toHaveBeenCalledWith(on({ sources: [{ kind: "page", selector: "", threadId: "", url: "https://example.com/invoices" }] }));
        expect(screen.getByRole("switch", { name: MODEL_SWITCH })).toBeTruthy();
    });

    it("ties the selector's guidance to the field, so a screen reader announces it", () => {
        render(<PrecheckFields onChange={vi.fn()} precheck={on()} />);

        const input = screen.getByLabelText("Only this part (optional)");
        const helper = screen.getByText(SELECTOR_HINT);

        expect(helper.getAttribute("id")).toBeTruthy();
        expect(input.getAttribute("aria-describedby")).toBe(helper.getAttribute("id"));
    });

    it("tells the owner that a long page is shown only in part, and to narrow it with a selector", () => {
        render(<PrecheckFields onChange={vi.fn()} precheck={on()} />);

        expect(screen.getByText(SELECTOR_HINT).textContent).toContain("first 2,000 characters");
        expect(screen.getByText(SELECTOR_HINT).textContent).toContain("narrow it with a selector");
    });

    it("does not offer a locked chat as a thread to check, and still names one that is already selected", () => {
        offered.page = [
            { _id: "thread-1", title: "Weekly sync" },
            { _id: "thread-locked", lockedAt: 5, title: "" },
        ];

        const thread = { kind: "thread" as const, selector: "", threadId: "", url: "" };
        const { rerender } = render(<PrecheckFields onChange={vi.fn()} precheck={on({ sources: [thread] })} />);

        fireEvent.click(screen.getByRole("combobox", { name: THREAD_FIELD }));

        expect(screen.getByRole("option", { name: "Weekly sync" })).toBeTruthy();
        expect(screen.getAllByRole("option")).toHaveLength(1);

        // An edit keeps showing the locked chat the routine already has, under a name of its own.
        rerender(<PrecheckFields onChange={vi.fn()} precheck={on({ sources: [{ ...thread, threadId: "thread-locked" }] })} />);

        expect(screen.getByRole("combobox", { name: THREAD_FIELD }).textContent).toContain("Selected thread");
    });

    it("still offers thirty unlocked chats when locked ones come first in the list", () => {
        offered.page = [
            ...Array.from({ length: 60 }, (_, index) => {
                return { _id: `locked-${String(index)}`, lockedAt: 5, title: "" };
            }),
            ...Array.from({ length: 40 }, (_, index) => {
                return { _id: `open-${String(index)}`, title: `Chat ${String(index)}` };
            }),
        ];

        render(<PrecheckFields onChange={vi.fn()} precheck={on({ sources: [{ kind: "thread" as const, selector: "", threadId: "", url: "" }] })} />);
        fireEvent.click(screen.getByRole("combobox", { name: THREAD_FIELD }));

        expect(screen.getAllByRole("option")).toHaveLength(30);
        expect(screen.getByRole("option", { name: "Chat 0" })).toBeTruthy();
    });

    it("adds sources up to the limit and removes one but never the last", () => {
        const onChange = vi.fn();
        const { rerender } = render(<PrecheckFields onChange={onChange} precheck={on()} />);

        expect(screen.queryByRole("button", { name: REMOVE_SOURCE })).toBeNull();

        fireEvent.click(screen.getByRole("button", { name: "Add a source" }));
        expect(onChange.mock.calls[0]?.[0].sources).toHaveLength(2);

        const three = on({ sources: [...EMPTY_PRECHECK.sources, ...EMPTY_PRECHECK.sources, ...EMPTY_PRECHECK.sources] });

        rerender(<PrecheckFields onChange={onChange} precheck={three} />);

        expect(screen.queryByRole("button", { name: "Add a source" })).toBeNull();

        fireEvent.click(screen.getByRole("button", { name: "Remove source 2" }));
        expect(onChange.mock.calls.at(-1)?.[0].sources).toHaveLength(2);
    });
});

describe("the option as the form sends it", () => {
    it("sends nothing while it is off, and nothing while a source is incomplete", () => {
        expect(precheckFromForm(EMPTY_PRECHECK)).toBeUndefined();
        expect(precheckIsIncomplete(EMPTY_PRECHECK)).toBe(false);
        expect(precheckFromForm(on())).toBeUndefined();
        expect(precheckIsIncomplete(on())).toBe(true);
    });

    it("sends trimmed sources and the model flag only when it is on", () => {
        const sources = [
            { kind: "page" as const, selector: " #list ", threadId: "", url: " https://example.com/a " },
            { kind: "thread" as const, selector: "", threadId: "thread-1", url: "" },
        ];

        expect(precheckFromForm(on({ sources }))).toEqual({
            sources: [
                { kind: "page", selector: "#list", url: "https://example.com/a" },
                { kind: "thread", threadId: "thread-1" },
            ],
        });
        expect(precheckFromForm(on({ model: true, sources }))?.model).toBe(true);
    });

    it("reads a stored option back into the form, and a routine without one starts switched off", () => {
        expect(precheckFormFromRow(null)).toEqual(EMPTY_PRECHECK);
        expect(precheckFormFromRow({ model: true, sources: [{ kind: "thread", threadId: "thread-1" }] })).toEqual({
            enabled: true,
            model: true,
            sources: [{ kind: "thread", selector: "", threadId: "thread-1", url: "" }],
        });
    });
});
