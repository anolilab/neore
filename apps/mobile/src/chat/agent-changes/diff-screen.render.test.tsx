// @vitest-environment jsdom
import { randomUUID } from "node:crypto";

import type { ComponentProps } from "react";
import { act } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OfflineContext } from "../../offline/offline-context";
import { writeControlState } from "../../offline/write-gate";
import { reviewText } from "../../pull-requests/review-text";
import { fill } from "../collections/text";
import { createReturnedPrompts } from "../returned-prompts";
import type { AgentChanges } from "./agent-patches";
import { createAgentPatches } from "./agent-patches";
import { ChangedFiles } from "./changed-files";
import { CommentsDraft } from "./comments-draft";
import { diffCommentsText } from "./comments-text";
import { createDiffComments } from "./diff-comments-store";
import { AgentDiff } from "./diff-screen";
import { agentChangesText } from "./text";

const spoken = vi.hoisted(() => [] as string[]);

// eslint-disable-next-line no-restricted-syntax -- react-native cannot load in Node; the screens import it directly
vi.mock(import("react-native"), async () => {
    const { nativeStub } = await import("../../pull-requests/test-native");

    return { ...nativeStub((message) => {
        spoken.push(message);
    }), useColorScheme: () => "light" } as never;
});

// eslint-disable-next-line no-restricted-syntax -- a native module
vi.mock(import("react-native-safe-area-context"), () => {
    const insets = { bottom: 0, left: 0, right: 0, top: 0 };

    return { useSafeAreaInsets: () => insets } as never;
});

const PATCH = "--- a/a.ts\n+++ b/a.ts\n@@ -1,1 +1,1 @@\n-old words\n+new words\n--- /dev/null\n+++ b/made.md\n@@ -0,0 +1,1 @@\n+hello\n";
const FILES = [
    { added: 1, path: "a.ts", removed: 1 },
    { added: 1, path: "made.md", removed: 0 },
    { added: 0, path: "logo.png", removed: 0 },
];
const LOADED_LATER: AgentChanges = { files: FILES, patchRowId: "r1" };
const text = agentChangesText();
const words = reviewText();

const mounted = {} as { container: HTMLElement; root: Root };

beforeEach(() => {
    // React reads this to allow `act` outside a testing library.
    Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
    mounted.container = document.createElement("div");
    mounted.root = createRoot(mounted.container);
    spoken.length = 0;
});

afterEach(() => {
    act(() => mounted.root.unmount());
});

const button = (name: string): HTMLButtonElement | undefined => [...mounted.container.querySelectorAll("button")].find((element) => element.textContent === name);
const labels = (): (string | null)[] => [...mounted.container.querySelectorAll("[aria-label]")].map((element) => element.getAttribute("aria-label"));

/** The screen over a store whose fetch the test decides, with a diff open. */
const show = async (fetchPatch: () => Promise<string | undefined>, changes: AgentChanges = LOADED_LATER, props: Partial<ComponentProps<typeof AgentDiff>> = {}) => {
    const patches = createAgentPatches(fetchPatch);
    const comments = createDiffComments({ randomId: randomUUID, refusals: createReturnedPrompts() });
    const onLeave = vi.fn<() => void>();
    const onRead = vi.fn<() => void>();
    const onRefused = vi.fn<(threadId: string) => void>();
    const render = async (next: Partial<ComponentProps<typeof AgentDiff>> = {}) => {
        await act(async () => {
            const shown = { ...props, ...next };
            const offline = { cache: undefined, isChecking: false, isOffline: shown.isOffline === true, refreshTick: 0, reportRead: () => {} };

            mounted.root.render(
                <OfflineContext value={offline}>
                    <AgentDiff comments={comments} isOffline={false} onLeave={onLeave} onRead={onRead} onRefused={onRefused} patches={patches} refreshTick={0} {...shown} />
                </OfflineContext>,
            );
        });
    };

    patches.open({ changes, messageId: "m1", path: "a.ts", threadId: "t1" });
    await render();

    return { comments, onLeave, onRead, onRefused, patches, render };
};

const failing = (code: string) => async (): Promise<string | undefined> => {
    throw Object.assign(new Error("refused"), { code });
};

