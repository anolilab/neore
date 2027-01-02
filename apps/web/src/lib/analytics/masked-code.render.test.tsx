/**
 * Code and paths from a person's computer or repository stay out of analytics capture. Each place that shows a diff, its files or the comments on
 * it is drawn with one word in its data, and no element outside `ph-no-capture` may hold that word. A new place goes into the list below; the rows
 * of messages (queue, search palette) are checked where they are drawn.
 */
import PageContextChip from "@neore/chat-ui/chat/page-context-chip";
import { composeDiffComments } from "@neore/client-runtime";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import FindFile from "@/components/diff/find-file";
import { CompareChanges } from "@/features/chat/fan-out/compare-changes";
import DiffCommentsDraft from "@/features/chat/host/diff-comments-draft";
import { useDiffCommentStore } from "@/features/chat/host/diff-comments-store";
import HostQuoteChips from "@/features/chat/host/host-quote-chips";
import PinItem from "@/features/chat/pins/pin-item";
import SearchResults from "@/features/chat/search/search-results";
import HostChanges from "@/features/chat/thread/host-changes";
import ReviewFollowUp from "@/features/chat/thread/review-follow-up";
import AskAboutFileDialog from "@/features/develop/components/ask-about-file-dialog";
import Conversation from "@/features/develop/components/conversation";
import FilesTab from "@/features/develop/components/files-tab";
import HostMarkdown from "@/features/develop/components/host-markdown";
import MergePanel from "@/features/develop/components/merge-panel";
import { QueueBar } from "@/features/develop/components/queue-bar";
import ReviewQueue from "@/features/develop/components/review-queue";

const SECRET = "secretword";
const PATH = `src/${SECRET}.ts`;
const PATCH = `--- a/${PATH}\n+++ b/${PATH}\n@@ -1,1 +1,1 @@\n-const ${SECRET} = 1;\n+const ${SECRET} = 2;\n`;

