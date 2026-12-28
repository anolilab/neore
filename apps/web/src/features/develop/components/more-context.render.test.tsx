/** Showing lines around the changes of a file: what is read, what comes in, and that nothing already there is moved or lost. */

import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { useFileText } from "../lib/use-file-text";
import ReviewDiff from "./review-diff";

const { getText, invalidate, session } = vi.hoisted(() => {
    return { getText: vi.fn(), invalidate: vi.fn(async () => {}), session: { userId: "user-a" } };
});

// The unit-test transform does not compile Lingui macros (vi.mock is hoisted).
vi.mock("@lingui/react/macro", () => {
    const text = (strings: TemplateStringsArray, ...values: unknown[]) => String.raw({ raw: strings }, ...values);

    return {
        Plural: ({ one, other, value }: { one: string; other: string; value: number }) => <>{(value === 1 ? one : other).split("#").join(String(value))}</>,
        useLingui: () => {
            return { i18n: { _: (descriptor: { id: string }) => descriptor.id, locale: "en" }, t: text };
        },
    };
});

vi.mock("@lingui/core/macro", () => {
    return { msg: String.raw, plural: String };
});

vi.mock("@/lib/lunora/crpc", () => {
    return { useAction: () => getText };
});

vi.mock("@tanstack/react-query", () => {
    return {
        useQueryClient: () => {
            return { invalidateQueries: invalidate };
        },
    };
});

vi.mock("../lib/use-develop", () => {
    return { DEVELOP_QUERY_ROOT: "develop", useDevelopUser: () => session.userId };
});

vi.mock("../lib/use-review", () => {
    return {
        useDraftMutations: () => {
            return { deleteComment: { mutateAsync: vi.fn() }, saveComment: { mutateAsync: vi.fn() } };
        },
    };
});

vi.mock("../lib/use-review-messages", () => {
    return {
        useReviewMessages: () => {
            return { edit: String, write: String };
        },
    };
});

const HEAD = "b".repeat(40);
const ADDRESS = { number: 7, repository: "octo/hello" };
const NATIVE = { degradation: "none", supported: true };
const CAPABILITIES = { groups: { pullRequest: { fileText: NATIVE }, review: { lineComments: NATIVE, rangeComments: NATIVE } } } as never;
// 60 lines: line 5 and line 50 changed, so 1 line is left out above, 38 between, and 7 below.
const FILE = Array.from({ length: 60 }, (_, index) => `row ${String(index + 1)}`);
const PATCH = [
    "@@ -2,7 +2,7 @@",
    " row 2",
    " row 3",
    " row 4",
    "-was 5",
    "+row 5",
    " row 6",
    " row 7",
    " row 8",
    "@@ -47,7 +47,7 @@",
    " row 47",
    " row 48",
    " row 49",
    "-was 50",
    "+row 50",
    " row 51",
    " row 52",
    " row 53",
].join("\n");
const answer = (text = `${FILE.join("\n")}\n`) => {
    return { readAs: "user-a", status: "ok", text };
};

type DiffProps = Parameters<typeof ReviewDiff>[0];

const Diff = ({ address, ...props }: DiffProps) => <ReviewDiff {...props} address={address} fileText={useFileText(address)} />;

const diff = (over: Partial<DiffProps> = {}) => (
    <Diff
        address={ADDRESS}
        baseBranch="main"
        baseSha="s"
        capabilities={CAPABILITIES}
        draftComments={[]}
        draftCommitId={HEAD}
        filesPage={3}
        headSha={HEAD}
        hostLabel="GitHub"
        locked={false}
        patch={PATCH}
        patchBase="main"
        patchBaseSha="s"
        patchSha={HEAD}
        path="src/a.ts"
        pullUrl="https://github.com/octo/hello/pull/7"
        threads={[]}
        {...over}
    />
);

const ABOVE = "Some lines between 1 and 1 are not shown";
const BETWEEN = "Some lines between 9 and 46 are not shown";
const BELOW = "Lines from 54 on are not shown";
const MOVED = /has been updated since/u;
const DIFFERENT = /does not match this diff/u;
const TOO_LARGE = /too large/u;
const NOT_TEXT = /not UTF-8 text/u;
const NOT_A_FILE = /not a file with text/u;
const NOT_CHANGED = /no longer lists this file/u;
const PASSING = /^GitHub (?:could not be asked|is limiting)/u;
const COMMENT = /^Comment on line/u;
const gap = (name: string) => within(screen.getByRole("group", { name }));
/** The numbers of the lines that came in, from top to bottom. */
const shown = (): number[] =>
    screen
        .queryAllByText((_content, element) => element instanceof HTMLElement && element.dataset.fileLine !== undefined)
        .map((row) => Number(row.dataset.fileLine));

beforeEach(() => {
    getText.mockReset().mockResolvedValue(answer());
    invalidate.mockClear();
    session.userId = "user-a";
    Object.defineProperty(globalThis, "matchMedia", {
        configurable: true,
        value: (query: string) => {
            return { addEventListener: () => {}, matches: false, media: query, removeEventListener: () => {} };
        },
        writable: true,
    });
});

