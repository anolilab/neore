/**
 * The Ctrl+R prompt search: it lists the person's sent prompts that match, newest first, across their threads; arrow keys
 * pick a row; Enter hands that prompt back as a draft and never sends.
 */
import { QueryClient, QueryClientProvider, skipToken } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { exactClockUser } from "@/lib/exact-clock-user-test-kit";

const { calls, check, prompts, searchList } = vi.hoisted(() => {
    return {
        // Holds the answer of the pick's check, as the time it takes to ask the server does.
        check: { gate: null as Promise<void> | null },
        calls: [] as { args: unknown }[],
        // How many prompts the search lists, as the server's cap of 50 does.
        searchList: { limit: Infinity },
        prompts: [
            { createdAt: 300, messageId: "m-notes", text: "deploy to production", threadId: "t-notes", threadTitle: "Notes" },
            { createdAt: 100, messageId: "m-release", text: "deploy the staging build", threadId: "t-release", threadTitle: "Release" },
            { createdAt: 200, messageId: "m-other", text: "summarise the invoice", threadId: "t-notes", threadTitle: "Notes" },
        ],
    };
});

// Unit tests do not compile the Lingui macros.
vi.mock("@lingui/core/macro", () => {
    return {
        plural: (count: number, forms: { one: string; other: string }) => (count === 1 ? forms.one : forms.other).replace("#", () => String(count)),
    };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

// The search answers from the prompts above, matched on the word the person typed, as the server's word match does.
vi.mock("@/lib/lunora/crpc", () => {
    const searchSentPrompts = {
        queryOptions: (args: unknown) => {
            calls.push({ args });

            return {
                queryFn:
                    args === skipToken
                        ? skipToken
                        : async () => {
                              const needle = (args as { searchQuery: string }).searchQuery.toLowerCase();

                              if (needle === "boom") {
                                  throw new Error("the search could not run");
                              }

                              // The server's answer while the prompt index is still built after a deploy.
                              if (needle === "warming") {
                                  return { preparing: true, prompts: [], truncated: false };
                              }

                              return {
                                  prompts: prompts
                                      .filter((prompt) => prompt.text.split(" ").some((word) => word.startsWith(needle)))
                                      .slice(0, searchList.limit),
                                  truncated: needle === "many",
                              };
                          },
                queryKey: ["searchSentPrompts", args],
            };
        },
    };

    // The pick's check reads that one prompt as it is now, whatever the search's cap leaves out.
    const currentSentPrompt = {
        queryOptions: (args: { messageId: string }) => {
            return {
                queryFn: async () => {
                    await check.gate;

                    const found: { draftFrom?: string; text: string } | undefined = prompts.find((prompt) => prompt.messageId === args.messageId);

                    return found === undefined ? null : { ...(found.draftFrom !== undefined && { draftFrom: found.draftFrom }), text: found.text };
                },
                queryKey: ["currentSentPrompt", args],
            };
        },
    };

    return {
        useCRPC: () => {
            return { chat: { functions: { currentSentPrompt, searchSentPrompts } } };
        },
    };
});

const { default: ComposerPromptSearch } = await import("./composer-prompt-search");

// jsdom has no layout or scrolling; the search asks the highlighted row to scroll into view.
Element.prototype.scrollIntoView = () => {};

// A failed search answers at once: the production client would retry it first.
const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>{children}</QueryClientProvider>
);

/**
 * Past the 200 ms debounce, with the search's answer drawn: fake timers, so no test waits on the clock. React renders what
 * a timer set only when `act` ends, and the query starts from that render, so the timers run again in a second `act`.
 */
const settle = async (ms = 250) => {
    await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
    });
    await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
    });
};

/** Keeps the pick's check from answering until the returned function is called. */
const holdCheck = () => {
    let release: () => void = () => {};

    // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- the web package's TS lib has no Promise.withResolvers
    check.gate = new Promise<void>((resolve) => {
        release = resolve;
    });

    return release;
};

const searchedTexts = () => calls.filter((call) => call.args !== skipToken).map((call) => (call.args as { searchQuery: string }).searchQuery);