const data = vi.hoisted(() => {
    return { messages: [] as unknown[] };
});

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray | string, ...values: unknown[]) =>
        typeof strings === "string" ? strings : String.raw({ raw: strings }, ...values);

    return {
        Plural: ({ one, other, value }: { one: string; other: string; value: number }) => (value === 1 ? one : other).split("#").join(String(value)),
        Trans: ({ children }: { children: unknown }) => children,
        useLingui: () => {
            return { i18n: { _: (descriptor: { id: string }) => descriptor.id, locale: "en" }, t: text };
        },
    };
});
vi.mock("@lingui/core/macro", () => {
    return {
        msg: (strings: TemplateStringsArray) => strings.join(""),
        plural: (value: number, { other }: { other: string }) => other.split("#").join(String(value)),
    };
});
// The provider asks the computer. Its rows are drawn with a block of the file, since their labels hold the path.
vi.mock("@/features/chat/checkpoints/block-undo", async () => {
    const { BlockUndoContext } = await import("@/features/chat/checkpoints/block-undo-rows");
    const { useMemo } = await import("react");
    const toggle = () => {};

    return {
        BlockUndoProvider: ({ children }: { children: ReactNode }) => {
            const value = useMemo(() => {
                return { blocks: [{ from: 1, id: "b", isUndone: false, path: PATH, to: 1 }], isBusy: false, said: undefined, toggle };
            }, []);

            return <BlockUndoContext value={value}>{children}</BlockUndoContext>;
        },
    };
});
vi.mock("@tanstack/react-router", () => {
    return {
        Link: ({ children, className }: { children: ReactNode; className?: string }) => (
            <a className={className} href="/chat">
                {children}
            </a>
        ),
    };
});
vi.mock("@tanstack/react-query", async (importOriginal) => {
    return {
        ...(await importOriginal<typeof import("@tanstack/react-query")>()),
        useMutation: () => {
            return { mutate: vi.fn(), mutateAsync: vi.fn() };
        },
        useQuery: ({ answer }: { answer?: unknown }) => {
            return { data: answer, isError: false, isPending: false, refetch: vi.fn() };
        },
    };
});
vi.mock("@/lib/lunora/crpc", () => {
    const none = {
        queryOptions: () => {
            return {};
        },
    };
    const answering = (answer: unknown) => {
        return {
            queryOptions: () => {
                return { answer };
            },
        };
    };
    const changing = {
        mutationOptions: () => {
            return {};
        },
    };
    const path = "src/secretword.ts";

    return {
        useCRPC: () => {
            return {
                acp: {
                    functions: { getHostSession: none },
                    run_changes: {
                        getRunChanges: answering([
                            { agentLabel: "Claude", threadId: "c1", turns: [{ files: [{ added: 1, path, removed: 1 }], hasPatch: true, messageId: "m1" }] },
                        ]),
                    },
                },
                chat: {
                    pins: { functions: { deletePin: changing, updatePinNote: changing, updatePinSelectedText: changing } },
                    agent_patch: { getAgentPatch: answering({ patch: `--- a/${path}\n+++ b/${path}\n@@ -1,1 +1,1 @@\n-const secretword = 1;\n+b\n` }) },
                    streaming: { getActiveStreamForThread: none },
                },
            };
        },
    };
});
vi.mock("@/lib/env", () => {
    return { default: {} };
});
vi.mock("@/lib/auth/server-functions", () => {
    return { default: async () => null };
});
vi.mock("@/features/auth/hooks/use-auth-session", () => {
    return {
        useAuthSession: () => {
            return { data: { user: { id: "owner" } } };
        },
    };
});
vi.mock("@/features/chat/core/context/chat-context", () => {
    return {
        useChatMessages: () => {
            return { isStreaming: false, messages: data.messages };
        },
        useChatThread: () => {
            return { thread: { runner: "host", userId: "owner" }, threadId: "t1" };
        },
    };
});
vi.mock("@/features/chat/thread/use-turn-state", () => {
    return { default: () => "ended", TURN_SETTLE_MS: 0 };
});
vi.mock("@/features/chat/split/use-open-chat-link-props", () => {
    return { useOpenChatLinkProps: () => () => null };
});
vi.mock("@/features/projects/hooks/use-projects", () => {
    return { useProjects: () => [] };
});
vi.mock("@/features/chat/thread-list/hooks/use-format-elapsed", () => {
    return { useFormatElapsed: () => () => "1h" };
});
vi.mock("@/features/chat/thread-list/hooks/use-minute-clock", () => {
    return { default: () => 0 };
});
vi.mock("@/features/chat/thread/message-list", () => {
    return { scrollToMessage: vi.fn() };
});
vi.mock("@/features/chat/search/use-chat-search", () => {
    const text = "From the diff of your changes, src/secretword.ts, lines 1:\n```diff\n+const secretword = 2;\n```";
    const chats = [{ _id: "c1", archived: false, createdAt: 0, messages: [{ _id: "m1", order: 0, stepOrder: 0, text }], title: "Chat" }];
    const part = { chats, hasMore: false, isError: false, isPending: false, query: "const" };

    return {
        useChatSearch: () => {
            return { chats: { ...part, chats: [] }, isLoading: false, messages: part, retry: () => {} };
        },
    };
});
vi.mock("@/features/develop/lib/use-file-text", () => {
    const reader = { read: vi.fn(), refresh: vi.fn(), userId: "user" };

    return { useFileText: () => reader };
});

const IDLE = vi.hoisted(() => {
    return { data: undefined, fetchNextPage: () => {}, hasNextPage: false, isError: false, isFetchingNextPage: false, isPending: false };
});
const COMMENT = vi.hoisted(() => {
    return { authorLogin: "ada", body: "`secretword` is wrong", createdAt: 0, id: "c1", url: "" };
});

