// @vitest-environment jsdom

/**
 * The sheet that commits a computer chat's files: what it lists, what it lets the person press, and what it says in each state of the commit and of the pull
 * request. The native components are drawn as DOM stand-ins, so none of this has run on a phone.
 */
import type { HostCommitState, PullRequestState } from "@neore/client-runtime";
import type { ReactNode } from "react";
import { act, createElement, useState } from "react";
import type { Root } from "react-dom/client";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { StopProblem } from "./api";
import { CommitSheet } from "./commit-sheet";
import type { CommitDraft } from "./draft";
import { EMPTY_DRAFT } from "./draft";
import type { FilesState } from "./use-changed-files";
import type { HostCommit } from "./use-host-commit";

const { announce, openLink, platform } = vi.hoisted(() => {
    return { announce: vi.fn<(message: string) => void>(), openLink: vi.fn<(url: string) => Promise<"failed" | "opened">>(), platform: { os: "ios" } };
});

// eslint-disable-next-line no-restricted-syntax -- react-native cannot load in Node
vi.mock(import("react-native"), () => ({
    AccessibilityInfo: { announceForAccessibility: announce },
    Modal: ({ children }: { children: ReactNode }) => <div data-testid="modal">{children}</div>,
    Platform: {
        get OS() {
            return platform.os;
        },
        select: (choices: { default: string; ios: string }) => {
            if (platform.os === "ios") {
                return choices.ios;
            }

            return choices.default;
        },
    },
    Pressable: ({
        accessibilityRole,
        accessibilityState,
        children,
        disabled,
        onPress,
    }: {
        accessibilityRole?: string;
        accessibilityState?: { disabled?: boolean };
        children?: ReactNode;
        disabled?: boolean;
        onPress?: () => void;
    }) => (
        <button aria-disabled={accessibilityState?.disabled} data-role={accessibilityRole} disabled={disabled} onClick={onPress} type="button">
            {children}
        </button>
    ),
    ScrollView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
    Text: ({
        accessibilityLiveRegion,
        accessibilityRole,
        children,
        importantForAccessibility,
    }: {
        accessibilityLiveRegion?: string;
        accessibilityRole?: string;
        children?: ReactNode;
        importantForAccessibility?: string;
    }) => (
        <span data-important={importantForAccessibility} data-live={accessibilityLiveRegion} data-role={accessibilityRole}>
            {children}
        </span>
    ),
    TextInput: ({
        accessibilityHint,
        accessibilityLabel,
        editable,
        maxLength,
        onChangeText,
        value,
    }: {
        accessibilityHint?: string;
        accessibilityLabel?: string;
        editable?: boolean;
        maxLength?: number;
        onChangeText?: (value: string) => void;
        value?: string;
    }) => (
        <textarea
            aria-describedby={accessibilityHint}
            aria-label={accessibilityLabel}
            data-max={maxLength}
            onChange={(event) => onChangeText?.(event.target.value)}
            readOnly={editable === false}
            value={value}
        />
    ),
    View: ({ accessibilityLiveRegion, children }: { accessibilityLiveRegion?: string; children?: ReactNode }) => <div data-live={accessibilityLiveRegion}>{children}</div>,
} as never));

// eslint-disable-next-line no-restricted-syntax -- the system browser is a native module
vi.mock(import("@/computers/sign-in/open-link"), () => ({ openSignInLink: openLink }) as never);

const DONE: HostCommitState = { commit: { branch: "feat/x", canOpenPullRequest: true, repository: "https://github.com/a/b", sha: "0123456789abcdef" }, kind: "done" };
const IDLE_PULL_REQUEST: PullRequestState = { kind: "idle" };
const IDLE_STATE: HostCommitState = { kind: "idle" };
const READY: FilesState = { kind: "ready", olderUnread: false, paths: ["src/a.ts", "src/b.ts"] };