describe(AgentDiff, () => {
    it("tells a screen reader what each line is, not by its colour or sign alone", async () => {
        await show(async () => PATCH);

        expect(labels()).toContain(`${fill(words.lineRemoved, { line: 1 })}: old words`);
        expect(labels()).toContain(`${fill(words.lineAdded, { line: 1 })}: new words`);
        expect(mounted.container.textContent).toContain("1 +new words");
        expect(labels()).toContain(fill(text.lineCounts, { added: 1, removed: 1 }));
    });

    it("goes on to the next file from the one patch, and says when a file has no lines", async () => {
        const fetchPatch = vi.fn<() => Promise<string>>(async () => PATCH);

        await show(fetchPatch);

        expect(button(words.previousFile)?.disabled).toBe(true);

        act(() => button(words.nextFile)?.click());

        expect(mounted.container.textContent).toContain("+hello");
        expect(mounted.container.textContent).toContain(words.fileStates.added);
        expect(mounted.container.textContent).not.toContain("old words");

        act(() => button(words.nextFile)?.click());

        expect(mounted.container.textContent).toContain(text.noLines);
        expect(button(words.nextFile)?.disabled).toBe(true);
        expect(fetchPatch).toHaveBeenCalledOnce();
    });

    it("reads the patch once, not again when the store changes for another reason", async () => {
        const split = vi.spyOn(String.prototype, "split");
        const reads = () => split.mock.contexts.filter((subject) => String(subject) === PATCH).length;

        try {
            const { patches } = await show(async () => PATCH);
            const onOpening = reads();

            await act(async () => await patches.load("t1", "r2"));

            expect(onOpening).toBeGreaterThan(0);
            expect(reads()).toBe(onOpening);
        } finally {
            split.mockRestore();
        }
    });

    it.each([
        ["too large to keep", { files: FILES, patch: { tooLarge: true as const } }, text.tooLarge],
        ["never kept", { files: FILES }, text.none],
    ])("says that a patch was %s, and asks for nothing", async (_name, changes, said) => {
        const fetchPatch = vi.fn<() => Promise<string>>(async () => PATCH);

        await show(fetchPatch, changes);

        expect(mounted.container.textContent).toContain(said);
        expect(button(text.retry)).toBeUndefined();
        expect(fetchPatch).not.toHaveBeenCalled();
    });

    it("says that it loads, and out loud", async () => {
        await show(async () => await new Promise(() => {}));

        expect(mounted.container.textContent).toContain(text.loading);
        expect(spoken).toStrictEqual([text.loading]);
    });

    it.each([
        ["failed", "INTERNAL", text.failed],
        ["is not known to the server yet", "FUNCTION_NOT_FOUND", text.unsupported],
    ])("shows the diff on a retry after the read %s", async (_name, code, said) => {
        const fetchPatch = vi.fn<() => Promise<string | undefined>>(failing(code));
        const { onRead, onRefused } = await show(fetchPatch);

        expect(mounted.container.textContent).toContain(said);
        // The files and their counts stay readable.
        expect(mounted.container.textContent).toContain("a.ts");
        expect(onRefused).not.toHaveBeenCalled();
        expect(onRead).not.toHaveBeenCalled();

        fetchPatch.mockResolvedValue(PATCH);
        await act(async () => button(text.retry)?.click());

        expect(mounted.container.textContent).toContain("+new words");
        expect(onRead).toHaveBeenCalledOnce();
    });

    it("says that the phone is offline, and loads by itself once it is back", async () => {
        const fetchPatch = vi.fn<() => Promise<string | undefined>>(failing("NETWORK"));
        const { render } = await show(fetchPatch, undefined, { isOffline: true });

        expect(mounted.container.textContent).toContain(text.offline);

        fetchPatch.mockResolvedValue(PATCH);
        await render({ isOffline: false, refreshTick: 1 });

        expect(mounted.container.textContent).toContain("+new words");
    });

    it("asks again for the patch on screen when a refusal of another one took it away", async () => {
        const fetchPatch = vi.fn<() => Promise<string | undefined>>(async () => PATCH);
        const { patches } = await show(fetchPatch);

        fetchPatch.mockImplementationOnce(failing("NOT_FOUND"));
        await act(async () => await patches.load("t1", "r2"));

        expect(fetchPatch).toHaveBeenCalledTimes(3);
        expect(mounted.container.textContent).toContain("+new words");
    });

    it("reports a refused chat, and shows nothing of it once it is forgotten", async () => {
        const { onRefused, patches } = await show(failing("FORBIDDEN"));

        expect(mounted.container.textContent).toContain(text.refused);
        expect(onRefused).toHaveBeenCalledExactlyOnceWith("t1");

        act(() => patches.forget("t1"));

        expect(mounted.container.textContent).toBe(text.gone);
    });
});