vi.mock("@/features/develop/lib/use-develop", () => {
    const files = [
        {
            additions: 1,
            deletions: 1,
            patch: "@@ -1,1 +1,1 @@\n-const secretword = 1;\n+const secretword = 2;",
            patchState: "full",
            path: "src/secretword.ts",
            previousPath: null,
            status: "modified",
        },
        { additions: 1, deletions: 0, patch: null, patchState: "host_omitted", path: "secretword.png", previousPath: null, status: "modified" },
    ];

    return {
        useDevelopUser: () => "user",
        usePullRequestFiles: () => {
            return {
                ...IDLE,
                data: { pages: [{ files, hasMore: false, page: 1, status: "ok" }] },
                loadedBaseBranch: "main",
                loadedBaseSha: "b".repeat(40),
                loadedHeadSha: "a".repeat(40),
            };
        },
    };
});
vi.mock("@/features/develop/lib/use-conversation", () => {
    const action = { mutateAsync: vi.fn() };
    const discussion = { canResolve: false, canUnresolve: false, comments: [COMMENT], id: "d1", isResolvable: false, isResolved: false };

    return {
        useCommentActions: () => {
            return { edit: action, post: action, reply: action, setResolved: action };
        },
        useDiscussions: () => {
            return { ...IDLE, data: { pages: [{ discussions: [discussion], status: "ok" }] } };
        },
    };
});
vi.mock("@/features/develop/lib/use-review", () => {
    const action = { mutateAsync: vi.fn() };
    const thread = {
        canResolve: false,
        canUnresolve: false,
        comments: [COMMENT],
        id: "t1",
        isOutdated: false,
        isResolved: false,
        line: 1,
        path: "src/secretword.ts",
        side: "new",
        startLine: null,
    };

    return {
        useDraftMutations: () => {
            return { deleteComment: action, saveComment: action };
        },
        useReviewActions: () => {
            return { reply: action, setResolved: action, setViewed: action };
        },
        useReviewDraft: () => {
            return { data: { comments: [], commitId: "a".repeat(40) } };
        },
        useReviewThreads: () => {
            return { ...IDLE, data: { pages: [{ hasMore: false, status: "ok", threads: [thread] }] } };
        },
        useViewedFiles: () => {
            return { ...IDLE, data: { pages: [{ files: [], status: "ok" }] } };
        },
    };
});
vi.mock("@/features/develop/lib/use-merge", () => {
    const action = { isPending: false, mutateAsync: vi.fn() };

    return {
        useChecksAndMergeActions: () => {
            return { autoMerge: action, merge: action };
        },
        useMergeStatus: () => {
            return {
                ...IDLE,
                data: {
                    autoMergeAllowed: true,
                    autoMergeEnabled: false,
                    branchDeletion: "offered",
                    methods: ["squash"],
                    state: "clean",
                    status: "ok",
                },
            };
        },
    };
});
vi.mock("@/features/develop/lib/use-request-noun", () => {
    return {
        useRequestWords: () => {
            return { englishNoun: "pull request", requestNoun: "pull request", requestNouns: "pull requests", requestTitles: "Pull requests" };
        },
    };
});
vi.mock("@/features/develop/lib/use-review-messages", () => {
    return {
        useReviewMessages: () => {
            return { edit: String, read: String, write: String };
        },
    };
});

// jsdom has no layout.
/* eslint-disable class-methods-use-this -- an inert stand-in */
class InertResizeObserver {
    public disconnect(): void {}

    public observe(): void {}

    public unobserve(): void {}
}
/* eslint-enable class-methods-use-this */

const NATIVE = { degradation: "none", supported: true };
const CAPABILITIES = { groups: { review: { lineComments: NATIVE, replies: NATIVE, viewedMarks: NATIVE } } } as never;
const ADDRESS = { number: 7, repository: "octo/hello" };
const RANGE = { from: 1, hunk: "@@ -1,1 +1,1 @@", lineIds: [], quoted: [`+const ${SECRET} = 2;`], side: "new" as const, to: 1 };
const COMMENTS = [{ id: "1", messageId: "m0", path: PATH, range: RANGE, text: `Why ${SECRET}?` }];
const CHANGES = { files: [{ added: 1, path: PATH, removed: 1 }], patch: PATCH };

