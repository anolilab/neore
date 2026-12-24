/** One read for one account: what is sent, what is refused without sending, and what is never kept. */
import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { dropRepoReads, readIssuesAs } from "./use-issues";

vi.mock("@/lib/lunora/crpc", () => {
    return {};
});

vi.mock("./use-develop", () => {
    return { codedDenial: () => undefined, DEVELOP_QUERY_ROOT: "develop" };
});

const NOW = 1_800_000_000_000;

describe("readIssuesAs", () => {
    let client: QueryClient;

    beforeEach(() => {
        vi.useFakeTimers({ now: NOW });
        client = new QueryClient();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it("sends nothing more for a limited account until the time the host named, and leaves other accounts alone", async () => {
        const limited = vi.fn(async () => {
            return { readAs: "ada", retryAt: NOW + 60_000, status: "rate_limited" };
        });

        await expect(readIssuesAs(client, "ada", limited)).rejects.toMatchObject({ retryAt: NOW + 60_000, status: "rate_limited" });
        await expect(readIssuesAs(client, "ada", limited)).rejects.toMatchObject({ retryAt: NOW + 60_000, status: "rate_limited" });
        expect(limited).toHaveBeenCalledTimes(1);

        await expect(
            readIssuesAs(client, "grace", async () => {
                return { readAs: "grace", status: "ok" };
            }),
        ).resolves.toMatchObject({ status: "ok" });

        vi.setSystemTime(NOW + 60_001);
        await expect(
            readIssuesAs(client, "ada", async () => {
                return { readAs: "ada", status: "ok" };
            }),
        ).resolves.toMatchObject({ status: "ok" });
    });

    it("remembers a long pause although nothing on the page reads it", async () => {
        const limited = vi.fn(async () => {
            return { readAs: "ada", retryAt: NOW + 60 * 60_000, status: "rate_limited" };
        });

        await expect(readIssuesAs(client, "ada", limited)).rejects.toMatchObject({ status: "rate_limited" });
        await vi.advanceTimersByTimeAsync(50 * 60_000);
        await expect(readIssuesAs(client, "ada", limited)).rejects.toMatchObject({ status: "rate_limited" });
        expect(limited).toHaveBeenCalledTimes(1);
    });

    it("pauses for a while when the host does not say how long", async () => {
        const limited = vi.fn(async () => {
            return { readAs: "ada", status: "rate_limited" };
        });

        await expect(readIssuesAs(client, "ada", limited)).rejects.toMatchObject({ status: "rate_limited" });
        await expect(readIssuesAs(client, "ada", limited)).rejects.toMatchObject({ status: "rate_limited" });
        expect(limited).toHaveBeenCalledTimes(1);
    });

    it("refuses an answer that was read under another account", async () => {
        await expect(
            readIssuesAs(client, "linus", async () => {
                return { readAs: "grace", status: "ok" };
            }),
        ).rejects.toMatchObject({ status: "host_error" });
    });
});

describe("dropRepoReads", () => {
    it("drops every read of the repository but the refused one, and nothing of another repository or account", () => {
        const client = new QueryClient();
        const list = (userId: string, repo: string, state: string) => ["develop", userId, "issues", { repository: repo, state }];
        const refused = list("ada", "octo/hello", "closed");
        const kept = [refused, list("ada", "octo/other", "open"), list("grace", "octo/hello", "open"), ["develop", "ada", "inbox", "mine"]];

        for (const key of [...kept, list("ada", "octo/hello", "open"), ["develop", "ada", "issue", { number: 1, repository: "octo/hello" }]]) {
            client.setQueryData(key, {});
        }

        dropRepoReads(client, "ada", "octo/hello", refused);

        expect(
            client
                .getQueryCache()
                .getAll()
                .map((query) => query.queryKey),
        ).toEqual(kept);
    });
});