/** Types into the open box, as a person does. */
const typeText = (value: string): void => {
    act(() => {
        const box = mounted.container.querySelector("textarea");

        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(box, value);
        box?.dispatchEvent(new Event("input", { bubbles: true }));
    });
};
const press = (name: string): void => act(() => [...mounted.container.querySelectorAll("button")].find((element) => element.textContent === name || element.getAttribute("aria-label") === name)?.click());

describe("commenting on the diff", () => {
    const said = diffCommentsText();
    const removedLine = `${fill(words.lineRemoved, { line: 1 })}: old words`;
    const addedLine = `${fill(words.lineAdded, { line: 1 })}: new words`;

    it("takes one line, then all up to the next one pressed, and drafts the comment under them", async () => {
        const { comments, onLeave } = await show(async () => PATCH);

        press(removedLine);

        expect(mounted.container.textContent).toContain(said.tapMore);
        expect(spoken).toContain(fill(words.line, { line: `1 (${said.removed})` }));

        press(addedLine);

        expect([...mounted.container.querySelectorAll("[aria-selected=true]")].map((element) => element.getAttribute("aria-label"))).toStrictEqual([removedLine, addedLine]);

        press(words.comment);
        typeText("Keep the old words");
        press(said.addComment);

        expect(comments.get("t1").comments).toMatchObject([
            { messageId: "m1", path: "a.ts", range: { from: 1, quoted: ["-old words", "+new words"], side: "new", to: 1 }, text: "Keep the old words" },
        ]);
        expect(mounted.container.textContent).toContain(fill(said.commentsReady, { count: 1 }));
        expect(mounted.container.textContent).toContain("Keep the old words");

        press(said.toChat);

        expect(onLeave).toHaveBeenCalledOnce();
    });

    it("moves the choice line by line with controls of their own, no further than the hunk", async () => {
        await show(async () => PATCH);
        press(removedLine);
        press(said.lineBelow);

        expect(mounted.container.querySelectorAll("[aria-selected=true]")).toHaveLength(2);
        expect([...mounted.container.querySelectorAll("button")].find((element) => element.getAttribute("aria-label") === said.lineBelow)?.disabled).toBe(true);

        press(words.cancel);

        expect(mounted.container.querySelectorAll("[aria-selected=true]")).toHaveLength(0);
    });

    it("takes a comment on the whole file, also when its diff was not kept, and keeps unfinished words when the screen is left", async () => {
        const { comments } = await show(async () => PATCH, { files: FILES, patch: { tooLarge: true } });

        press(said.commentFile);
        typeText("Split thi");
        act(() => mounted.root.render(null));

        expect(comments.get("t1").box).toMatchObject({ place: { messageId: "m1", path: "a.ts" }, text: "Split thi" });
    });

    it("takes no comment while the phone is offline, and says why", async () => {
        const { comments, render } = await show(async () => PATCH);

        await render({ isOffline: true });

        expect(mounted.container.textContent).toContain(writeControlState("composer", { isOffline: true }).reason);

        press(removedLine);

        expect(button(words.comment)?.disabled).toBe(true);
        expect(mounted.container.textContent).not.toContain(said.tapMore);

        press(said.commentFile);

        expect(comments.get("t1").box).toBeUndefined();
    });
});