const followUp = (): ReactNode => {
    const review = composeDiffComments(COMMENTS);
    const text = review.ok ? review.text : "";
    const row = { id: "review", parts: [{ text, type: "text" }], role: "user", status: "success", text };

    data.messages = [row, { hostChanges: CHANGES, id: "r1", parts: [{ text: "Done", type: "text" }], role: "assistant", status: "success", text: "Done" }];

    return <ReviewFollowUp message={row as never} />;
};

const pullOf = (number: number) => {
    return {
        authorLogin: "ada",
        createdAt: 0,
        draft: false,
        files: 1,
        group: "needs",
        key: `octo/hello#${String(number)}`,
        number,
        reason: { kind: "asked", ms: 1 },
        repository: "octo/hello",
        title: `Rename ${SECRET}`,
        url: "https://host.example/octo/hello",
    };
};
const queueOf = () =>
    ({
        facts: { retry: () => {}, status: "ok" },
        failure: null,
        queue: { queue: [pullOf(7), pullOf(8)], skipped: [pullOf(9)], unknown: [], wait: [], why: "waitedLongest" },
        reads: [],
        refresh: () => {},
        refreshIfOld: () => {},
        settled: true,
        skip: () => {},
        unskip: async () => true,
    }) as never;

interface Place {
    draw: () => ReactNode;
    name: string;
    /** What has to be pressed for the place to show its code. */
    press?: RegExp | string;
}

const PLACES: Place[] = [
    { draw: () => <HostChanges changes={CHANGES} messageId="m1" threadId="t1" />, name: "the files a turn changed" },
    { draw: () => <HostChanges changes={CHANGES} messageId="m1" threadId="t1" />, name: "the diff of a turn", press: "Open diff" },
    { draw: followUp, name: "the comments of a review" },
    { draw: followUp, name: "the diffs since a review", press: "Open later changes" },
    { draw: () => <DiffCommentsDraft threadId="t1" />, name: "the drafted comments" },
    { draw: () => <CompareChanges isWorking={false} threadId="t1" />, name: "what several agents changed", press: "Compare changes" },
    {
        draw: () => (
            <HostQuoteChips
                onEditPrompt={() => {}}
                onRemove={() => {}}
                quotes={[{ id: "q", messageId: "", prompt: `${PATH}:1`, text: `+const ${SECRET} = 2;` }]}
            />
        ),
        name: "the chip of lines asked about",
        press: `${PATH}:1`,
    },
    {
        draw: () => (
            <HostQuoteChips
                onEditPrompt={() => {}}
                onRemove={() => {}}
                quotes={[{ id: "q", messageId: "m1", text: `(from a message with code or review comments):\n${SECRET}` }]}
            />
        ),
        name: "the chip of a selection from a masked message",
    },
    {
        draw: () => (
            <PageContextChip info={{ excerptRanges: [{ end: 12, start: 0 }], kind: "page", title: SECRET, url: "https://example.com/" }} text={`"${SECRET}"`} />
        ),
        name: "the page that lines of a pull request are sent with",
        press: "Show attached content",
    },
    {
        draw: () => (
            <AskAboutFileDialog
                asking={{ ask: () => {}, quote: () => "", targets: [] }}
                error={null}
                isOpening={false}
                onOpenChange={() => {}}
                open
                patch={PATCH}
                path={PATH}
            />
        ),
        name: "the dialog that chooses lines of a pull request",
    },
    {
        draw: () => <PinItem pin={{ _id: "p1", createdAt: 0, messageId: "m1", messageRole: "user", selectedText: `const ${SECRET} = 1;` }} />,
        name: "a pin, which can be a part of a message with code",
    },
    { draw: () => <SearchResults asked="const" onLeaveUp={() => {}} onOpened={() => {}} query="const" />, name: "a found message that holds lines of a diff" },
    { draw: () => <HostMarkdown text={`Use \`${SECRET}\`.`} />, name: "a text from the host" },
    { draw: () => <HostMarkdown text={`${"> ".repeat(12)}${SECRET}`} />, name: "a text from the host that is too costly to format" },
    { draw: () => <Conversation address={ADDRESS} capabilities={CAPABILITIES} hostLabel="Host" />, name: "the conversation of a pull request" },
    {
        draw: () => (
            <FilesTab
                address={ADDRESS}
                baseBranch="main"
                baseSha={"b".repeat(40)}
                capabilities={CAPABILITIES}
                fileCount={2}
                fileLimit={3000}
                headSha={"a".repeat(40)}
                hostLabel="Host"
                leftOut={0}
                pullUrl="https://host.example/octo/hello/pull/7"
                showDiff
            />
        ),
        name: "the files of a pull request, with a diff and the comments in it",
        press: /^src\/secretword\.ts/u,
    },
    // The page of one pull request carries the mark itself (`pull-request-view.render.test.tsx`); these stand outside it.
    {
        draw: () => <ReviewQueue host={{ capabilities: CAPABILITIES, label: "Host" } as never} onStart={() => {}} review={queueOf()} />,
        name: "the review queue",
    },
    {
        draw: () => <QueueBar onBack={() => {}} onNext={() => {}} onSkip={() => {}} place={{ next: pullOf(8), position: { at: 1, of: 2 } } as never} />,
        name: "the button to the next pull request",
    },
    {
        draw: () => (
            <MergePanel
                address={ADDRESS}
                baseBranch="main"
                baseSha={"b".repeat(40)}
                capabilities={{ groups: { merge: { deleteSourceBranch: NATIVE, now: NATIVE } } } as never}
                headBranch={SECRET}
                headSha={"a".repeat(40)}
                hostLabel="Host"
                requestNoun="pull request"
                stale={false}
            />
        ),
        name: "the dialog that merges",
        press: "Squash and merge",
    },
];

