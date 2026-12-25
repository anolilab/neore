import { describe, expect, it } from "vitest";

import { mergeWords } from "./merge-request";
import { mergeBlock } from "./merge-rules";
import { mergeText } from "./merge-text";
import type { ChecksAnswer, MergeStatusAnswer, PullRequestInfo, PullRequestSnapshot } from "./pull-requests-api";
import { pullRequestText } from "./text";

const snapshot = ({
    info,
    merge,
    rollup,
}: {
    info?: Partial<PullRequestInfo>;
    merge?: Partial<MergeStatusAnswer>;
    rollup?: Partial<ChecksAnswer["rollup"]>;
} = {}): PullRequestSnapshot => {
    return {
        checks: {
            status: "ok",
            value: { checks: [], rollup: { complete: true, failing: 0, optionalFailing: 0, pending: 0, state: "passing", waiting: [], ...rollup }, status: "ok", total: 0 },
        },
        info: { baseBranch: "main", baseSha: "b1", draft: false, headSha: "h1", state: "open", ...info } as PullRequestInfo,
        leftOut: { commits: 0, files: 0 },
        merge: {
            status: "ok",
            value: { autoMergeAllowed: false, autoMergeEnabled: false, branchDeletion: "none", methods: ["merge"], stack: null, state: "clean", status: "ok", ...merge },
        },
    };
};

describe("whether a pull request may be merged from the phone", () => {
    it("allows one the host calls clean, or whose failing checks are all optional", () => {
        expect(mergeBlock(snapshot(), false)).toBeUndefined();
        expect(mergeBlock(snapshot({ merge: { state: "unstable" }, rollup: { optionalFailing: 1 } }), false)).toBeUndefined();
    });

    it.each([
        ["draft", snapshot({ info: { draft: true } })],
        ["conflicting", snapshot({ merge: { state: "conflicting" } })],
        ["blocked", snapshot({ merge: { state: "blocked" } })],
        ["behind", snapshot({ merge: { state: "behind" } })],
        ["unknown", snapshot({ merge: { state: "unknown" } })],
        // The host's own word does not outweigh a failure: a check whose requirement it withholds counts as required.
        ["checksFailing", snapshot({ rollup: { failing: 1, state: "failing" } })],
        ["checksPending", snapshot({ rollup: { state: "pending", waiting: ["e2e"] } })],
        ["stackUnread", snapshot({ merge: { stack: "unreadable" } })],
        ["stack", snapshot({ merge: { stack: { baseBranch: "main", baseSha: "b1", members: [], number: 1 } } })],
        ["noMethod", snapshot({ merge: { methods: [] } })],
        ["baseUnknown", snapshot({ info: { baseSha: undefined } })],
        ["unread", { ...snapshot(), checks: { status: "rate_limited" as const } }],
        ["unread", { ...snapshot(), merge: { status: "unreachable" as const } }],
        ["reading", { ...snapshot(), checks: undefined }],
    ])("refuses with %s", (block, given) => {
        expect(mergeBlock(given, false)).toBe(block);
    });

    it("refuses one whose refresh failed: what is on screen may be behind", () => {
        expect(mergeBlock(snapshot(), true)).toBe("stale");
    });
});

describe("what came of a merge", () => {
    const words = (answer: Parameters<typeof mergeWords>[0]) => mergeWords(answer, "Host", mergeText("en"), pullRequestText("en"));

    it("gives the host's reason as it is", () => {
        expect(words({ reason: "At least 1 approving review is required {host}", status: "rejected" })).toBe(
            "Host did not accept the merge: At least 1 approving review is required {host}",
        );
    });

    it("says nothing was merged only when that is known", () => {
        expect(words({ status: "forbidden" })).toContain("Nothing was merged.");
        expect(words({ status: "unconfirmed" })).not.toContain("Nothing was merged.");
    });
});
