import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ComposerRestorePayload } from "@/features/chat/core/utils/composer-restore";
import { onComposerRestore } from "@/features/chat/core/utils/composer-restore";

vi.mock("@lingui/react/macro", () => {
    return {
        Trans: ({ children }: { children: unknown }) => children,
        useLingui: () => {
            return { i18n: { locale: "en" }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

const { default: FileQuoteBar } = await import("./file-quote-bar");

const READ_AT = new Date(2026, 11, 21, 14, 32).getTime();
const TOO_LARGE = "Quote up to 60 lines or 8 KiB at a time. Select less and try again.";

/** What the composer would be asked to take, read off the channel the way a composer does. */
const requested = (): ComposerRestorePayload[] => {
    const taken: ComposerRestorePayload[] = [];

    onComposerRestore((payload) => {
        taken.push(payload);
    })();

    return taken;
};

/** A composer mounted before the click, answering the way the coding-agent composer does: `added` says whether it took the quote. */
const composer = (added: boolean): { stop: () => void; taken: ComposerRestorePayload[] } => {
    const taken: ComposerRestorePayload[] = [];
    const stop = onComposerRestore((payload) => {
        taken.push(payload);
        payload.onQuoted?.(added);
    });

    return { stop, taken };
};

const mount = (selection: { endLine: number; startLine: number; text: string | undefined }, incompleteLine?: number) =>
    render(<FileQuoteBar incompleteLine={incompleteLine} path="src/lib/a.ts" readAt={READ_AT} selection={selection} threadId="thread-1" />);

afterEach(() => {
    // A request nobody took must not reach the next test.
    requested();
});

describe("the quote bar of the Files view", () => {
    it("names the selected lines, and quotes them for this thread's composer with where they came from", async () => {
        const { stop, taken } = composer(true);

        mount({ endLine: 3, startLine: 2, text: "  one\n  two" });

        expect(screen.getByRole("status").textContent).toBe("Selected lines 2-3");

        await userEvent.click(screen.getByRole("button", { name: "Quote in message" }));
        stop();

        expect(taken).toEqual([
            {
                append: true,
                files: [],
                onQuoted: expect.any(Function),
                quote: {
                    file: { endLine: 3, path: "src/lib/a.ts", startLine: 2, threadId: "thread-1", viewedAt: READ_AT },
                    messageId: "",
                    text: "  one\n  two",
                },
                text: "",
            },
        ]);
        expect(screen.getByRole("status").textContent).toBe("Quoted in composer");
    });

    it("does not say the lines were quoted when the composer refused them", async () => {
        const { stop, taken } = composer(false);

        mount({ endLine: 3, startLine: 2, text: "one\ntwo" });
        await userEvent.click(screen.getByRole("button", { name: "Quote in message" }));
        stop();

        expect(taken).toHaveLength(1);
        expect(screen.getByRole("status").textContent).toBe("Selected lines 2-3");
    });

    it("stops saying the lines were quoted when a later attempt is refused, or taken by no composer", async () => {
        const accepting = composer(true);

        mount({ endLine: 3, startLine: 2, text: "one\ntwo" });

        const quote = screen.getByRole("button", { name: "Quote in message" });

        await userEvent.click(quote);
        accepting.stop();

        expect(screen.getByRole("status").textContent).toBe("Quoted in composer");

        // The chip was taken out and the lines are quoted again, over the limit: the composer says no.
        const refusing = composer(false);

        await userEvent.click(quote);
        refusing.stop();

        expect(screen.getByRole("status").textContent).toBe("Selected lines 2-3");

        const again = composer(true);

        await userEvent.click(quote);
        again.stop();

        expect(screen.getByRole("status").textContent).toBe("Quoted in composer");

        // No composer answers this time.
        await userEvent.click(quote);

        expect(screen.getByRole("status").textContent).toBe("Selected lines 2-3");
    });

    it("does not say the lines were quoted while no composer has taken them", async () => {
        mount({ endLine: 3, startLine: 2, text: "one\ntwo" });
        await userEvent.click(screen.getByRole("button", { name: "Quote in message" }));

        expect(screen.getByRole("status").textContent).toBe("Selected lines 2-3");
        expect(requested()).toHaveLength(1);
    });

    it("says line, not lines, for one line", () => {
        mount({ endLine: 7, startLine: 7, text: "x" });

        expect(screen.getByRole("status").textContent).toBe("Selected line 7");
    });

    it("is reached and used by keyboard", async () => {
        mount({ endLine: 2, startLine: 2, text: "x" });
        await userEvent.tab();

        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this asserts
        expect(screen.getByRole("button", { name: "Quote in message" })).toBe(document.activeElement);

        await userEvent.keyboard("{Enter}");

        expect(requested()).toHaveLength(1);
    });

    it("refuses more than 60 lines where the person can read it, stays reachable, and sends nothing", async () => {
        mount({ endLine: 61, startLine: 1, text: "x" });

        const button = screen.getByRole("button", { name: "Quote in message" });

        expect(screen.getByRole("status").textContent).toBe(TOO_LARGE);
        expect(button.getAttribute("aria-disabled")).toBe("true");
        expect(button.getAttribute("aria-describedby")).toBe(screen.getByRole("status").id);

        await userEvent.tab();
        await userEvent.keyboard("{Enter}");

        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this asserts
        expect(document.activeElement).toBe(button);
        expect(requested()).toEqual([]);
    });

    it("refuses a selection that reaches the last line of a preview cut at its size cap, and sends nothing", async () => {
        mount({ endLine: 12, startLine: 10, text: "a\nb\nc" }, 12);

        const button = screen.getByRole("button", { name: "Quote in message" });

        expect(screen.getByRole("status").textContent).toBe("The last line is cut off in this preview, so it cannot be quoted. Select the lines above it.");
        expect(button.getAttribute("aria-disabled")).toBe("true");

        await userEvent.click(button);

        expect(requested()).toEqual([]);
    });

    it("quotes the whole lines above a cut-off last line", () => {
        mount({ endLine: 11, startLine: 10, text: "a\nb" }, 12);

        expect(screen.getByRole("status").textContent).toBe("Selected lines 10-11");
        expect(screen.getByRole("button", { name: "Quote in message" }).getAttribute("aria-disabled")).toBe("false");
    });

    it("takes exactly 60 lines", () => {
        mount({ endLine: 60, startLine: 1, text: "x" });

        expect(screen.getByRole("button", { name: "Quote in message" }).getAttribute("aria-disabled")).toBe("false");
    });

    it("refuses more than 8 KiB, and a selection too long to have been read", async () => {
        const { rerender } = mount({ endLine: 2, startLine: 1, text: "a".repeat(8193) });

        expect(screen.getByRole("status").textContent).toBe(TOO_LARGE);

        rerender(<FileQuoteBar path="src/lib/a.ts" readAt={READ_AT} selection={{ endLine: 2, startLine: 1, text: undefined }} threadId="thread-1" />);
        await userEvent.click(screen.getByRole("button", { name: "Quote in message" }));

        expect(screen.getByRole("status").textContent).toBe(TOO_LARGE);
        expect(requested()).toEqual([]);
    });

    it("says so when the selected lines are blank, and quotes nothing", async () => {
        mount({ endLine: 3, startLine: 2, text: "\n\u{200B}" });
        await userEvent.click(screen.getByRole("button", { name: "Quote in message" }));

        expect(screen.getByRole("status").textContent).toBe("Those lines could not be quoted.");
        expect(requested()).toEqual([]);
    });
});
