import { describe, expect, it } from "vitest";

import { addressFromRoute, httpsUrl, pullRequestHref } from "./address";
import type { ChecksAnswer } from "./pull-requests-api";
import { isReadAt } from "./pull-requests-api";
import { pullRequestText } from "./text";
import { ageWords, checksLines } from "./words";

const text = pullRequestText("en");

const answer = (overrides: { checks?: ChecksAnswer["checks"]; rollup?: Partial<ChecksAnswer["rollup"]>; total?: number }): ChecksAnswer => {
    return {
        checks: overrides.checks ?? [{ id: "1", name: "build", required: true, state: "success", url: null }],
        rollup: { complete: true, failing: 0, optionalFailing: 0, pending: 0, state: "passing", waiting: [], ...overrides.rollup },
        status: "ok",
        total: overrides.total ?? 1,
    };
};

describe("the route of a pull request", () => {
    it("comes back as the address it was made from, whatever the repository's path holds", () => {
        for (const address of [{ number: 12, repository: "octo/hello" }, { number: 3, repository: "group/sub group/tool" }]) {
            const segments = pullRequestHref(address).split("/").slice(2).map((segment) => decodeURIComponent(segment));

            expect(addressFromRoute(segments)).toStrictEqual(address);
        }
    });

    it.each([[undefined], [["octo", "12"]], [["octo", "hello", "0"]], [["octo", "hello", "x"]], [["", "hello", "1"]]])("names nothing for %j", (segments) => {
        expect(addressFromRoute(segments)).toBeUndefined();
    });

    it("opens only a plain https address of the host", () => {
        expect(httpsUrl("https://host.example/a")).toBe("https://host.example/a");
        // eslint-disable-next-line no-script-url -- the address that must not open
        expect([httpsUrl("javascript:alert(1)"), httpsUrl("intent://x"), httpsUrl("nonsense")]).toStrictEqual([undefined, undefined, undefined]);
    });
});

describe("the age of what is shown", () => {
    const readAt = Date.UTC(2026, 11, 24, 10, 0);
    const words = (now: number) => ageWords(readAt, now, text, { locale: "en-GB", timeZone: "UTC" });

    it("counts minutes within the hour, then names the moment, and the day once it was another one", () => {
        expect(words(readAt + 59_000)).toBe("Checked just now");
        expect(words(readAt + 5 * 60_000)).toBe("Checked 5 min ago");
        expect(words(readAt + 2 * 3_600_000)).toBe("Checked 10:00");
        expect(words(readAt + 24 * 3_600_000)).toBe("Checked 24 Dec, 10:00");
    });
});

describe("what the checks add up to", () => {
    it("says a required check fails, and keeps an optional failure apart", () => {
        expect(checksLines(answer({ rollup: { failing: 2, optionalFailing: 1, state: "failing" } }), "Host", text)).toStrictEqual([
            "Required checks failing: 2",
            "Optional checks failing: 1",
        ]);
    });

    it("does not call a listing that was cut a pass of every check", () => {
        expect(checksLines(answer({ rollup: { complete: false }, total: 150 }), "Host", text)).toStrictEqual(["No failures in the checks shown.", "Showing 1 of 150 checks."]);
    });

    it("names a required check that has not reported, though none is listed", () => {
        expect(checksLines(answer({ checks: [], rollup: { state: "pending", waiting: ["e2e"] }, total: 0 }), "Host", text)).toStrictEqual(["Waiting for: e2e"]);
    });
});

describe("a page read at another comparison", () => {
    const shown = { baseBranch: "main", baseSha: "b1", headSha: "h1" };

    it("is told apart by its head, its base branch and its base commit", () => {
        expect(isReadAt(shown, shown)).toBe(true);
        expect(isReadAt({ ...shown, headSha: "h2" }, shown)).toBe(false);
        expect(isReadAt({ ...shown, baseBranch: "dev" }, shown)).toBe(false);
        expect(isReadAt({ ...shown, baseSha: "b2" }, shown)).toBe(false);
    });
});