/** The elements that hold the word themselves, in their text or an attribute. */
const holders = (): Element[] =>
    // eslint-disable-next-line testing-library/no-node-access -- the word can stand in any element, and in an attribute no query reads
    [...document.body.querySelectorAll("*")].filter(
        (element) =>
            [...element.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.textContent?.includes(SECRET)) ||
            [...element.attributes].some(({ value }) => value.includes(SECRET)),
    );

/** Those of them that are not under the mark. */
const openOnes = (): string[] =>
    // eslint-disable-next-line testing-library/no-node-access -- any element above can carry the mark
    holders().flatMap((element) => (element.closest(".ph-no-capture") === null ? [element.outerHTML.slice(0, 200)] : []));

describe("code and paths stay out of analytics capture", () => {
    beforeEach(() => {
        vi.stubGlobal("ResizeObserver", InertResizeObserver);
        Element.prototype.scrollIntoView = vi.fn();
        useDiffCommentStore.setState({ drafts: { t1: COMMENTS } });
    });

    it.each(PLACES)("in $name", async ({ draw, press }) => {
        render(draw());

        if (press !== undefined) {
            await userEvent.setup().click(screen.getByRole("button", { name: press }));
        }

        // The place shows the word at all, or the check below would say nothing.
        await waitFor(() => expect(holders()).not.toHaveLength(0));
        expect(openOnes()).toEqual([]);
    });

    it("in the list that finds a file", async () => {
        const user = userEvent.setup();

        render(<FindFile files={[{ path: PATH }]} isHidden={() => false} onFind={() => {}} />);
        await user.type(screen.getByRole("combobox"), "src");
        await screen.findByRole("option");
        expect(openOnes()).toEqual([]);
    });
});