describe("the lines around a change", () => {
    it("offers what makes sense at each gap: a short one whole, a long one from both ends, the last one down", () => {
        render(diff());

        expect(
            gap(ABOVE)
                .getAllByRole("button")
                .map((button) => button.textContent),
        ).toEqual(["Show 1 more line"]);
        expect(
            gap(BETWEEN)
                .getAllByRole("button")
                .map((button) => button.textContent),
        ).toEqual(["20 lines down", "20 lines up", "All 38 lines"]);
        expect(
            gap(BELOW)
                .getAllByRole("button")
                .map((button) => button.textContent),
        ).toEqual(["20 lines down", "1000 lines down"]);
        expect(getText).not.toHaveBeenCalled();
    });

    it("reads the file once, at the head of the patch, for every gap of it", async () => {
        const user = userEvent.setup();

        render(diff());
        await user.dblClick(gap(BETWEEN).getByRole("button", { name: "20 lines down" }));
        await waitFor(() => expect(shown()[0]).toBe(9));
        await user.click(gap(ABOVE).getByRole("button"));
        await user.click(gap(BELOW).getByRole("button", { name: "Show 7 more lines" }));

        expect(getText.mock.calls).toEqual([[{ ...ADDRESS, headSha: HEAD, page: 3, path: "src/a.ts" }]]);
        expect(shown()[0]).toBe(1);
        expect(shown().slice(-7)).toEqual([54, 55, 56, 57, 58, 59, 60]);
    });

    it("shows some of a gap from each end, then the rest, with no comment button on any of it", async () => {
        const user = userEvent.setup();

        render(diff());
        await user.click(gap(BETWEEN).getByRole("button", { name: "20 lines up" }));
        await waitFor(() => expect(shown()).toEqual(Array.from({ length: 20 }, (_, index) => index + 27)));
        expect(screen.getAllByRole("status").map((region) => region.textContent)).toContain("20 more lines are shown");

        const rest = gap(BETWEEN).getByRole("button", { name: "Show 18 more lines" });

        await user.click(rest);
        expect(shown()).toEqual(Array.from({ length: 38 }, (_, index) => index + 9));
        expect(screen.queryByRole("group", { name: BETWEEN })).toBeNull();
        // 16 lines of the patch that stand for one of a file.
        expect(screen.getAllByRole("button", { name: COMMENT })).toHaveLength(16);
        // The button went with its row: the reader goes on at the first line that came.
        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect((document.activeElement as HTMLElement).dataset.fileLine).toBe("9");
    });

    it("keeps an open comment, its text and the focus where they are when lines come in above it", async () => {
        const user = userEvent.setup();

        render(diff());
        await user.click(screen.getAllByRole("button", { name: "Comment on line 50" })[1] as HTMLElement);

        const box = screen.getByRole("textbox");

        await user.type(box, "half a thought");
        await user.click(gap(BETWEEN).getByRole("button", { name: "All 38 lines" }));
        await waitFor(() => expect(shown()).toHaveLength(38));

        expect(screen.getByRole("textbox")).toBe(box);
        expect((box as HTMLTextAreaElement).value).toBe("half a thought");
    });

    it("numbers the lines on both sides, side by side", async () => {
        const user = userEvent.setup();
        const added = (at: number): string[] => [
            `@@ -${String(at === 5 ? 2 : at - 4)},6 +${String(at - 3)},7 @@`,
            ...[-3, -2, -1, 0, 1, 2, 3].map((offset) => `${offset === 0 ? "+" : " "}row ${String(at + offset)}`),
        ];
        // The line added first moves the two files apart by one.
        const patch = [...added(5), ...added(44)].join("\n");

        getText.mockResolvedValue(answer());
        render(diff({ isSideBySide: true, patch }));
        await user.click(screen.getByRole("button", { name: "20 lines up" }));
        await waitFor(() => expect(shown()).toHaveLength(20));

        const last = screen.getAllByText(
            (_content, element) => element instanceof HTMLElement && element.dataset.side !== undefined && element.textContent?.endsWith(" row 40") === true,
        );

        expect(last.map((side) => [side.dataset.side, side.textContent])).toEqual([
            ["old", "39 row 40"],
            ["new", "40 row 40"],
        ]);
    });

    it.each([
        ["a backend from before it", { groups: { review: { lineComments: NATIVE } } }],
        [
            "a host that does not offer it",
            { groups: { pullRequest: { fileText: { reason: "not_offered", supported: false } }, review: { lineComments: NATIVE } } },
        ],
    ])("offers nothing with %s", (_name, capabilities) => {
        render(diff({ capabilities: capabilities as never }));

        expect(screen.queryByRole("group", { name: BETWEEN })).toBeNull();
    });

    it("shows none of a file that is not the one of the patch, and says so once", async () => {
        const user = userEvent.setup();

        getText.mockResolvedValue(answer(FILE.map((line) => (line === "row 48" ? "other" : line)).join("\n")));
        render(diff());
        await user.click(gap(ABOVE).getByRole("button"));

        await expect(screen.findAllByText(DIFFERENT)).resolves.toHaveLength(1);
        expect(shown()).toEqual([]);
        expect(screen.queryByRole("group", { name: BETWEEN })).toBeNull();
        // eslint-disable-next-line testing-library/no-node-access -- focus placement is what this test asserts
        expect(document.activeElement).toBe(screen.getByRole("group", { name: ABOVE }));
    });

    it.each([
        ["too_large", TOO_LARGE],
        ["not_text", NOT_TEXT],
        ["not_a_file", NOT_A_FILE],
        ["not_changed", NOT_CHANGED],
    ])("says once why a file is refused as %s", async (reason, words) => {
        const user = userEvent.setup();

        getText.mockResolvedValue({ readAs: "user-a", reason, status: "refused" });
        render(diff());
        await user.click(gap(BETWEEN).getByRole("button", { name: "20 lines down" }));

        await expect(screen.findAllByText(words)).resolves.toHaveLength(1);
        expect(screen.queryByRole("button", { name: "20 lines down" })).toBeNull();
    });

    it("says that the pull request has moved, and reads it again on request", async () => {
        const user = userEvent.setup();
        const onLinkFocusLost = vi.fn();

        getText.mockResolvedValue({ readAs: "user-a", reason: "moved", status: "refused" });
        render(diff({ onLinkFocusLost }));
        await user.click(gap(BETWEEN).getByRole("button", { name: "All 38 lines" }));
        expect(await screen.findByText(MOVED)).toBeTruthy();
        await user.click(screen.getByRole("button", { name: "Refresh" }));

        expect(invalidate).toHaveBeenCalledWith({ queryKey: ["develop", "user-a", "pull", ADDRESS] });
        expect(onLinkFocusLost).toHaveBeenCalledOnce();
    });

    it.each([
        [
            "a host that could not be reached",
            async () => {
                throw new Error("offline");
            },
        ],
        [
            "a spent rate limit",
            async () => {
                return { readAs: "user-a", status: "rate_limited" };
            },
        ],
        [
            "an answer read under another account",
            async () => {
                return { ...answer(), readAs: "user-b" };
            },
        ],
    ])("keeps the buttons to try again after %s", async (_name, first) => {
        const user = userEvent.setup();

        getText.mockImplementationOnce(first);
        render(diff());
        await user.click(gap(BETWEEN).getByRole("button", { name: "20 lines down" }));
        await screen.findByText(PASSING);
        expect(shown()).toEqual([]);

        await user.click(gap(BETWEEN).getByRole("button", { name: "20 lines down" }));
        await waitFor(() => expect(shown()).toHaveLength(20));
        expect(screen.queryByText(PASSING)).toBeNull();
    });

    it("drops what it holds for another head and for another account", async () => {
        const user = userEvent.setup();
        const { rerender } = render(diff());

        await user.click(gap(BETWEEN).getByRole("button", { name: "20 lines down" }));
        await waitFor(() => expect(shown()).toHaveLength(20));

        const next = "c".repeat(40);

        rerender(diff({ headSha: next, patchSha: next }));
        expect(shown()).toEqual([]);

        // Back at the first head nothing is held of it: it is read again.
        rerender(diff());
        expect(shown()).toEqual([]);
        await user.click(gap(BETWEEN).getByRole("button", { name: "20 lines down" }));
        await waitFor(() => expect(getText).toHaveBeenCalledTimes(2));

        session.userId = "user-b";
        rerender(diff({ filesPage: 4 }));
        expect(shown()).toEqual([]);
    });

    it("shows nothing of a read that ends after the head has changed", async () => {
        const user = userEvent.setup();
        let finish: (value: unknown) => void = () => {};
        // eslint-disable-next-line unicorn/prefer-promise-with-resolvers -- not in the library the web app is compiled against
        const late = new Promise((resolve) => {
            finish = resolve;
        });

        getText.mockReturnValueOnce(late);

        const { rerender } = render(diff());

        await user.click(gap(BETWEEN).getByRole("button", { name: "20 lines down" }));

        const next = "c".repeat(40);

        rerender(diff({ headSha: next, patchSha: next }));
        finish(answer());
        await late;
        await user.tab();

        expect(shown()).toEqual([]);

        const again = gap(BETWEEN).getByRole("button", { name: "20 lines down" });

        expect(again.getAttribute("aria-disabled")).not.toBe("true");
    });

    it("waits, with its buttons in place, while the page is not up to date", async () => {
        const user = userEvent.setup();

        render(diff({ stale: true }));
        await user.click(gap(BETWEEN).getByRole("button", { name: "20 lines down" }));

        expect(getText).not.toHaveBeenCalled();
    });

    it("says that the file ends when nothing follows the last change", async () => {
        const user = userEvent.setup();
        const onLinkFocusLost = vi.fn();

        getText.mockResolvedValue(answer(FILE.slice(0, 53).join("\n")));
        render(diff({ onLinkFocusLost }));
        await user.click(gap(BELOW).getByRole("button", { name: "20 lines down" }));

        expect(await screen.findByText("The file ends here.")).toBeTruthy();
        expect(screen.queryByRole("group", { name: BELOW })).toBeNull();
        expect(onLinkFocusLost).toHaveBeenCalledOnce();
    });
});
