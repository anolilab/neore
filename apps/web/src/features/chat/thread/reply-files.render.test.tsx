/** File names in a coding agent's reply, through the real Markdown renderer: which are links, and what each opens. */
import { hostMarkdownComponents } from "@neore/ui/components/chat-markdown-components";
import { hostRehypePlugins } from "@neore/ui/hooks/use-streamdown-plugins";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Streamdown } from "streamdown";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { ChatThreadContext } from "@/features/chat/core/context/chat-context-hooks";
import { useChatUIStore } from "@/features/chat/core/stores/chat-ui-store";

import ReplyFiles from "./reply-files";
import { turnDiffChannel } from "./turn-diff-request";

const state = vi.hoisted(() => {
    return { desktop: true, paths: [] as string[], searched: [] as string[], userId: "owner" };
});

vi.mock("@lingui/react/macro", () => {
    return {
        useLingui: () => {
            return { t: (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values) };
        },
    };
});

vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: state.userId } } };
        },
    };
});

vi.mock("@/lib/native/device-bridge", () => {
    return { supportsHostFiles: () => state.desktop };
});

vi.mock("@/features/chat/files/files-client", () => {
    return {
        attempt: async (run: () => Promise<unknown>) => {
            return { value: await run() };
        },
        useFilesClient: () => {
            return {
                search: async (query: string) => {
                    state.searched.push(query);

                    return { paths: state.paths, truncated: false };
                },
            };
        },
    };
});

const show = (text: string, changed: string[] = []) => {
    const message = {
        id: "m1",
        parts: [{ providerMetadata: { neore: { runner: "host" } }, text, type: "text" }],
        role: "assistant",
        ...(changed.length > 0 && {
            hostChanges: {
                files: changed.map((path) => {
                    return { added: 1, path, removed: 0 };
                }),
                patch: "diff",
            },
        }),
    };

    render(
        <ChatThreadContext value={{ isNewThread: false, thread: { userId: "owner" }, threadId: "t1" } as never}>
            <ReplyFiles message={message as never}>
                <Streamdown components={hostMarkdownComponents} rehypePlugins={hostRehypePlugins(text)}>
                    {text}
                </Streamdown>
            </ReplyFiles>
        </ChatThreadContext>,
    );
};

const opened = () => useChatUIStore.getState().previewFile;
const press = async (name: string) => await userEvent.setup().click(screen.getByRole("button", { name }));

beforeEach(() => {
    state.desktop = true;
    state.paths = [];
    state.searched = [];
    state.userId = "owner";
    useChatUIStore.getState().closeCanvas();
    turnDiffChannel.store.getState().take();
});

describe("a file name in a coding agent's reply", () => {
    it("opens at the line it names, from inline code and from a link, and leaves other code alone", async () => {
        state.paths = ["web/src/a.ts", "web/src/a.ts.snap"];
        show("See `src/a.ts:42`, [the button](a.ts:7) and run `pnpm test`.");

        await press("Open src/a.ts:42");
        await waitFor(() => expect(opened()).toMatchObject({ lines: { from: 42, to: 42 }, rel: "web/src/a.ts", threadId: "t1" }));

        await press("Open a.ts:7");
        await waitFor(() => expect(opened()).toMatchObject({ lines: { from: 7, to: 7 } }));

        expect(screen.getAllByRole("button")).toHaveLength(2);
    });

    it("opens what the reply changed in the file, and the file itself when it names a line", async () => {
        show("I changed `a.ts` at `web/src/a.ts:3-5`.", ["web/src/a.ts"]);

        await press("Open a.ts");
        expect(turnDiffChannel.store.getState().take()).toEqual({ messageId: "m1", path: "web/src/a.ts" });
        expect(opened()).toBeNull();

        await press("Open web/src/a.ts:3");
        expect(opened()).toMatchObject({ lines: { from: 3, to: 5 }, rel: "web/src/a.ts" });
        // Known from the message: nothing is asked of the computer.
        expect(state.searched).toEqual([]);
    });

    it("asks which one when several files have the name", async () => {
        state.paths = ["api/index.ts", "web/index.ts"];
        show("Look at `index.ts`.");

        await press("Open index.ts");
        await userEvent.setup().click(await screen.findByRole("button", { name: "web/index.ts" }));

        expect(opened()).toMatchObject({ rel: "web/index.ts" });
    });

    it("offers only the changed files where the folder cannot be read: in a browser, and to anyone but the owner", async () => {
        state.desktop = false;
        show("I changed `web/src/a.ts:3` and read `b.ts`.", ["web/src/a.ts"]);

        expect(screen.queryByRole("button", { name: "Open b.ts" })).toBeNull();
        await press("Open web/src/a.ts:3");
        expect(turnDiffChannel.store.getState().take()).toEqual({ messageId: "m1", path: "web/src/a.ts" });
    });

    it("is plain text to somebody the chat is shared with when nothing was changed", () => {
        state.userId = "guest";
        show("See `src/a.ts:42`.");

        expect(screen.queryByRole("button")).toBeNull();
        expect(screen.getByText("src/a.ts:42")).toBeTruthy();
    });
});