describe("ComposerPromptSearch", () => {
    beforeEach(() => {
        vi.useFakeTimers();
    });

    afterEach(() => {
        check.gate = null;
        vi.useRealTimers();
    });

    it("lists the matching prompts from two threads, newest first", async () => {
        const user = exactClockUser();

        render(<ComposerPromptSearch onClose={vi.fn()} onPick={vi.fn()} />, { wrapper });

        await user.type(screen.getByRole("combobox"), "deploy");

        await settle();

        expect(screen.getAllByRole("option")).toHaveLength(2);

        const options = screen.getAllByRole("option");

        expect(options[0]?.textContent).toContain("deploy to production");
        expect(options[0]?.textContent).toContain("Notes");
        expect(options[1]?.textContent).toContain("deploy the staging build");
        expect(options[1]?.textContent).toContain("Release");
        expect(screen.queryByText("summarise the invoice")).toBeNull();
    });

    it("moves the highlight with the arrow keys and Enter hands the picked prompt back, unsent", async () => {
        const user = exactClockUser();

        const onPick = vi.fn();

        render(<ComposerPromptSearch onClose={vi.fn()} onPick={onPick} />, { wrapper });

        const input = screen.getByRole("combobox");

        await user.type(input, "deploy");

        await settle();

        expect(screen.getAllByRole("option")).toHaveLength(2);

        expect(screen.getAllByRole("option")[0]?.getAttribute("aria-selected")).toBe("true");

        act(() => {
            input.focus();
        });
        await user.keyboard("{ArrowDown}");

        expect(screen.getAllByRole("option")[1]?.getAttribute("aria-selected")).toBe("true");

        act(() => {
            input.focus();
        });
        await user.keyboard("{Enter}");

        await settle();

        expect(onPick).toHaveBeenCalledTimes(1);

        expect(onPick).toHaveBeenCalledWith({ text: "deploy the staging build" });
    });

    it("scrolls each newly highlighted row into view", async () => {
        const user = exactClockUser();

        const scrollIntoView = vi.fn();

        Element.prototype.scrollIntoView = scrollIntoView;

        try {
            render(<ComposerPromptSearch onClose={vi.fn()} onPick={vi.fn()} />, { wrapper });

            const input = screen.getByRole("combobox");

            await user.type(input, "deploy");

            await settle();

            expect(screen.getAllByRole("option")).toHaveLength(2);

            act(() => {
                input.focus();
            });
            await user.keyboard("{ArrowDown}");

            const options = screen.getAllByRole("option");

            expect(scrollIntoView).toHaveBeenLastCalledWith({ block: "nearest" });
            expect(scrollIntoView.mock.contexts.at(-1)).toBe(options[1]);

            act(() => {
                input.focus();
            });
            await user.keyboard("{ArrowUp}");

            expect(scrollIntoView.mock.contexts.at(-1)).toBe(options[0]);
        } finally {
            Element.prototype.scrollIntoView = () => {};
        }
    });

    it("waits out the debounce before it searches what was typed", async () => {
        const user = exactClockUser();

        calls.length = 0;

        render(<ComposerPromptSearch onClose={vi.fn()} onPick={vi.fn()} />, { wrapper });

        await user.type(screen.getByRole("combobox"), "deploy");

        // The production debounce is 200 ms: just short of it, nothing has been searched for the new text yet.
        await act(async () => {
            await vi.advanceTimersByTimeAsync(199);
        });

        expect(searchedTexts()).not.toContain("deploy");

        await act(async () => {
            await vi.advanceTimersByTimeAsync(1);
        });

        expect(searchedTexts()).toContain("deploy");
    });

    it("says the search failed, not that nothing matched", async () => {
        const user = exactClockUser();

        render(<ComposerPromptSearch onClose={vi.fn()} onPick={vi.fn()} />, { wrapper });

        await user.type(screen.getByRole("combobox"), "boom");

        await settle();

        expect(screen.getByText("The search failed. Try again.")).toBeTruthy();

        expect(screen.queryByText("No sent prompts match", { exact: false })).toBeNull();
    });

    it("says the search is still being prepared, not that nothing matched, while the index is built", async () => {
        const user = exactClockUser();

        render(<ComposerPromptSearch onClose={vi.fn()} onPick={vi.fn()} />, { wrapper });

        await user.type(screen.getByRole("combobox"), "warming");

        await settle();

        expect(screen.getByRole("status").textContent).toBe("Prompt search is still being prepared. Try again shortly.");
        expect(screen.queryAllByRole("option")).toHaveLength(0);
    });

    it("says when only the best matches were searched", async () => {
        const user = exactClockUser();

        render(<ComposerPromptSearch onClose={vi.fn()} onPick={vi.fn()} />, { wrapper });

        await user.type(screen.getByRole("combobox"), "many");

        await settle();

        expect(screen.getByText("Only the best matches are searched", { exact: false })).toBeTruthy();
    });

    it("keeps the keys it answers from also reaching a global shortcut", async () => {
        const user = exactClockUser();

        const reached: string[] = [];
        const listener = (event: KeyboardEvent) => {
            reached.push(event.key);
        };

        document.addEventListener("keydown", listener);

        try {
            const onPick = vi.fn();

            render(<ComposerPromptSearch onClose={vi.fn()} onPick={onPick} />, { wrapper });

            const input = screen.getByRole("combobox");

            await user.type(input, "deploy");

            await settle();

            expect(screen.getAllByRole("option")).toHaveLength(2);

            // The letters typed are not keys the search answers: they reach the document, as they do anywhere.
            reached.length = 0;
            act(() => {
                input.focus();
            });
            await user.keyboard("{ArrowDown}");
            act(() => {
                input.focus();
            });
            await user.keyboard("{Enter}");

            await settle();

            expect(onPick).toHaveBeenCalledTimes(1);

            expect(reached).toEqual([]);
        } finally {
            document.removeEventListener("keydown", listener);
        }
    });

    it("closes on Escape, and Escape does not reach a global shortcut", async () => {
        const user = exactClockUser();

        const onClose = vi.fn();
        const reached: string[] = [];
        const listener = (event: KeyboardEvent) => {
            reached.push(event.key);
        };

        document.addEventListener("keydown", listener);

        try {
            render(<ComposerPromptSearch onClose={onClose} onPick={vi.fn()} />, { wrapper });

            const input = screen.getByRole("combobox");

            await user.type(input, "deploy");

            await settle();

            expect(screen.getAllByRole("option")).toHaveLength(2);

            // The letters typed are not keys the search answers: they reach the document, as they do anywhere.
            reached.length = 0;
            act(() => {
                input.focus();
            });
            await user.keyboard("{Escape}");

            expect(onClose).toHaveBeenCalledTimes(1);
            expect(reached).toEqual([]);
        } finally {
            document.removeEventListener("keydown", listener);
        }
    });

    it("picks a row on click", async () => {
        const user = exactClockUser();

        const onPick = vi.fn();

        render(<ComposerPromptSearch onClose={vi.fn()} onPick={onPick} />, { wrapper });

        await user.type(screen.getByRole("combobox"), "deploy");

        await settle();

        expect(screen.getAllByRole("option")).toHaveLength(2);

        await user.click(screen.getAllByRole("option")[0]!);

        await settle();

        expect(onPick).toHaveBeenCalledWith({ text: "deploy to production" });
    });

    it("refuses a prompt that the re-check no longer finds, and says so", async () => {
        const user = exactClockUser();

        const onPick = vi.fn();

        render(<ComposerPromptSearch onClose={vi.fn()} onPick={onPick} />, { wrapper });

        await user.type(screen.getByRole("combobox"), "deploy");

        await settle();

        expect(screen.getAllByRole("option")).toHaveLength(2);

        // The prompt leaves the search after the list was drawn, as when its thread is locked. It must not reach the composer.
        const index = prompts.findIndex((prompt) => prompt.messageId === "m-notes");
        const [removed] = prompts.splice(index, 1);

        try {
            await user.click(screen.getAllByRole("option")[0]!);

            await settle();

            expect(screen.getByText("That prompt is no longer available. Pick another.")).toBeTruthy();

            expect(onPick).not.toHaveBeenCalled();
            expect(screen.getAllByRole("option")).toHaveLength(1);
        } finally {
            prompts.splice(index, 0, removed!);
        }
    });

    it("puts a prompt in the draft that newer matches pushed out of the search's list since it was drawn", async () => {
        const user = exactClockUser();

        const onPick = vi.fn();

        render(<ComposerPromptSearch onClose={vi.fn()} onPick={onPick} />, { wrapper });

        await user.type(screen.getByRole("combobox"), "deploy");

        await settle();

        // The search would now list only the newest match; the older one is still the person's prompt.
        searchList.limit = 1;

        try {
            await user.click(screen.getAllByRole("option")[1]!);

            await settle();

            expect(onPick).toHaveBeenCalledWith({ text: "deploy the staging build" });
            expect(screen.queryByText("That prompt is no longer available. Pick another.")).toBeNull();
        } finally {
            searchList.limit = Infinity;
        }
    });

    it("puts the prompt as it reads now in the draft, not the list's copy of a prompt edited since the search", async () => {
        const user = exactClockUser();

        const onPick = vi.fn();

        render(<ComposerPromptSearch onClose={vi.fn()} onPick={onPick} />, { wrapper });

        await user.type(screen.getByRole("combobox"), "deploy");

        await settle();

        expect(screen.getAllByRole("option")[0]?.textContent).toContain("deploy to production");

        // Edited after the list was drawn, and marked as a suggestion: the draft gets the new words and the mark.
        const edited = prompts.find((prompt) => prompt.messageId === "m-notes")!;
        const before = { ...edited };

        Object.assign(edited, { draftFrom: "suggestion", text: "deploy to production on Friday" });

        try {
            await user.click(screen.getAllByRole("option")[0]!);

            await settle();

            expect(onPick).toHaveBeenCalledWith({ draftFrom: "suggestion", text: "deploy to production on Friday" });
        } finally {
            Object.assign(edited, before);
            delete (edited as { draftFrom?: string }).draftFrom;
        }
    });

    it("hands focus back to the search after a refused click, so the arrow keys still move through the list", async () => {
        const user = exactClockUser();

        render(<ComposerPromptSearch onClose={vi.fn()} onPick={vi.fn()} />, { wrapper });

        await user.type(screen.getByRole("combobox"), "deploy");

        await settle();

        const index = prompts.findIndex((prompt) => prompt.messageId === "m-notes");
        const [removed] = prompts.splice(index, 1);

        try {
            prompts.push({ createdAt: 50, messageId: "m-old", text: "deploy the old build", threadId: "t-release", threadTitle: "Release" });

            // A click focuses the row it lands on, as a browser does.
            const clicked = screen.getAllByRole("option")[0]!;

            clicked.focus();
            await user.click(clicked);

            await settle();

            expect(screen.getByText("That prompt is no longer available. Pick another.")).toBeTruthy();
            // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
            expect(document.activeElement).toBe(screen.getByRole("combobox"));

            act(() => {
                screen.getByRole("combobox").focus();
            });
            await user.keyboard("{ArrowDown}");

            expect(screen.getAllByRole("option")[1]?.getAttribute("aria-selected")).toBe("true");
        } finally {
            prompts.pop();
            prompts.splice(index, 0, removed!);
        }
    });

    it("does nothing on Enter while nothing matches", async () => {
        const user = exactClockUser();

        const onPick = vi.fn();

        render(<ComposerPromptSearch onClose={vi.fn()} onPick={onPick} />, { wrapper });

        const input = screen.getByRole("combobox");

        await user.type(input, "zzz");

        await settle();

        expect(screen.getByText('No sent prompts match "zzz".')).toBeTruthy();

        act(() => {
            input.focus();
        });
        await user.keyboard("{Enter}");

        expect(onPick).not.toHaveBeenCalled();
    });

    it("keeps the list announced as open while nothing matches, with no active option", async () => {
        const user = exactClockUser();

        render(<ComposerPromptSearch onClose={vi.fn()} onPick={vi.fn()} />, { wrapper });

        const input = screen.getByRole("combobox");

        await user.type(input, "zzz");

        await settle();

        expect(screen.getByRole("listbox")).toBeTruthy();
        expect(screen.queryAllByRole("option")).toHaveLength(0);
        expect(input.getAttribute("aria-expanded")).toBe("true");
        expect(input.hasAttribute("aria-activedescendant")).toBe(false);
        expect(screen.getByRole("status").textContent).toContain('No sent prompts match "zzz".');
    });

    it("picks nothing from the previous search while a changed query waits out the debounce", async () => {
        const user = exactClockUser();

        const onPick = vi.fn();

        render(<ComposerPromptSearch onClose={vi.fn()} onPick={onPick} />, { wrapper });

        const input = screen.getByRole("combobox");

        await user.type(input, "deploy");
        await settle();

        await user.clear(input);
        await user.type(input, "summarise");
        // The list still shows the "deploy" rows: neither Enter nor a click may put one in the draft.
        act(() => {
            input.focus();
        });
        await user.keyboard("{Enter}");
        await user.click(screen.getAllByRole("option")[0]!);
        await settle(0);

        expect(onPick).not.toHaveBeenCalled();
    });

    it("steps to the next match on Ctrl+R and keeps it from the browser's reload", async () => {
        const user = exactClockUser();

        render(<ComposerPromptSearch onClose={vi.fn()} onPick={vi.fn()} />, { wrapper });

        const input = screen.getByRole("combobox");

        await user.type(input, "deploy");
        await settle();

        const reload = fireEvent.keyDown(input, { code: "KeyR", ctrlKey: true, key: "r" });

        expect(reload).toBe(false);
        expect(screen.getAllByRole("option")[1]?.getAttribute("aria-selected")).toBe("true");

        // The same key on a Cyrillic layout types another letter; it still steps.
        act(() => {
            input.focus();
        });
        await user.keyboard("{ArrowUp}");
        const cyrillic = fireEvent.keyDown(input, { code: "KeyR", ctrlKey: true, key: "к" });

        expect(cyrillic).toBe(false);
        expect(screen.getAllByRole("option")[1]?.getAttribute("aria-selected")).toBe("true");
    });

    it("drops a pick whose check finishes after the search closed", async () => {
        const user = exactClockUser();

        const onPick = vi.fn();
        const { unmount } = render(<ComposerPromptSearch onClose={vi.fn()} onPick={onPick} />, { wrapper });

        await user.type(screen.getByRole("combobox"), "deploy");
        await settle();

        const release = holdCheck();

        await user.click(screen.getAllByRole("option")[0]!);
        unmount();
        release();
        await settle(0);

        expect(onPick).not.toHaveBeenCalled();
    });

    it("drops a pick, and its notice, when the search changes while the check runs", async () => {
        const user = exactClockUser();

        const onPick = vi.fn();

        render(<ComposerPromptSearch onClose={vi.fn()} onPick={onPick} />, { wrapper });

        const input = screen.getByRole("combobox");

        await user.type(input, "deploy");
        await settle();

        // Typed again before the check answered: the "deploy" row must not reach the draft.
        const release = holdCheck();

        await user.click(screen.getAllByRole("option")[0]!);
        await user.clear(input);
        await user.type(input, "deplo");
        release();
        await settle();

        expect(onPick).not.toHaveBeenCalled();

        // A pick the check refuses after the change says nothing over the new list.
        const index = prompts.findIndex((prompt) => prompt.messageId === "m-notes");
        const [removed] = prompts.splice(index, 1);

        try {
            await user.click(screen.getAllByRole("option")[0]!);
            await user.clear(input);
            await user.type(input, "deploy");
            await settle();

            expect(screen.queryByText("That prompt is no longer available. Pick another.")).toBeNull();
            expect(onPick).not.toHaveBeenCalled();
        } finally {
            prompts.splice(index, 0, removed!);
        }
    });

    it("drops a pick when the search was edited and typed back to the same words while the check ran", async () => {
        const user = exactClockUser();

        const onPick = vi.fn();

        render(<ComposerPromptSearch onClose={vi.fn()} onPick={onPick} />, { wrapper });

        const input = screen.getByRole("combobox");

        await user.type(input, "deploy");
        await settle();

        // The edit reset the highlight the pick was made from, so the same words again do not bring the old pick back.
        const release = holdCheck();

        await user.click(screen.getAllByRole("option")[1]!);
        await user.clear(input);
        await user.type(input, "deplo");
        await user.clear(input);
        await user.type(input, "deploy");
        release();
        await settle();

        expect(onPick).not.toHaveBeenCalled();
    });

    it("counts one match in the singular and says in the status that the list may be incomplete", async () => {
        const user = exactClockUser();

        render(<ComposerPromptSearch onClose={vi.fn()} onPick={vi.fn()} />, { wrapper });

        const input = screen.getByRole("combobox");

        await user.type(input, "summarise");
        await settle();

        expect(screen.getByRole("status").textContent).toContain("1 prompt found");

        await user.clear(input);
        await user.type(input, "many");
        await settle();

        expect(screen.getByRole("status").textContent).toContain("Only the best matches are searched");
    });
});