describe(CommitSheet, () => {
    const mounted: { container: HTMLElement; root: Root } = {} as never;
    const start = vi.fn<HostCommit["start"]>();
    const open = vi.fn<HostCommit["open"]>();
    const cancel = vi.fn<HostCommit["cancel"]>();
    const reset = vi.fn<HostCommit["reset"]>();
    const onClose = vi.fn<() => void>();
    const onReread = vi.fn<() => void>();
    const typedDraft = vi.fn<(draft: CommitDraft) => void>();
    let renders = 0;

    const text = () => mounted.container.textContent ?? "";
    const button = (label: string): HTMLButtonElement => {
        const found = [...mounted.container.querySelectorAll("button")].find((candidate) => candidate.textContent === label);

        if (found === undefined) {
            throw new Error(`No button "${label}" in: ${text()}`);
        }

        return found;
    };
    const hasButton = (label: string) => [...mounted.container.querySelectorAll("button")].some((candidate) => candidate.textContent === label);
    const field = (label: string): HTMLTextAreaElement => mounted.container.querySelector(`textarea[aria-label="${CSS.escape(label)}"]`) as HTMLTextAreaElement;
    const type = (label: string, value: string) => {
        const node = field(label);

        act(() => {
            Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(node, value);
            node.dispatchEvent(new Event("input", { bubbles: true }));
        });
    };
    const press = (label: string) => {
        act(() => {
            button(label).click();
        });
    };

    interface Shown {
        canWrite?: boolean;
        draft?: CommitDraft;
        files?: FilesState;
        pullRequest?: PullRequestState;
        state?: HostCommitState;
        stopProblem?: StopProblem;
    }

    const Harness = ({ canWrite = true, draft = EMPTY_DRAFT, files = READY, pullRequest = IDLE_PULL_REQUEST, state = IDLE_STATE, stopProblem }: Shown) => {
        const [typed, setTyped] = useState(draft);

        return createElement(CommitSheet, {
            canWrite,
            commit: { cancel, open, pullRequest, reset, start, state, stopProblem },
            draft: typed,
            files,
            onClose,
            onDraft: (next: CommitDraft) => {
                typedDraft(next);
                setTyped(next);
            },
            onReread,
        });
    };

    /** Each render starts a fresh sheet, unless `isKept`: then the sheet that is on screen is updated, as the screen does. */
    const render = (shown: Shown = {}, isKept = false) => {
        renders += 1;
        act(() => {
            mounted.root.render(createElement(Harness, { ...shown, key: isKept ? "kept" : `render-${String(renders)}` }));
        });
    };

    beforeEach(() => {
        Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);
        vi.clearAllMocks();
        platform.os = "ios";
        openLink.mockResolvedValue("opened");
        mounted.container = document.createElement("div");
        mounted.root = createRoot(mounted.container);
    });

    afterEach(() => {
        act(() => {
            mounted.root.unmount();
        });
    });

    it("lists the files this chat changed and how many, and the person reads them before anything is sent", () => {
        render();

        expect(text()).toContain("Files changed in this chat: 2");
        expect(text()).toContain("src/a.ts");
        expect(text()).toContain("src/b.ts");
        expect(start).not.toHaveBeenCalled();
    });

    it("says no file was changed, and offers no commit, when the list is empty", () => {
        render({ draft: { ...EMPTY_DRAFT, commit: "fix: a thing" }, files: { kind: "ready", olderUnread: false, paths: [] } });

        expect(text()).toContain("No file was changed in this chat.");
        expect(button("Commit and push").disabled).toBe(true);
    });

    it("says the older messages were not read, when they were not", () => {
        render({ files: { kind: "ready", olderUnread: true, paths: ["src/a.ts"] } });

        expect(text()).toContain("Older messages were not read");
    });

    it("waits while the files are read, and offers to read again when they could not be", () => {
        render({ files: { kind: "reading" } });

        expect(text()).toContain("Reading the files this chat changed…");
        expect(button("Commit and push").disabled).toBe(true);

        render({ files: { kind: "failed" } });

        expect(text()).toContain("Could not read the files this chat changed.");

        // Android reads a live region: without one the failure would be silent there.
        const failure = [...mounted.container.querySelectorAll("span")].find((node) => node.textContent === "Could not read the files this chat changed.");

        expect(failure?.dataset.live).toBe("polite");

        press("Read again");

        expect(onReread).toHaveBeenCalledTimes(1);
        expect(button("Commit and push").disabled).toBe(true);
    });

    it("commits and pushes only once the person typed a message, naming every listed file and that message", () => {
        render();

        expect(button("Commit and push").disabled).toBe(true);

        type("Commit message", "fix: a thing\n\nWhy.");

        expect(button("Commit and push").disabled).toBe(false);

        press("Commit and push");

        expect(start).toHaveBeenCalledTimes(1);
        expect(start).toHaveBeenCalledWith({ message: "fix: a thing\n\nWhy.", paths: ["src/a.ts", "src/b.ts"] });
    });

    it("refuses a message over 4096 bytes or with a character the computer refuses, and says why", () => {
        render({ draft: { ...EMPTY_DRAFT, commit: "€".repeat(1400) } });

        expect(text()).toContain("The commit message is over 4096 bytes");
        expect(button("Commit and push").disabled).toBe(true);

        type("Commit message", "bell\u{7}");

        expect(button("Commit and push").disabled).toBe(true);
    });

    it("sends nothing while offline, and says so", () => {
        render({ canWrite: false, draft: { ...EMPTY_DRAFT, commit: "fix: a thing" } });

        expect(text()).toContain("Unavailable offline. Reconnect to commit.");
        expect(button("Commit and push").disabled).toBe(true);
    });

    it("limits the title and the description to what the backend takes", () => {
        render();

        expect(field("Title of the pull request").dataset.max).toBe("256");
        expect(field("Description of the pull request").dataset.max).toBe("20000");
    });

    it("works while the computer runs it: says so, locks the message, and stops it on request", () => {
        render({ draft: { ...EMPTY_DRAFT, commit: "fix: a thing" }, state: { callId: "c1", kind: "running" } });

        expect(text()).toContain("Committing and pushing…");
        expect(field("Commit message").readOnly).toBe(true);
        expect(button("Commit and push").disabled).toBe(true);

        press("Stop");

        expect(cancel).toHaveBeenCalledTimes(1);
    });

    it("says when the stop could not be sent, and not as a lost connection when the server refused it, and leaves Stop off while offline", () => {
        render({ state: { callId: "c1", kind: "running" }, stopProblem: "unreachable" });

        expect(text()).toContain("Could not reach the server. Try again.");

        render({ state: { callId: "c1", kind: "running" }, stopProblem: "refused" });

        expect(text()).toContain("The computer was not asked to stop.");
        expect(text()).not.toContain("Could not reach the server.");

        render({ state: { callId: "c1", kind: "running" }, stopProblem: "unpaired" });

        expect(text()).toContain("That computer is no longer paired.");
        expect(text()).not.toContain("A stop may already be on its way");

        render({ canWrite: false, state: { callId: "c1", kind: "running" } });

        expect(button("Stop").disabled).toBe(true);
    });

    it("says nothing was started and why, for a refusal, and starts again on request", () => {
        render({ draft: { ...EMPTY_DRAFT, commit: "fix: a thing" }, state: { kind: "refused", reason: "running" } });

        expect(text()).toContain("The agent is still working on the last message.");
        expect(text()).not.toContain("Pushed");

        press("Try again");

        expect(reset).toHaveBeenCalledTimes(1);
    });

    it("says the computer's own phrase when the commit failed, and never that anything was pushed", () => {
        render({ state: { kind: "failed", reason: "The commit was made here, but the push was refused or failed, and nothing was forced." } });

        expect(text()).toContain("The commit was made here, but the push was refused or failed, and nothing was forced.");
        expect(text()).not.toContain("Pushed");
        expect(hasButton("Open the pull request")).toBe(false);
    });

    it("says it does not know when the computer never answered, and when the server could not be reached", () => {
        render({ state: { kind: "unknown" } });

        expect(text()).toContain("The computer did not answer. Check the repository there before trying again.");
        expect(hasButton("Try again")).toBe(true);

        render({ state: { kind: "unreachable" } });

        expect(text()).toContain("Could not reach the server. Try again.");
    });

    it("says what was pushed only once the commit is done, then asks for a title before opening the pull request", () => {
        render({ draft: { ...EMPTY_DRAFT, commit: "fix: a thing" }, state: DONE });

        expect(text()).toContain("Pushed feat/x as 01234567.");
        expect(field("Commit message").readOnly).toBe(true);
        expect(button("Open the pull request").disabled).toBe(true);

        type("Title of the pull request", "Fix a thing");
        type("Description of the pull request", "What and why.");

        expect(button("Open the pull request").disabled).toBe(false);

        press("Open the pull request");

        expect(open).toHaveBeenCalledWith({ body: "What and why.", title: "Fix a thing" });
    });

    it("says the title is missing once the commit is made and the title is blank", () => {
        render({ state: DONE });

        expect(text()).toContain("Enter a title for the pull request.");
    });

    it("commits more changes with a new message, keeping the pull request's text", () => {
        render({ draft: { body: "Why.", commit: "fix: a thing", title: "Fix" }, state: DONE });
        press("Commit more changes");

        expect(typedDraft).toHaveBeenLastCalledWith({ body: "Why.", commit: "", title: "Fix" });
        expect(reset).toHaveBeenCalledTimes(1);
    });

    it("tells which host to connect when the commit is pushed and the pull request cannot be opened from here", () => {
        render({ state: { commit: { ...DONE.kind === "done" ? DONE.commit : (undefined as never), canOpenPullRequest: false, connectHost: "gitlab.com" }, kind: "done" } });

        expect(text()).toContain("Connect gitlab.com in Settings to open the pull request. The branch is pushed.");
        expect(button("Open the pull request").disabled).toBe(true);
    });

    it("works while the pull request opens, and locks its fields and the button", () => {
        render({ draft: { ...EMPTY_DRAFT, title: "Fix" }, pullRequest: { kind: "opening" }, state: DONE });

        expect(text()).toContain("Opening the pull request…");
        expect(field("Title of the pull request").readOnly).toBe(true);
        expect(button("Open the pull request").disabled).toBe(true);
        expect(button("Commit more changes").disabled).toBe(true);
    });

    it("links to the pull request that was opened, in the system browser, and says when the link did not open", async () => {
        render({ draft: { ...EMPTY_DRAFT, title: "Fix" }, pullRequest: { kind: "opened", url: "https://github.com/a/b/pull/7" }, state: DONE });

        const link = [...mounted.container.querySelectorAll("button")].find((candidate) => candidate.dataset.role === "link");

        expect(link?.textContent).toBe("View the pull request");
        expect(button("Open the pull request").disabled).toBe(true);

        await act(async () => {
            link?.click();
            await Promise.resolve();
        });

        expect(openLink).toHaveBeenCalledWith("https://github.com/a/b/pull/7");
        expect(text()).not.toContain("The link could not be opened.");

        openLink.mockResolvedValue("failed");
        await act(async () => {
            link?.click();
            await Promise.resolve();
        });

        expect(text()).toContain("The link could not be opened.");
    });

    it("tells a sign-in problem on the host, the hourly limit, and a failure with no words", () => {
        const draft = { ...EMPTY_DRAFT, title: "Fix" };

        render({ draft, pullRequest: { kind: "error", message: "", signIn: { host: "github.com", problem: "expired" } }, state: DONE });

        expect(text()).toContain("github.com needs to be connected again to open the pull request. The branch is pushed.");

        render({ draft, pullRequest: { kind: "error", message: "", rateLimited: true }, state: DONE });

        expect(text()).toContain("Too many pull requests were opened lately.");

        render({ draft, pullRequest: { kind: "error", message: "" }, state: DONE });

        expect(text()).toContain("The pull request could not be opened.");
        expect(button("Open the pull request").disabled).toBe(false);
    });

    it("gives every control a role and every field an accessible name", () => {
        render({ state: DONE });

        const roles = [...mounted.container.querySelectorAll("button")].map((candidate) => candidate.dataset.role);

        expect(roles.every((role) => role === "button")).toBe(true);
        expect(field("Commit message")).not.toBeNull();
        expect(field("Title of the pull request")).not.toBeNull();
        expect(field("Description of the pull request")).not.toBeNull();
        expect([...mounted.container.querySelectorAll("[data-role=header]")].map((node) => node.textContent)).toContain("Commit and open a pull request");
        expect(mounted.container.querySelector("[data-live=polite]")).not.toBeNull();
    });

    it("keeps a field's label out of what a screen reader reads, since the field carries it, and makes only the sheet's title a header", () => {
        render();

        const labels = [...mounted.container.querySelectorAll("span")].filter((node) => node.textContent === "Commit message");

        expect(labels).toHaveLength(1);
        expect(labels[0]?.dataset.important).toBe("no-hide-descendants");
        expect(labels[0]?.dataset.role).toBeUndefined();
        expect([...mounted.container.querySelectorAll("[data-role=header]")].map((node) => node.textContent)).toStrictEqual(["Commit and open a pull request"]);
    });

    describe("what VoiceOver hears, since iOS ignores live regions", () => {
        it("announces each change of the commit's state once, and the pull request after it", () => {
            render({ state: { callId: "c1", kind: "running" } }, true);

            expect(announce).toHaveBeenLastCalledWith("Committing and pushing…");

            render({ state: { callId: "c1", kind: "running" } }, true);

            expect(announce).toHaveBeenCalledTimes(1);

            render({ state: DONE }, true);

            expect(announce).toHaveBeenLastCalledWith("Pushed feat/x as 01234567.");

            render({ pullRequest: { kind: "opening" }, state: DONE }, true);

            expect(announce).toHaveBeenLastCalledWith("Opening the pull request…");

            render({ pullRequest: { kind: "opened", url: "https://github.com/a/b/pull/7" }, state: DONE }, true);

            expect(announce).toHaveBeenLastCalledWith("The pull request was opened.");
            expect(announce).toHaveBeenCalledTimes(4);
        });

        it("announces a failure with the computer's own phrase, a refusal, and a pull request that could not be opened", () => {
            render({ state: { kind: "failed", reason: "Git is not installed on this computer." } });

            expect(announce).toHaveBeenLastCalledWith("Git is not installed on this computer.");

            render({ state: { kind: "refused", reason: "running" } });

            expect(announce).toHaveBeenLastCalledWith("The agent is still working on the last message.");

            render({ pullRequest: { kind: "error", message: "", rateLimited: true }, state: DONE });

            expect(announce).toHaveBeenLastCalledWith("Too many pull requests were opened lately. The branch is pushed; try again in a while.");
        });

        it("announces a stop that was not sent", () => {
            render({ state: { callId: "c1", kind: "running" }, stopProblem: "refused" });

            expect(announce).toHaveBeenLastCalledWith("The computer was not asked to stop. A stop may already be on its way: wait for the computer's answer.");
        });

        it("announces files that could not be read, and says nothing while they are read or listed", () => {
            render({ files: { kind: "reading" } });
            render();

            expect(announce).not.toHaveBeenCalled();

            render({ files: { kind: "failed" } });

            expect(announce).toHaveBeenLastCalledWith("Could not read the files this chat changed.");
        });

        it("says nothing aloud on Android, whose live regions read it already", () => {
            platform.os = "android";
            render({ state: DONE });

            expect(announce).not.toHaveBeenCalled();
            expect(mounted.container.querySelector("[data-live=polite]")).not.toBeNull();
        });
    });

    it("closes", () => {
        render();
        press("Close");

        expect(onClose).toHaveBeenCalledTimes(1);
    });
});
