/* eslint-disable testing-library/no-node-access -- focus placement (document.activeElement) is what the keyboard test asserts */

/**
 * The outline rail beside the message list: one control per user prompt, a jump on activation,
 * and the prompt being read marked. Found by role and accessible name, so the test holds for any markup.
 */

import { QueryClient, QueryClientProvider, skipToken } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const harness = vi.hoisted(() => {
    return {
        jumps: [] as { id: string; options: unknown }[],
        messages: [] as { _creationTime?: number; id: string; role: string; text: string }[],
        threadId: "thread-1",
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        Trans: ({ children }: { children: unknown }) => children,
        useLingui: () => {
            return { i18n: { locale: "en" }, t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        // A fully loaded chat: the server outline is not read.
        useChatMessages: () => {
            return { isStreaming: false, loadMore: () => {}, messages: harness.messages, messagesReady: true, messagesStatus: "Exhausted" };
        },
        useChatThread: () => {
            return { isNewThread: false, model: "test-model", thread: undefined, threadId: harness.threadId };
        },
    };
});

vi.mock("@/lib/lunora/crpc", () => {
    const leaf = {
        queryKey: () => ["prompt-outline"],
        queryOptions: () => {
            return { queryFn: skipToken, queryKey: ["prompt-outline"] };
        },
    };
    // Any depth of namespace (`crpc.a.b.fn`) ends at `leaf`.
    const namespace: unknown = new Proxy(
        {},
        { get: (_target, key) => (typeof key === "string" && Object.hasOwn(leaf, key) ? leaf[key as keyof typeof leaf] : namespace) },
    );

    return { useCRPC: () => namespace };
});

vi.mock("@/hooks/use-after-first-paint", () => {
    return { default: () => true };
});

vi.mock("./message-list", () => {
    return {
        scrollToMessage: (id: string, options: unknown) => {
            harness.jumps.push({ id, options });
        },
    };
});

const { default: ThreadMinimap } = await import("./thread-minimap");
const { default: formatMessageTime } = await import("./format-message-time");

const HOUR = 60 * 60 * 1000;
const BASE_TIME = Date.UTC(2026, 11, 1, 9, 0, 0);
const VIEWPORT = 800;
/** A little over the card's open delay in the component. */
const CARD_OPEN_DELAY_MS = 100;

const ANY_JUMP = /^Jump to prompt/;
const FIRST_JUMP = /^Jump to prompt 1: /;
const SECOND_JUMP = /^Jump to prompt 2/;
const THIRD_JUMP = /^Jump to prompt 3: /;
const TIME_OF_SECOND_PROMPT = formatMessageTime(Date.UTC(2026, 11, 1, 12, 0, 0), "en");
const GAP_JUMP = /^Jump to prompt 2, .* after the previous prompt: Second question$/;

const prompt = (id: string, text: string, hoursAfterStart = 0) => {
    return { _creationTime: BASE_TIME + hoursAfterStart * HOUR, id, role: "user", text };
};
const reply = (id: string) => {
    return { _creationTime: BASE_TIME, id, role: "assistant", text: "An answer" };
};

const seed = () => {
    harness.messages = [prompt("p1", "First question"), reply("a1"), prompt("p2", "Second question", 3), reply("a2"), prompt("p3", "Third question", 3.5)];
};

const renderRail = (messages = harness.messages) => {
    harness.messages = messages;

    return render(createElement(QueryClientProvider, { client: new QueryClient() }, createElement(ThreadMinimap)));
};

const jumpButtons = () => screen.getAllByRole("button", { name: ANY_JUMP });
const jumpButton = (name: RegExp | string) => screen.getByRole("button", { name });

/** The floating layer measures what it is anchored to; jsdom has no layout, so these observers only need to exist. */
const idle = () => {};

class IdleObserver {
    disconnect = idle;

    observe = idle;

    unobserve = idle;
}

describe("ThreadMinimap", () => {
    beforeEach(() => {
        harness.jumps = [];
        seed();
        vi.stubGlobal("ResizeObserver", IdleObserver);
    });

    afterEach(() => {
        vi.unstubAllGlobals();
        vi.useRealTimers();
    });

    it("lists one control per user prompt, inside a labelled navigation", () => {
        renderRail();

        const nav = screen.getByRole("navigation", { name: "Prompts in this conversation" });
        const buttons = within(nav).getAllByRole("button");

        expect(buttons).toEqual([jumpButton("Jump to prompt 1: First question"), jumpButton(GAP_JUMP), jumpButton("Jump to prompt 3: Third question")]);
    });

    it("renders nothing below three prompts", () => {
        renderRail([prompt("p1", "Only one"), reply("a1"), prompt("p2", "Only two")]);

        expect(screen.queryByRole("navigation")).toBeNull();
    });

    it("describes an attachment-only prompt", () => {
        renderRail([prompt("p1", ""), prompt("p2", "Second question"), prompt("p3", "Third question")]);

        expect(jumpButtons()[0]).toBe(jumpButton("Jump to prompt 1: Attachment only"));
    });

    it("jumps to the prompt's message in this thread on click", async () => {
        const user = userEvent.setup();

        renderRail();
        await user.click(jumpButton(SECOND_JUMP));

        expect(harness.jumps).toEqual([{ id: "p2", options: { threadId: "thread-1" } }]);
    });

    it("is reachable and operable from the keyboard", async () => {
        const user = userEvent.setup();

        renderRail();

        await user.tab();

        expect(document.activeElement).toBe(jumpButton(FIRST_JUMP));

        await user.tab();

        expect(document.activeElement).toBe(jumpButton(SECOND_JUMP));

        await user.keyboard("{Enter}");
        await user.keyboard(" ");

        expect(harness.jumps).toEqual([
            { id: "p2", options: { threadId: "thread-1" } },
            { id: "p2", options: { threadId: "thread-1" } },
        ]);
    });

    it("describes a prompt with the time it was sent", () => {
        renderRail();

        expect(screen.getByRole("button", { description: (content) => content.includes(TIME_OF_SECOND_PROMPT) })).toBe(jumpButton(SECOND_JUMP));
    });

    it("previews the prompt, its send time and the pause before it in a card on focus", () => {
        // Only the timers the card's delay uses: the floating layer's frame loop and the clock stay real.
        vi.useFakeTimers({ toFake: ["clearTimeout", "setTimeout"] });

        renderRail();

        // Closed: only the button's own description carries the time and the pause.
        expect(screen.queryByText("Second question")).toBeNull();
        expect(screen.getAllByText("3h after the previous prompt")).toHaveLength(1);

        act(() => {
            jumpButton(SECOND_JUMP).focus();
        });
        // The card opens after its hover delay.
        act(() => {
            vi.advanceTimersByTime(CARD_OPEN_DELAY_MS);
        });

        expect(screen.getByText("Second question")).toBeTruthy();
        expect(screen.getAllByText("3h after the previous prompt")).toHaveLength(2);
        expect(screen.getAllByText(TIME_OF_SECOND_PROMPT)).toHaveLength(2);
    });

    describe("active prompt", () => {
        const tops = new Map<string, number>();
        // The prompt buttons the rail scrolled into its own view, in order (an element's own scrollIntoView call is its `contexts` entry).
        const scrollIntoView = vi.fn();

        const setTops = (values: Record<string, number>) => {
            for (const [id, top] of Object.entries(values)) {
                tops.set(id, top);
            }
        };
        const scrolled = () => fireEvent.scroll(document.body);
        const current = () => jumpButtons().filter((button) => button.getAttribute("aria-current") === "location");

        beforeEach(() => {
            tops.clear();
            scrollIntoView.mockClear();
            // jsdom has none: the rail scrolls its own active tick into view, which the test records.
            Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { configurable: true, value: scrollIntoView });
            vi.stubGlobal("innerHeight", VIEWPORT);
            // The page is taller than the window, so the reader is not "at the end" of it.
            vi.spyOn(document.documentElement, "scrollHeight", "get").mockReturnValue(10_000);
            vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(VIEWPORT);
            vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => {
                callback(0);

                // Ran already: the hook treats a non-zero handle as a frame still pending.
                return 0;
            });
            vi.stubGlobal("cancelAnimationFrame", () => {});
        });

        afterEach(() => {
            vi.restoreAllMocks();
            Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
            document.querySelector(".message-list")?.remove();
        });

        const renderWithRows = () => {
            // The rows the list tags; the rail reads them from the document, so they exist before it mounts.
            const list = document.createElement("div");

            list.className = "message-list";

            for (const message of harness.messages) {
                const row = document.createElement("div");

                row.dataset.listMessageId = message.id;
                row.getBoundingClientRect = () => {
                    const top = tops.get(message.id) ?? 0;

                    return {
                        bottom: top + 100,
                        height: 100,
                        left: 0,
                        right: 0,
                        toJSON: () => {
                            return {};
                        },
                        top,
                        width: 0,
                        x: 0,
                        y: top,
                    } as DOMRect;
                };
                list.appendChild(row);
            }

            document.body.appendChild(list);

            return renderRail();
        };

        it("marks the last prompt whose row has reached the reading line, and follows the reader", () => {
            // The reading line is half the window: 400.
            setTops({ a1: 120, a2: 700, p1: 50, p2: 600, p3: 1400 });
            renderWithRows();
            scrolled();

            expect(current()).toEqual([jumpButton(FIRST_JUMP)]);

            setTops({ p1: -900, p2: 300, p3: 1100 });
            scrolled();

            expect(current()).toEqual([jumpButton(SECOND_JUMP)]);

            setTops({ p1: -1500, p2: -600, p3: 200 });
            scrolled();

            expect(current()).toEqual([jumpButton(THIRD_JUMP)]);
            // The rail keeps the prompt being read in its own view.
            expect(scrollIntoView.mock.contexts.at(-1)).toBe(jumpButton(THIRD_JUMP));
        });
    });
});