describe(CommentsDraft, () => {
    const said = diffCommentsText();
    const RUNNING = { status: "idle" } as unknown as ComponentProps<typeof CommentsDraft>["session"];
    const draftOf = (count: number, written = "Why?") => {
        const comments = createDiffComments({ randomId: randomUUID, refusals: createReturnedPrompts() });

        for (let index = 0; index < count; index += 1) {
            comments.start("t1", { messageId: "m1", path: "a.ts" });
            comments.type("t1", written);
            comments.save("t1");
        }

        return comments;
    };
    const showDraft = (props: Partial<ComponentProps<typeof CommentsDraft>>) => {
        const onSend = vi.fn<(message: string) => void>();
        const offline = { cache: undefined, isChecking: false, isOffline: false, refreshTick: 0, reportRead: () => {} };

        act(() => mounted.root.render((
            <OfflineContext value={offline}>
                <CommentsDraft chat="t1" comments={draftOf(1)} isBlocked={false} isShown onSend={onSend} reason={undefined} session={RUNNING} {...props} />
            </OfflineContext>
        )));

        return onSend;
    };

    it("sends the one message", () => {
        const onSend = showDraft({});

        press(said.send);

        expect(onSend).toHaveBeenCalledExactlyOnceWith("I reviewed the changes you made and have 1 comment on the diff. Please address it.\n\nComment 1 on a.ts (the whole file):\nWhy?");
    });

    it.each([
        ["the reason no message can go", { isBlocked: true, reason: "The agent is working." }, "The agent is working."],

        ["that the chat runs on no computer", { session: null }, said.cloud],
        ["that the computer is still asked for", { session: undefined }, said.checking],
        [
            "which comment holds a key",
            { comments: draftOf(1, `use ghp_${"a1B2c3D4e5".repeat(4).slice(0, 36)}`) },
            fill(said.secret, { place: fill(said.wholeFile, { path: "a.ts" }) }),
        ],
        ["that the comments are too long together", { comments: draftOf(30, "x".repeat(1000)) }, said.tooLong],
    ])("says %s, sends nothing and keeps the draft", (_name, props, why) => {
        const onSend = showDraft(props);

        press(said.send);

        expect(mounted.container.textContent).toContain(why);
        expect(button(said.send)?.disabled).toBe(true);
        expect(onSend).not.toHaveBeenCalled();
        expect(mounted.container.textContent).toContain(said.commentsReady.replace("{count}", ""));
    });

    it("lists the comments on demand, and goes on with an unfinished one", () => {
        const comments = draftOf(1, "Rename this");

        comments.start("t1", { messageId: "m1", path: "b.ts" });
        comments.type("t1", "half");
        comments.close("t1");
        showDraft({ comments });

        expect(mounted.container.textContent).not.toContain("Rename this");
        expect(mounted.container.textContent).toContain(fill(said.unfinished, { place: fill(said.wholeFile, { path: "b.ts" }) }));

        act(() => [...mounted.container.querySelectorAll("button")].find((element) => element.textContent.startsWith(fill(said.commentsReady, { count: 1 })))?.click());

        expect(mounted.container.textContent).toContain("Rename this");

        press(said.goOn);

        expect(mounted.container.querySelector("textarea")?.value).toBe("half");
    });

    it("draws the box only on the screen in front", () => {
        const comments = draftOf(0);

        comments.start("t1", { messageId: "m1", path: "b.ts" });
        showDraft({ comments, isShown: false });

        expect(mounted.container.querySelector("textarea")).toBeNull();
    });
});

describe(ChangedFiles, () => {
    it("lists five files with their counts, the rest on demand, and opens the one pressed", () => {
        const files = Array.from({ length: 7 }, (_, index) => {
            return { added: index, path: `f${String(index)}.ts`, removed: 0 };
        });
        const changes = { files };
        const onOpen = vi.fn<(changes: AgentChanges, path: string) => void>();

        act(() => mounted.root.render(<ChangedFiles changes={changes} onOpen={onOpen} />));

        expect(mounted.container.textContent).toContain(fill(text.filesChanged, { count: 7 }));
        expect(mounted.container.textContent).not.toContain("f5.ts");

        act(() => button(fill(text.showAll, { count: 7 }))?.click());

        expect(button(fill(text.showAll, { count: 7 }))).toBeUndefined();

        const last = [...mounted.container.querySelectorAll("button")].at(-1);

        expect(last?.getAttribute("aria-label")).toBe(`f6.ts. ${fill(text.lineCounts, { added: 6, removed: 0 })}`);

        act(() => last?.click());

        expect(onOpen).toHaveBeenCalledExactlyOnceWith(changes, "f6.ts");
    });
});
